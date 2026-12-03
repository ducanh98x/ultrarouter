// Gemini Web API image generation — end-to-end through the real core handler
// against a fake local container. The container is local (127.0.0.1), so the
// adapter must talk to it with undici directly and never with the app's global
// fetch (which can route loopback through the outbound proxy).
import http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { handleImageGenerationCore } from "open-sse/handlers/imageGenerationCore.js";

const B64 = Buffer.from("fake-png-bytes").toString("base64");

let server;
let baseUrl;
let lastRequest;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      lastRequest = { method: req.method, url: req.url, headers: req.headers, body: JSON.parse(raw) };
      if (lastRequest.body.prompt === "leak") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("container echoed SECRETCOOKIE123");
        return;
      }
      if (lastRequest.body.prompt === "no-created") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: B64 }] }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ created: 1700000000, data: [{ b64_json: B64, revised_prompt: "cat" }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/openai/v1`;
});

afterAll(() => {
  try {
    server?.close();
  } catch {}
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function generate(body, credentials = { providerSpecificData: { baseUrl } }) {
  return handleImageGenerationCore({
    body,
    modelInfo: { provider: "gemini-web-api", model: "gemini-auto" },
    credentials,
    log: null,
  });
}

describe("gemini-web-api image generation — core", () => {
  it("returns 200 with b64_json from the fake container", async () => {
    const result = await generate({ model: "gemini-auto", prompt: "cat" });

    expect(result.success).toBe(true);
    expect(result.response.status).toBe(200);

    const payload = await result.response.json();
    expect(payload.created).toBe(1700000000);
    expect(payload.data[0].b64_json).toBe(B64);
    expect(payload.data[0].url).toBe(`data:image/png;base64,${B64}`);
    expect(lastRequest.method).toBe("POST");
    expect(lastRequest.url).toBe("/openai/v1/images/generations");
    expect(lastRequest.body).toEqual({
      model: "gemini-auto",
      prompt: "cat",
      n: 1,
      size: "1024x1024",
      response_format: "b64_json",
    });
    expect(lastRequest.headers.authorization).toBeUndefined();
  });

  it("adds created and a data URL when the container omits created", async () => {
    const before = Math.floor(Date.now() / 1000);
    const result = await generate({ model: "gemini-auto", prompt: "no-created" });

    expect(result.success).toBe(true);
    const payload = await result.response.json();
    expect(typeof payload.created).toBe("number");
    expect(payload.created).toBeGreaterThanOrEqual(before);
    expect(payload.data[0].b64_json).toBe(B64);
    expect(payload.data[0].url).toBe(`data:image/png;base64,${B64}`);
  });

  it("calls the container with undici, not the app's global fetch", async () => {
    global.fetch = vi.fn(() => { throw new Error("global fetch must not be used for a local container"); });

    const result = await generate({ model: "gemini-auto", prompt: "cat" });

    expect(result.success).toBe(true);
    expect(global.fetch).not.toHaveBeenCalled();
    const payload = await result.response.json();
    expect(payload.data[0].b64_json).toBe(B64);
  });

  it("still requests b64_json when the client asks for a url", async () => {
    const result = await generate({ model: "gemini-auto", prompt: "cat", response_format: "url" });

    expect(result.success).toBe(true);
    expect(lastRequest.body.response_format).toBe("b64_json");
    const payload = await result.response.json();
    expect(payload.data[0].b64_json).toBe(B64);
  });

  it("sanitizes container error text so the cookie never reaches the client", async () => {
    const result = await generate(
      { model: "gemini-auto", prompt: "leak" },
      { apiKey: "SECRETCOOKIE123", providerSpecificData: { baseUrl } }
    );

    expect(result.success).toBe(false);
    expect(result.status).toBe(500);
    expect(result.error).not.toContain("SECRETCOOKIE123");
    expect(result.error).toContain("[redacted]");
  });

  it("surfaces a container error instead of a broken image", async () => {
    const result = await generate({
      model: "gemini-auto",
      prompt: "cat",
    }, { providerSpecificData: { baseUrl: "http://127.0.0.1:1/openai/v1" } });

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
  });
});
