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

// The container's real job id shape: `video_` + 32 lowercase hex characters.
const UPSTREAM_ID = "video_0123456789abcdef0123456789abcdef";
const MISSING_UPSTREAM_ID = "video_ffffffffffffffffffffffffffffffff";
const SECRET_UPSTREAM_ID = "video_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const FAILED_UPSTREAM_ID = "video_dddddddddddddddddddddddddddddddd";

const state = vi.hoisted(() => ({ connections: new Map(), updates: [] }));

const authMocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  clearAccountError: vi.fn(async () => {}),
  extractApiKey: vi.fn(() => null),
  isValidApiKey: vi.fn(async () => true),
}));
const tokenMocks = vi.hoisted(() => ({
  checkAndRefreshToken: vi.fn(async (_p, creds) => creds),
  updateProviderCredentials: vi.fn(async () => {}),
}));

// Keep the real markAccountUnavailable so a test can prove which lock was
// written; only credential selection and key checks are stubbed.
vi.mock("@/sse/services/auth.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getProviderCredentials: authMocks.getProviderCredentials,
    clearAccountError: authMocks.clearAccountError,
    extractApiKey: authMocks.extractApiKey,
    isValidApiKey: authMocks.isValidApiKey,
  };
});
vi.mock("@/sse/services/tokenRefresh.js", () => tokenMocks);
vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => ({ requireApiKey: false })),
  getProviderConnectionById: vi.fn(async (id) => state.connections.get(id) || null),
  getProviderConnections: vi.fn(async ({ provider } = {}) =>
    [...state.connections.values()].filter((conn) => !provider || conn.provider === provider)
  ),
  updateProviderConnection: vi.fn(async (id, patch) => {
    state.updates.push({ id, patch });
    const current = state.connections.get(id) || { id };
    const updated = { ...current, ...patch };
    state.connections.set(id, updated);
    return updated;
  }),
  getComboByName: vi.fn(async () => null),
  getModelAliases: vi.fn(async () => ({})),
  getProviderNodes: vi.fn(async () => []),
}));
vi.mock("@/sse/utils/logger.js", () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));

import { decodeJobId, encodeJobId } from "open-sse/handlers/videoProviders/gemini-web-api.js";
import { POST as createVideo } from "@/app/api/v1/videos/generations/route.js";
import { GET as getVideo } from "@/app/api/v1/videos/[id]/route.js";
import { GET as getVideoContent } from "@/app/api/v1/videos/[id]/content/route.js";

const MP4 = Buffer.from("MP4FAKE");
const PNG = Buffer.from("fake-png-bytes");

let server;
let requests;

