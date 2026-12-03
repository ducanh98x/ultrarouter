// Media work must never reach an old Gemini Web container.
//
// `capabilities.inputImages` marks the patched media build. The image and video
// create loops probe each gwa connection and skip an unpatched one before the
// core can create a job (an old container accepts the job and then fails the
// download / rejects reference images). The probe is the cached one in
// health.js, so the fake containers only ever see /health.
import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CAPABILITY_MESSAGE =
  "[gemini-web-api] no media-capable container in the pool; rebuild the image from source (Build from source) and recreate the instance";

const mocks = vi.hoisted(() => ({
  connections: [],
  modelInfo: { provider: "gemini-web-api", model: "gemini-auto" },
  imageCore: vi.fn(),
  videoCore: vi.fn(),
}));

vi.mock("@/sse/services/auth.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getProviderCredentials: async (provider, exclude = new Set()) =>
      mocks.connections.find((c) => c.provider === provider && !exclude.has(c.connectionId)) || null,
    clearAccountError: vi.fn(async () => {}),
    extractApiKey: vi.fn(() => null),
    isValidApiKey: vi.fn(async () => true),
  };
});

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => ({ requireApiKey: false })),
  getProviderConnectionById: vi.fn(async () => null),
  getProviderConnections: vi.fn(async () => []),
  updateProviderConnection: vi.fn(async () => ({})),
  getComboByName: vi.fn(async () => null),
  getModelAliases: vi.fn(async () => ({})),
  getProviderNodes: vi.fn(async () => []),
}));

vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: vi.fn(async (_provider, credentials) => credentials),
  updateProviderCredentials: vi.fn(async () => {}),
}));

vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: vi.fn(async () => mocks.modelInfo),
  getComboModels: vi.fn(async () => null),
}));

vi.mock("open-sse/handlers/imageGenerationCore.js", () => ({
  handleImageGenerationCore: mocks.imageCore,
}));

vi.mock("open-sse/handlers/videoCore.js", () => ({
  handleVideoProxyCore: mocks.videoCore,
  getVideoConfig: vi.fn((provider) => ({ baseUrl: "http://127.0.0.1:4981/openai/v1/videos", provider })),
  sanitizeSecrets: (value) => value,
}));

