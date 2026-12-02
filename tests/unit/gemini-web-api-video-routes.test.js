// Gemini Web API video routes — create → poll → content through the real app
// handlers against a fake loopback container.
//
// The public job id must be enough to poll and download: no `x-connection-id`
// header, no custom auth, just the encoded id. The container is 127.0.0.1, so
// the adapter must use undici directly instead of the app's global fetch.
import http from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
  baseUrl: "",
  connectionId: "9c4ab149-4d4a-4de1-aef5-dea46ac495bf",
  secret: "SECRETCOOKIE123",
}));

const authMocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: true, cooldownMs: 0 })),
  clearAccountError: vi.fn(async () => {}),
  extractApiKey: vi.fn(() => null),
  isValidApiKey: vi.fn(async () => true),
}));
const tokenMocks = vi.hoisted(() => ({
  checkAndRefreshToken: vi.fn(async (_p, creds) => creds),
  updateProviderCredentials: vi.fn(async () => {}),
}));

vi.mock("@/sse/services/auth.js", () => authMocks);
vi.mock("@/sse/services/tokenRefresh.js", () => tokenMocks);
vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => ({ requireApiKey: false })),
  getProviderConnectionById: vi.fn(async (id) =>
    id === env.connectionId
      ? {
          id: env.connectionId,
          provider: "gemini-web-api",
          apiKey: env.secret,
          providerSpecificData: { baseUrl: env.baseUrl },
        }
      : null
  ),
  getComboByName: vi.fn(async () => null),
  getModelAliases: vi.fn(async () => ({})),
  getProviderNodes: vi.fn(async () => []),
}));
vi.mock("@/sse/utils/logger.js", () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));

import { decodeJobId } from "open-sse/handlers/videoProviders/gemini-web-api.js";
import { POST as createVideo } from "@/app/api/v1/videos/generations/route.js";
import { GET as getVideo } from "@/app/api/v1/videos/[id]/route.js";
import { GET as getVideoContent } from "@/app/api/v1/videos/[id]/content/route.js";

const MP4 = Buffer.from("MP4FAKE");

let server;
let requests;

beforeAll(async () => {
  requests = [];
  server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });

    if (req.method === "POST" && req.url === "/openai/v1/videos") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "abc123", status: "in_progress" }));
      return;
    }
    if (req.method === "GET" && req.url === "/openai/v1/videos/abc123") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "abc123", status: "completed" }));
      return;
    }
    if (req.method === "GET" && req.url === "/openai/v1/videos/abc123/content") {
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end(MP4);
      return;
    }
    if (req.method === "GET" && req.url === "/openai/v1/videos/secret123/content") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`upstream failure ${env.secret}`);
      return;
    }
    res.writeHead(409, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not ready" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  env.baseUrl = `http://127.0.0.1:${server.address().port}/openai/v1`;
});

afterAll(() => {
  try {
    server?.close();
  } catch {}
});

beforeEach(() => {
  requests = [];
  authMocks.getProviderCredentials.mockReset();
  authMocks.getProviderCredentials.mockResolvedValue({
    connectionId: env.connectionId,
    providerSpecificData: { baseUrl: env.baseUrl },
  });
  authMocks.markAccountUnavailable.mockClear();
  tokenMocks.checkAndRefreshToken.mockClear();
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const createRequest = () =>
  new Request("http://localhost/v1/videos/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-web-api/gemini-auto", prompt: "cat" }),
  });

const pollRequest = (id) => new Request(`http://localhost/v1/videos/${id}`);
const contentRequest = (id) => new Request(`http://localhost/v1/videos/${id}/content`);
const params = (id) => ({ params: Promise.resolve({ id }) });

describe("gemini-web-api video routes", () => {
  it("create returns an encoded job id and posts to the container", async () => {
    const res = await createVideo(createRequest());

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toMatch(/^gwa_[A-Za-z0-9_-]+$/);
    expect(decodeJobId(body.id)).toEqual({ connectionId: env.connectionId, upstreamId: "abc123" });
    expect(res.headers.get("x-ur-connection-id")).toBe(env.connectionId);

    const posted = requests.find((r) => r.method === "POST");
    expect(posted.url).toBe("/openai/v1/videos");
    expect(posted.headers.authorization).toBeUndefined();
  });

  it("polls with the encoded id alone (no x-connection-id)", async () => {
    const createRes = await createVideo(createRequest());
    const created = await createRes.json();
    expect(JSON.stringify(created)).not.toContain("abc123");

    const res = await getVideo(pollRequest(created.id), params(created.id));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("completed");
    expect(body.id).toBe(created.id);
    expect(body.content_url).toBe(`/v1/videos/${created.id}/content`);
    expect(JSON.stringify(body)).not.toContain("abc123");
    expect(requests.some((r) => r.url === "/openai/v1/videos/abc123" && !r.headers["x-connection-id"])).toBe(true);
  });

  it("streams the container video bytes from the content route", async () => {
    const created = await (await createVideo(createRequest())).json();

    const res = await getVideoContent(contentRequest(created.id), params(created.id));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(res.headers.get("content-disposition")).toBe('inline; filename="video.mp4"');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(MP4);
  });

  it("returns 404 for a garbage video id", async () => {
    const res = await getVideoContent(contentRequest("video_abc"), params("video_abc"));
    expect(res.status).toBe(404);
    expect((await res.json()).error.message).toBe("Unknown video id");
  });

  it("returns 409 when the container has no content yet", async () => {
    const job = (await import("open-sse/handlers/videoProviders/gemini-web-api.js")).default;
    const id = job.encodeJobId(env.connectionId, "zzz");

    const res = await getVideoContent(contentRequest(id), params(id));
    expect(res.status).toBe(409);
  });

  it("errors before touching the container when no connection matches the id", async () => {
    const job = (await import("open-sse/handlers/videoProviders/gemini-web-api.js")).default;
    const id = job.encodeJobId("00000000-0000-4000-8000-000000000000", "abc123");

    const res = await getVideoContent(contentRequest(id), params(id));
    expect(res.status).toBe(404);
    expect(requests).toHaveLength(0);
  });

  it("uses undici, not the app's global fetch, for the loopback container", async () => {
    global.fetch = vi.fn(() => { throw new Error("global fetch must not be used for a local container"); });

    const created = await (await createVideo(createRequest())).json();
    expect(created.id).toMatch(/^gwa_/);

    const polled = await getVideo(pollRequest(created.id), params(created.id));
    expect(polled.status).toBe(200);
    await polled.json();

    const content = await getVideoContent(contentRequest(created.id), params(created.id));
    expect(content.status).toBe(200);
    await content.arrayBuffer();

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("sanitizes a non-404 error from the container", async () => {
    const job = (await import("open-sse/handlers/videoProviders/gemini-web-api.js")).default;
    const id = job.encodeJobId(env.connectionId, "secret123");

    const res = await getVideoContent(contentRequest(id), params(id));
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toBe("application/json");
    const raw = await res.text();
    expect(raw).not.toContain(env.secret);
    expect(raw).toContain("[redacted]");
  });
});
