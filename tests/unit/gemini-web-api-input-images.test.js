// Gemini Web API reference images — capability probe and core 400 paths.
//
// The old container accepts neither `images` nor advertises the capability, so
// the router must fail loudly (400) instead of silently dropping the reference
// image. The capability is read from /health per request and cached per
// container origin, so a rebuilt container is picked up without pressing Test.
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkInputImagesSupport, clearInputImagesCache } from "@/lib/geminiWebApi/health.js";
import { handleImageGenerationCore } from "open-sse/handlers/imageGenerationCore.js";
import { handleVideoProxyCore } from "open-sse/handlers/videoCore.js";
import { getExecutor } from "open-sse/executors/index.js";

const DATA_URL = "data:image/png;base64,AAA";
const CAPABILITY_MESSAGE =
  "container does not support reference images; rebuild the image from source";

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

/** Fake loopback container: records every request and answers /health + media. */
function startContainer({ inputImages, mediaResponse, healthStatus = 200 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const entry = { method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null };
      requests.push(entry);

      if (req.url === "/health") {
        res.writeHead(healthStatus, { "content-type": "application/json" });
        res.end(JSON.stringify(
          healthStatus === 200
            ? {
                status: "ok",
                service: "gemini-web-to-api",
                capabilities: inputImages === undefined ? {} : { inputImages },
              }
            : { error: "busy" }
        ));
        return;
      }

      const reply = mediaResponse || (
        req.url.endsWith("/images/generations")
          ? { created: 1700000000, data: [{ b64_json: "AAA" }] }
          : { id: "video_0123456789abcdef0123456789abcdef", status: "in_progress" }
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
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

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("gemini-web-api inputImages capability", () => {
  it("reads capabilities.inputImages from /health", async () => {
    const server = await startContainer({ inputImages: true });
    try {
      await expect(
        checkInputImagesSupport(`${server.origin}/openai/v1`)
      ).resolves.toBe(true);
      expect(server.requests.map((r) => r.url)).toEqual(["/health"]);
    } finally {
      await server.close();
    }
  });

  it("returns false when the old container omits the capability", async () => {
    const server = await startContainer({});
    try {
      await expect(
        checkInputImagesSupport(`${server.origin}/openai/v1`)
      ).resolves.toBe(false);
    } finally {
      await server.close();
    }
  });

  it("returns false for an explicit false capability", async () => {
    const server = await startContainer({ inputImages: false });
    try {
      await expect(
        checkInputImagesSupport(`${server.origin}/openai/v1`)
      ).resolves.toBe(false);
    } finally {
      await server.close();
    }
  });

  it("caches per container origin", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ capabilities: { inputImages: true } }));

    expect(await checkInputImagesSupport("http://cache-same.invalid/openai/v1", { fetchImpl })).toBe(true);
    expect(await checkInputImagesSupport("http://cache-same.invalid/openai/v1", { fetchImpl })).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not share the cache between containers", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ capabilities: { inputImages: true } }));

    await checkInputImagesSupport("http://cache-one.invalid/openai/v1", { fetchImpl });
    await checkInputImagesSupport("http://cache-two.invalid/openai/v1", { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("treats a non-boolean capability as unsupported", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ capabilities: { inputImages: "true" } }));
    await expect(
      checkInputImagesSupport("http://cache-string.invalid/openai/v1", { fetchImpl })
    ).resolves.toBe(false);
  });

  it("surfaces a non-200 probe as a 503 and does not cache it", async () => {
    const base = "http://probe-500.invalid/openai/v1";
    const failing = vi.fn(async () => jsonResponse({}, { ok: false, status: 500 }));
    await expect(checkInputImagesSupport(base, { fetchImpl: failing })).rejects.toMatchObject({
      message: "container health check failed; retry",
      status: 503,
    });

    const healthy = vi.fn(async () => jsonResponse({ capabilities: { inputImages: true } }));
    await expect(checkInputImagesSupport(base, { fetchImpl: healthy })).resolves.toBe(true);
    expect(healthy).toHaveBeenCalledTimes(1);
  });

  it("surfaces invalid JSON as a 503 instead of an old-container verdict", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new Error("bad json"); },
    }));
    await expect(
      checkInputImagesSupport("http://probe-json.invalid/openai/v1", { fetchImpl })
    ).rejects.toMatchObject({
      message: "container health check failed; retry",
      status: 503,
    });
  });

  it("dedupes concurrent probes for the same origin", async () => {
    const base = "http://probe-inflight.invalid/openai/v1";
    let resolveProbe;
    const fetchImpl = vi.fn(() => new Promise((resolve) => { resolveProbe = resolve; }));

    const first = checkInputImagesSupport(base, { fetchImpl });
    const second = checkInputImagesSupport(base, { fetchImpl });
    resolveProbe(jsonResponse({ capabilities: { inputImages: true } }));

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("invalidates one container origin without dropping the others", async () => {
    const fetchOne = vi.fn(async () => jsonResponse({ capabilities: { inputImages: true } }));
    const fetchTwo = vi.fn(async () => jsonResponse({ capabilities: { inputImages: true } }));
    const one = "http://invalidate-one.invalid/openai/v1";
    const two = "http://invalidate-two.invalid/openai/v1";

    await checkInputImagesSupport(one, { fetchImpl: fetchOne });
    await checkInputImagesSupport(two, { fetchImpl: fetchTwo });
    clearInputImagesCache(one);

    await checkInputImagesSupport(one, { fetchImpl: fetchOne });
    await checkInputImagesSupport(two, { fetchImpl: fetchTwo });
    expect(fetchOne).toHaveBeenCalledTimes(2);
    expect(fetchTwo).toHaveBeenCalledTimes(1);
  });

  it("clears every cached origin when called without a base URL", async () => {
    const fetchOne = vi.fn(async () => jsonResponse({ capabilities: { inputImages: true } }));
    const fetchTwo = vi.fn(async () => jsonResponse({ capabilities: { inputImages: true } }));

    await checkInputImagesSupport("http://invalidate-all-one.invalid/openai/v1", { fetchImpl: fetchOne });
    await checkInputImagesSupport("http://invalidate-all-two.invalid/openai/v1", { fetchImpl: fetchTwo });
    clearInputImagesCache();

    await checkInputImagesSupport("http://invalidate-all-one.invalid/openai/v1", { fetchImpl: fetchOne });
    await checkInputImagesSupport("http://invalidate-all-two.invalid/openai/v1", { fetchImpl: fetchTwo });
    expect(fetchOne).toHaveBeenCalledTimes(2);
    expect(fetchTwo).toHaveBeenCalledTimes(2);
  });

  it("probes a loopback container with undici, not the app's global fetch", async () => {
    const server = await startContainer({ inputImages: true });
    global.fetch = vi.fn(() => {
      throw new Error("global fetch must not be used for a local container");
    });
    try {
      await expect(
        checkInputImagesSupport(`${server.origin}/openai/v1`)
      ).resolves.toBe(true);
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
});

describe("gemini-web-api image core reference image validation", () => {
  const generate = (body, baseUrl) =>
    handleImageGenerationCore({
      body,
      modelInfo: { provider: "gemini-web-api", model: "gemini-auto" },
      credentials: { providerSpecificData: { baseUrl } },
      log: null,
    });

  it("returns 400 for a non-data URL and never calls the container", async () => {
    const server = await startContainer({ inputImages: true });
    try {
      const result = await generate(
        { prompt: "cat", images: ["https://x/y.png"] },
        `${server.origin}/openai/v1`
      );

      expect(result.success).toBe(false);
      expect(result.status).toBe(400);
      expect(result.error).toContain("images must be data URLs (base64)");
      expect(server.requests).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("returns 400 on an old container instead of dropping the image", async () => {
    const server = await startContainer({});
    try {
      const result = await generate(
        { prompt: "cat", images: [DATA_URL] },
        `${server.origin}/openai/v1`
      );

      expect(result.success).toBe(false);
      expect(result.status).toBe(400);
      expect(result.error).toContain(CAPABILITY_MESSAGE);
      expect(server.requests.map((r) => r.url)).toEqual(["/health"]);
    } finally {
      await server.close();
    }
  });

  it("returns 503 (not the rebuild message) when the probe itself fails", async () => {
    const server = await startContainer({ healthStatus: 500 });
    try {
      const result = await generate(
        { prompt: "cat", images: [DATA_URL] },
        `${server.origin}/openai/v1`
      );

      expect(result.success).toBe(false);
      expect(result.status).toBe(503);
      expect(result.error).toContain("container health check failed; retry");
      expect(result.error).not.toContain(CAPABILITY_MESSAGE);
      expect(server.requests.map((r) => r.url)).toEqual(["/health"]);
    } finally {
      await server.close();
    }
  });

  it("accepts images as a single string", async () => {
    const server = await startContainer({ inputImages: true });
    try {
      const result = await generate(
        { prompt: "cat", images: DATA_URL },
        `${server.origin}/openai/v1`
      );

      expect(result.success).toBe(true);
      const imageRequest = server.requests.find((r) => r.url.endsWith("/images/generations"));
      expect(imageRequest.body.images).toEqual([DATA_URL]);
    } finally {
      await server.close();
    }
  });

  it("forwards images when the container supports them", async () => {
    const server = await startContainer({ inputImages: true });
    try {
      const result = await generate(
        { prompt: "cat", images: [DATA_URL] },
        `${server.origin}/openai/v1`
      );

      expect(result.success).toBe(true);
      const imageRequest = server.requests.find((r) => r.url.endsWith("/images/generations"));
      expect(imageRequest.body.images).toEqual([DATA_URL]);
    } finally {
      await server.close();
    }
  });

  it("does not refresh credentials when the no-auth container returns 401", async () => {
    const executor = getExecutor("gemini-web-api");
    const refresh = vi.spyOn(executor, "refreshCredentials");
    // A 401 for every media call; /health stays healthy.
    const unauthorized = http.createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", capabilities: { inputImages: true } }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "expired cookie" } }));
    });
    await new Promise((resolve) => unauthorized.listen(0, "127.0.0.1", resolve));
    try {
      expect(executor.noAuth).toBe(false);
      const baseUrl = `http://127.0.0.1:${unauthorized.address().port}/openai/v1`;
      const result = await generate({ prompt: "cat" }, baseUrl);

      expect(result.status).toBe(401);
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      await new Promise((done) => unauthorized.close(done));
    }
  });
});

describe("gemini-web-api video core reference image validation", () => {
  function generateVideo(rawBody, baseUrl) {
    return handleVideoProxyCore({
      provider: "gemini-web-api",
      action: "generations",
      requestId: null,
      rawBody,
      contentType: "application/json",
      credentials: { providerSpecificData: { baseUrl } },
      log: null,
    });
  }

  it("returns 400 for a non-data URL", async () => {
    const server = await startContainer({ inputImages: true });
    try {
      const rawBody = JSON.stringify({ prompt: "cat", images: ["https://x/y.png"] });
      const result = await generateVideo(rawBody, `${server.origin}/openai/v1`);

      expect(result.success).toBe(false);
      expect(result.status).toBe(400);
      expect(result.error).toContain("images must be data URLs (base64)");
      expect(server.requests).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("returns 400 on an old container instead of dropping the image", async () => {
    const server = await startContainer({});
    try {
      const rawBody = JSON.stringify({ prompt: "cat", images: [DATA_URL] });
      const result = await generateVideo(rawBody, `${server.origin}/openai/v1`);

      expect(result.success).toBe(false);
      expect(result.status).toBe(400);
      expect(result.error).toContain(CAPABILITY_MESSAGE);
      expect(server.requests.map((r) => r.url)).toEqual(["/health"]);
    } finally {
      await server.close();
    }
  });

  it("returns 503 (not the rebuild message) when the probe itself fails", async () => {
    const server = await startContainer({ healthStatus: 500 });
    try {
      const rawBody = JSON.stringify({ prompt: "cat", images: [DATA_URL] });
      const result = await generateVideo(rawBody, `${server.origin}/openai/v1`);

      expect(result.success).toBe(false);
      expect(result.status).toBe(503);
      expect(result.error).toContain("container health check failed; retry");
      expect(result.error).not.toContain(CAPABILITY_MESSAGE);
      expect(server.requests.map((r) => r.url)).toEqual(["/health"]);
    } finally {
      await server.close();
    }
  });

  it("promotes a single image string before forwarding", async () => {
    const server = await startContainer({ inputImages: true });
    try {
      const rawBody = JSON.stringify({ prompt: "cat", model: "gemini-auto", image: DATA_URL });
      const result = await generateVideo(rawBody, `${server.origin}/openai/v1`);

      expect(result.success).toBe(true);
      const post = server.requests.find((r) => r.method === "POST");
      expect(post.body).toEqual({ prompt: "cat", model: "gemini-auto", images: [DATA_URL] });
    } finally {
      await server.close();
    }
  });

  it("forwards the body with images unchanged when supported", async () => {
    const server = await startContainer({ inputImages: true });
    try {
      const rawBody = JSON.stringify({ prompt: "cat", images: [DATA_URL] });
      const result = await generateVideo(rawBody, `${server.origin}/openai/v1`);

      expect(result.success).toBe(true);
      const post = server.requests.find((r) => r.method === "POST");
      expect(post.url).toBe("/openai/v1/videos");
      expect(post.body).toEqual({ prompt: "cat", images: [DATA_URL] });
    } finally {
      await server.close();
    }
  });
});