vi.mock("@/sse/services/combo.js", () => ({ handleComboChat: vi.fn() }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn(async () => {}) }));
vi.mock("@/sse/utils/logger.js", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

import { clearInputImagesCache } from "@/lib/geminiWebApi/health.js";
import { handleImageGeneration } from "@/sse/handlers/imageGeneration.js";
import { handleVideoCreate } from "@/sse/handlers/videoGeneration.js";

const OLD_ID = "11111111-1111-4111-8111-111111111111";
const PATCHED_ID = "22222222-2222-4222-8222-222222222222";

function startContainer({ inputImages, healthStatus = 200 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, body: null });
    if (req.url === "/health") {
      res.writeHead(healthStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(healthStatus === 200
        ? {
            status: "ok",
            service: "gemini-web-to-api",
            ...(inputImages === undefined ? {} : { capabilities: { inputImages } }),
          }
        : { error: "busy" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ created: 1, data: [{ b64_json: "AAA" }] }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        origin: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

const NO_URL_ID = "33333333-3333-4333-8333-333333333333";
const UNVERIFIED_ID = "44444444-4444-4444-8444-444444444444";
const UNVERIFIED_MESSAGE_RE = /media capability could not be verified/;
const PROVIDER_ERROR = "[500]: provider returned no generated images";

const providerFailure = () => ({
  success: false,
  status: 500,
  error: PROVIDER_ERROR,
  response: Response.json({ error: { message: PROVIDER_ERROR } }, { status: 500 }),
});

const connection = (connectionId, baseUrl, provider = "gemini-web-api") => ({
  connectionId,
  provider,
  providerSpecificData: { baseUrl: `${baseUrl}/openai/v1` },
});

const connectionWithoutUrl = (connectionId) => ({
  connectionId,
  provider: "gemini-web-api",
  providerSpecificData: {},
});

const imageRequest = () =>
  new Request("http://localhost/v1/images/generations", {
    method: "POST",
    body: JSON.stringify({ model: "gwa/gemini-auto", prompt: "cat" }),
  });

const videoRequest = () =>
  new Request("http://localhost/v1/videos/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gwa/gemini-auto", prompt: "cat", aspect_ratio: "4:5" }),
  });

async function withContainers(run) {
  const old = await startContainer({});
  const patched = await startContainer({ inputImages: true });
  const broken = await startContainer({ healthStatus: 500 });
  try {
    await run({ old, patched, broken });
  } finally {
    await old.close();
    await patched.close();
    await broken.close();
  }
}

beforeEach(() => {
  clearInputImagesCache();
  mocks.connections = [];
  mocks.modelInfo = { provider: "gemini-web-api", model: "gemini-auto" };
  mocks.imageCore.mockReset();
  mocks.videoCore.mockReset();
  mocks.imageCore.mockResolvedValue({
    success: true,
    response: Response.json({ created: 1, data: [{ b64_json: "AAA" }] }),
  });
  mocks.videoCore.mockResolvedValue({
    success: true,
    response: Response.json({ id: "video_0123456789abcdef0123456789abcdef", status: "in_progress" }),
  });
});

afterEach(() => {
  clearInputImagesCache();
});

describe("gemini-web-api media routing gate — image", () => {
  it("skips the old container and serves with the patched one", async () => {
    await withContainers(async ({ old, patched }) => {
      mocks.connections = [connection(OLD_ID, old.origin), connection(PATCHED_ID, patched.origin)];

      const res = await handleImageGeneration(imageRequest());

      expect(res.status).toBe(200);
      expect(mocks.imageCore).toHaveBeenCalledTimes(1);
      expect(mocks.imageCore.mock.calls[0][0].credentials.connectionId).toBe(PATCHED_ID);
      expect(old.requests.map((r) => r.url)).toEqual(["/health"]);
      expect(patched.requests.map((r) => r.url)).toEqual(["/health"]);
    });
  });

  it("returns the rebuild message when every gwa container is old", async () => {
    await withContainers(async ({ old }) => {
      mocks.connections = [connection(OLD_ID, old.origin)];

      const res = await handleImageGeneration(imageRequest());

      expect(res.status).toBe(400);
      expect((await res.json()).error.message).toBe(CAPABILITY_MESSAGE);
      expect(mocks.imageCore).not.toHaveBeenCalled();
      expect(old.requests.map((r) => r.url)).toEqual(["/health"]);
    });
  });

  it("does not gate a non-gwa provider", async () => {
    await withContainers(async ({ old }) => {
      mocks.modelInfo = { provider: "openai", model: "gpt-image-1" };
      mocks.connections = [connection(OLD_ID, old.origin, "openai")];

      const res = await handleImageGeneration(imageRequest());

      expect(res.status).toBe(200);
      expect(mocks.imageCore).toHaveBeenCalledTimes(1);
      expect(old.requests).toEqual([]);
    });
  });

  it("returns 503 for [unpatched, unverified] instead of the rebuild 400", async () => {
    await withContainers(async ({ old, broken }) => {
      mocks.connections = [connection(OLD_ID, old.origin), connection(UNVERIFIED_ID, broken.origin)];

      const res = await handleImageGeneration(imageRequest());

      expect(res.status).toBe(503);
      expect((await res.json()).error.message).toMatch(UNVERIFIED_MESSAGE_RE);
      expect(mocks.imageCore).not.toHaveBeenCalled();
    });
  });

  it("returns 503 for [unverified, unpatched] in the other order", async () => {
    await withContainers(async ({ old, broken }) => {
      mocks.connections = [connection(UNVERIFIED_ID, broken.origin), connection(OLD_ID, old.origin)];

      const res = await handleImageGeneration(imageRequest());

      expect(res.status).toBe(503);
      expect((await res.json()).error.message).toMatch(UNVERIFIED_MESSAGE_RE);
      expect(mocks.imageCore).not.toHaveBeenCalled();
    });
  });

  it("returns 503 when every gwa container is unverified", async () => {
    await withContainers(async ({ broken }) => {
      mocks.connections = [connection(UNVERIFIED_ID, broken.origin)];

      const res = await handleImageGeneration(imageRequest());

      expect(res.status).toBe(503);
      expect((await res.json()).error.message).toMatch(UNVERIFIED_MESSAGE_RE);
      expect(mocks.imageCore).not.toHaveBeenCalled();
    });
  });

  it("fails closed as unverified when the connection has no base URL", async () => {
    mocks.connections = [connectionWithoutUrl(NO_URL_ID)];

    const res = await handleImageGeneration(imageRequest());

    expect(res.status).toBe(503);
    expect((await res.json()).error.message).toMatch(UNVERIFIED_MESSAGE_RE);
    expect(mocks.imageCore).not.toHaveBeenCalled();
  });

  it("returns the provider error from [old, capable-500], not the capability 503", async () => {
    await withContainers(async ({ old, patched }) => {
      mocks.connections = [connection(OLD_ID, old.origin), connection(PATCHED_ID, patched.origin)];
      mocks.imageCore.mockResolvedValue(providerFailure());

      const res = await handleImageGeneration(imageRequest());

      expect(res.status).toBe(500);
      expect((await res.json()).error.message).toBe(PROVIDER_ERROR);
      expect(mocks.imageCore).toHaveBeenCalledTimes(1);
    });
  });

  it("returns the provider error when the only capable account fails", async () => {
    await withContainers(async ({ patched }) => {
      mocks.connections = [connection(PATCHED_ID, patched.origin)];
      mocks.imageCore.mockResolvedValue(providerFailure());

      const res = await handleImageGeneration(imageRequest());

      expect(res.status).toBe(500);
      expect((await res.json()).error.message).toBe(PROVIDER_ERROR);
    });
  });
});

describe("gemini-web-api media routing gate — video create", () => {
  it("skips the old container and creates the job on the patched one", async () => {
    await withContainers(async ({ old, patched }) => {
      mocks.connections = [connection(OLD_ID, old.origin), connection(PATCHED_ID, patched.origin)];

      const res = await handleVideoCreate(videoRequest(), "generations");

      expect(res.status).toBe(200);
      expect(mocks.videoCore).toHaveBeenCalledTimes(1);
      expect(mocks.videoCore.mock.calls[0][0].credentials.connectionId).toBe(PATCHED_ID);
      expect(old.requests.map((r) => r.url)).toEqual(["/health"]);
    });
  });

  it("returns the rebuild message when every gwa container is old", async () => {
    await withContainers(async ({ old }) => {
      mocks.connections = [connection(OLD_ID, old.origin)];

      const res = await handleVideoCreate(videoRequest(), "generations");

      expect(res.status).toBe(400);
      expect((await res.json()).error.message).toBe(CAPABILITY_MESSAGE);
      expect(mocks.videoCore).not.toHaveBeenCalled();
    });
  });

  it("gates a create without a reference image too", async () => {
    await withContainers(async ({ old, patched }) => {
      mocks.connections = [connection(OLD_ID, old.origin), connection(PATCHED_ID, patched.origin)];

      const res = await handleVideoCreate(
        new Request("http://localhost/v1/videos/generations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "gwa/gemini-auto", prompt: "cat" }),
        }),
        "generations"
      );

      expect(res.status).toBe(200);
      expect(mocks.videoCore.mock.calls[0][0].credentials.connectionId).toBe(PATCHED_ID);
    });
  });

  it("returns 503 for [unpatched, unverified] instead of the rebuild 400", async () => {
    await withContainers(async ({ old, broken }) => {
      mocks.connections = [connection(OLD_ID, old.origin), connection(UNVERIFIED_ID, broken.origin)];

      const res = await handleVideoCreate(videoRequest(), "generations");

      expect(res.status).toBe(503);
      expect((await res.json()).error.message).toMatch(UNVERIFIED_MESSAGE_RE);
      expect(mocks.videoCore).not.toHaveBeenCalled();
    });
  });

  it("returns 503 for [unverified, unpatched] in the other order", async () => {
    await withContainers(async ({ old, broken }) => {
      mocks.connections = [connection(UNVERIFIED_ID, broken.origin), connection(OLD_ID, old.origin)];

      const res = await handleVideoCreate(videoRequest(), "generations");

      expect(res.status).toBe(503);
      expect((await res.json()).error.message).toMatch(UNVERIFIED_MESSAGE_RE);
      expect(mocks.videoCore).not.toHaveBeenCalled();
    });
  });

  it("returns 503 when every gwa container is unverified", async () => {
    await withContainers(async ({ broken }) => {
      mocks.connections = [connection(UNVERIFIED_ID, broken.origin)];

      const res = await handleVideoCreate(videoRequest(), "generations");

      expect(res.status).toBe(503);
      expect((await res.json()).error.message).toMatch(UNVERIFIED_MESSAGE_RE);
      expect(mocks.videoCore).not.toHaveBeenCalled();
    });
  });

  it("returns the provider error from [old, capable-500], not the capability 503", async () => {
    await withContainers(async ({ old, patched }) => {
      mocks.connections = [connection(OLD_ID, old.origin), connection(PATCHED_ID, patched.origin)];
      mocks.videoCore.mockResolvedValue(providerFailure());

      const res = await handleVideoCreate(videoRequest(), "generations");

      expect(res.status).toBe(500);
      expect((await res.json()).error.message).toBe(PROVIDER_ERROR);
      expect(mocks.videoCore).toHaveBeenCalledTimes(1);
    });
  });

  it("returns the provider error when the only capable account fails", async () => {
    await withContainers(async ({ patched }) => {
      mocks.connections = [connection(PATCHED_ID, patched.origin)];
      mocks.videoCore.mockResolvedValue(providerFailure());

      const res = await handleVideoCreate(videoRequest(), "generations");

      expect(res.status).toBe(500);
      expect((await res.json()).error.message).toBe(PROVIDER_ERROR);
    });
  });
});