beforeAll(async () => {
  requests = [];
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method, url: req.url, headers: req.headers, bodyText });

      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", capabilities: { inputImages: true } }));
        return;
      }
      // A connection whose container refuses the model before creating a job.
      if (req.url.startsWith("/bad/")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: { message: 'unsupported Gemini model "gemini-auto"; available models: gemini-auto' },
        }));
        return;
      }
      // A container that is not ready yet: no job was created.
      if (req.url.startsWith("/unavailable/")) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "session not ready" } }));
        return;
      }
      // A 5xx that may have created the job: must be returned, not retried.
      if (req.url.startsWith("/flaky/")) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "upstream connection reset" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/openai/v1/videos") {
        if (bodyText.includes('"prompt":"busy"')) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "another video job is running" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: UPSTREAM_ID, status: "in_progress" }));
        return;
      }
      if (req.method === "GET" && req.url === `/openai/v1/videos/${UPSTREAM_ID}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: UPSTREAM_ID, status: "completed", seconds: 8 }));
        return;
      }
      if (req.method === "GET" && req.url === `/openai/v1/videos/${FAILED_UPSTREAM_ID}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: FAILED_UPSTREAM_ID, status: "failed", error: "render failed" }));
        return;
      }
      if (req.method === "GET" && req.url === `/openai/v1/videos/${UPSTREAM_ID}/content`) {
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end(MP4);
        return;
      }
      if (req.method === "GET" && req.url === `/openai/v1/videos/${SECRET_UPSTREAM_ID}/content`) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`upstream failure ${env.secret}`);
        return;
      }
      if (req.method === "GET" && req.url === `/openai/v1/videos/${MISSING_UPSTREAM_ID}`) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "video job not found" } }));
        return;
      }
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not ready" }));
    });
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
  state.updates = [];
  state.connections.clear();
  state.connections.set(env.connectionId, {
    id: env.connectionId,
    provider: "gemini-web-api",
    apiKey: env.secret,
    providerSpecificData: { baseUrl: env.baseUrl },
  });

  authMocks.getProviderCredentials.mockReset();
  authMocks.getProviderCredentials.mockResolvedValue({
    connectionId: env.connectionId,
    providerSpecificData: { baseUrl: env.baseUrl },
  });
  authMocks.clearAccountError.mockClear();
  tokenMocks.checkAndRefreshToken.mockClear();
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const createRequest = (body = { model: "gemini-web-api/gemini-auto", prompt: "cat" }) =>
  new Request("http://localhost/v1/videos/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const pollRequest = (id) => new Request(`http://localhost/v1/videos/${id}`);
const contentRequest = (id) => new Request(`http://localhost/v1/videos/${id}/content`);
const params = (id) => ({ params: Promise.resolve({ id }) });

const postedVideo = () =>
  requests.find((r) => r.method === "POST" && r.url === "/openai/v1/videos");

describe("gemini-web-api video routes", () => {
  it("create returns an encoded job id and posts to the container", async () => {
    const res = await createVideo(createRequest());

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toMatch(/^gwa_[A-Za-z0-9_-]+$/);
    expect(body.request_id).toBe(body.id);
    expect(body.status).toBe("pending");
    expect(body.video).toBeUndefined();
    expect(body.content_url).toBeUndefined();
    expect(decodeJobId(body.id)).toEqual({ connectionId: env.connectionId, upstreamId: UPSTREAM_ID });
    expect(res.headers.get("x-ur-connection-id")).toBe(env.connectionId);

    const posted = postedVideo();
    expect(posted.url).toBe("/openai/v1/videos");
    expect(posted.headers.authorization).toBeUndefined();
  });

  it("rejects a non-W:H aspect_ratio with a 400 before creating a job", async () => {
    const res = await createVideo(
      createRequest({ model: "gemini-web-api/gemini-auto", prompt: "cat", aspect_ratio: "wide" })
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain("aspect_ratio must be a width:height ratio");
    expect(postedVideo()).toBeUndefined();
  });

  it("polls with the encoded id alone (no x-connection-id)", async () => {
    const createRes = await createVideo(createRequest());
    const created = await createRes.json();
    expect(JSON.stringify(created)).not.toContain(UPSTREAM_ID);

    const res = await getVideo(pollRequest(created.id), params(created.id));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("done");
    expect(body.id).toBe(created.id);
    expect(body.request_id).toBe(created.id);
    expect(body.video.url).toBe(`http://localhost/v1/videos/${created.id}/content`);
    expect(body.video.duration).toBe(8);
    expect(body.content_url).toBe(`/v1/videos/${created.id}/content`);
    expect(JSON.stringify(body)).not.toContain(UPSTREAM_ID);
    expect(requests.some((r) => r.url === `/openai/v1/videos/${UPSTREAM_ID}` && !r.headers["x-connection-id"])).toBe(true);
  });

  it("maps a failed poll to status failed with an error object", async () => {
    const id = encodeJobId(env.connectionId, FAILED_UPSTREAM_ID);

    const res = await getVideo(pollRequest(id), params(id));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("failed");
    expect(body.id).toBe(id);
    expect(body.request_id).toBe(id);
    expect(body.error).toEqual({ message: "render failed" });
    expect(body.video).toBeUndefined();
    expect(body.content_url).toBeUndefined();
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
    const id = encodeJobId(env.connectionId, MISSING_UPSTREAM_ID);

    const res = await getVideoContent(contentRequest(id), params(id));
    expect(res.status).toBe(409);
  });

  it("errors before touching the container when no connection matches the id", async () => {
    const id = encodeJobId("00000000-0000-4000-8000-000000000000", UPSTREAM_ID);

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
    const id = encodeJobId(env.connectionId, SECRET_UPSTREAM_ID);

    const res = await getVideoContent(contentRequest(id), params(id));
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toBe("application/json");
    const raw = await res.text();
    expect(raw).not.toContain(env.secret);
    expect(raw).toContain("[redacted]");
  });
});

describe("gemini-web-api video account rotation", () => {
  it("rotates to the next account when the container rejects the model before creating a job", async () => {
    const firstId = "11111111-1111-4111-8111-111111111111";
    const badBaseUrl = `${new URL(env.baseUrl).origin}/bad/openai/v1`;
    state.connections.set(firstId, {
      id: firstId,
      provider: "gemini-web-api",
      providerSpecificData: { baseUrl: badBaseUrl },
    });
    authMocks.getProviderCredentials
      .mockResolvedValueOnce({ connectionId: firstId, providerSpecificData: { baseUrl: badBaseUrl } })
      .mockResolvedValueOnce({ connectionId: env.connectionId, providerSpecificData: { baseUrl: env.baseUrl } });

    const res = await createVideo(createRequest());

    expect(res.status).toBe(200);
    expect(res.headers.get("x-ur-connection-id")).toBe(env.connectionId);
    expect(authMocks.getProviderCredentials).toHaveBeenCalledTimes(2);
    const retryExclusions = authMocks.getProviderCredentials.mock.calls[1][1];
    expect(retryExclusions.has(firstId)).toBe(true);

    // The healthy account is only missing this model: lock that model, not the
    // whole connection, so chat/image rotation still sees the account.
    const lock = state.updates.find(
      ({ id, patch }) => id === firstId && patch["modelLock_gemini-auto"]
    );
    expect(lock).toBeTruthy();
    expect(lock.patch).not.toHaveProperty("modelLock___all");
    expect(lock.patch.errorCode).toBe(400);
  });

  it("rotates on a 503 from a container that has not created a job yet", async () => {
    const firstId = "22222222-2222-4222-8222-222222222222";
    const unavailableBaseUrl = `${new URL(env.baseUrl).origin}/unavailable/openai/v1`;
    state.connections.set(firstId, {
      id: firstId,
      provider: "gemini-web-api",
      providerSpecificData: { baseUrl: unavailableBaseUrl },
    });
    authMocks.getProviderCredentials
      .mockResolvedValueOnce({ connectionId: firstId, providerSpecificData: { baseUrl: unavailableBaseUrl } })
      .mockResolvedValueOnce({ connectionId: env.connectionId, providerSpecificData: { baseUrl: env.baseUrl } });

    const res = await createVideo(createRequest());

    expect(res.status).toBe(200);
    expect(res.headers.get("x-ur-connection-id")).toBe(env.connectionId);
    expect(authMocks.getProviderCredentials).toHaveBeenCalledTimes(2);
  });

  it("does not rotate on a 502 that may already have created the job", async () => {
    const firstId = "33333333-3333-4333-8333-333333333333";
    const flakyBaseUrl = `${new URL(env.baseUrl).origin}/flaky/openai/v1`;
    state.connections.set(firstId, {
      id: firstId,
      provider: "gemini-web-api",
      providerSpecificData: { baseUrl: flakyBaseUrl },
    });
    authMocks.getProviderCredentials.mockResolvedValueOnce({
      connectionId: firstId,
      providerSpecificData: { baseUrl: flakyBaseUrl },
    });

    const res = await createVideo(createRequest());

    expect(res.status).toBe(502);
    expect(authMocks.getProviderCredentials).toHaveBeenCalledTimes(1);
    expect(state.updates.find(({ id }) => id === firstId)).toBeTruthy();
  });

  it("does not rotate or lock for a second video job on the same account", async () => {
    const res = await createVideo(createRequest({ model: "gemini-web-api/gemini-auto", prompt: "busy" }));

    expect(res.status).toBe(429);
    expect(authMocks.getProviderCredentials).toHaveBeenCalledTimes(1);
    expect(state.updates).toEqual([]);
  });
});

describe("gemini-web-api video poll error handling", () => {
  it("returns a poll 404 without locking the connection", async () => {
    const id = encodeJobId(env.connectionId, MISSING_UPSTREAM_ID);

    const res = await getVideo(pollRequest(id), params(id));

    expect(res.status).toBe(404);
    expect(state.updates).toEqual([]);
    expect(requests.some((r) => r.url === `/openai/v1/videos/${MISSING_UPSTREAM_ID}`)).toBe(true);
  });

  it("returns 404 for a gwa_ id that fails decode instead of falling back to xAI", async () => {
    const invalid = encodeJobId(env.connectionId, "UPPER");
    expect(decodeJobId(invalid)).toBeNull();

    const polled = await getVideo(pollRequest(invalid), params(invalid));
    expect(polled.status).toBe(404);
    expect((await polled.json()).error.message).toBe("Unknown video id");

    const content = await getVideoContent(contentRequest(invalid), params(invalid));
    expect(content.status).toBe(404);
    expect(requests).toHaveLength(0);
  });
});

describe("gemini-web-api multipart video create", () => {
  it("builds a JSON container body with a reference image data URL", async () => {
    const form = new FormData();
    form.append("model", "gwa/gemini-auto");
    form.append("prompt", "cat");
    form.append("input_reference", new Blob([PNG], { type: "image/png" }), "ref.png");
    const request = new Request("http://localhost/v1/videos/generations", {
      method: "POST",
      body: form,
    });

    const res = await createVideo(request);

    expect(res.status).toBe(200);
    const posted = postedVideo();
    expect(posted.headers["content-type"]).toContain("application/json");
    const body = JSON.parse(posted.bodyText);
    expect(body.model).toBe("gemini-auto");
    expect(body.prompt).toBe("cat");
    expect(body.images).toEqual([`data:image/png;base64,${PNG.toString("base64")}`]);
  });

  it("forwards non-gemini multipart bytes untouched", async () => {
    const form = new FormData();
    form.append("model", "xai/grok-imagine-video");
    form.append("prompt", "cat");
    form.append("input_reference", new Blob([PNG], { type: "image/png" }), "ref.png");
    const request = new Request("http://localhost/v1/videos/generations", {
      method: "POST",
      body: form,
    });
    const expected = Buffer.from(await request.clone().arrayBuffer());

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: "video_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", status: "pending" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    global.fetch = fetchMock;

    const res = await createVideo(request);

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://api.x.ai/v1/videos/generations");
    expect(init.headers["Content-Type"]).toContain("multipart/form-data");
    expect(Buffer.from(init.body)).toEqual(expected);
  });
});
