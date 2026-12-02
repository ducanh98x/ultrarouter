// Gemini Web API image adapter — URL/body/header contract for the local container.
import http from "node:http";
import { describe, expect, it } from "vitest";
import adapter from "open-sse/handlers/imageProviders/gemini-web-api.js";
import { getImageAdapter } from "open-sse/handlers/imageProviders/index.js";
import { PROVIDER_MEDIA } from "open-sse/providers/index.js";

const creds = { providerSpecificData: { baseUrl: "http://127.0.0.1:41002/openai/v1" } };

const DATA_URL = "data:image/png;base64,AAA";

function startHealthServer(body) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({
        origin: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

describe("gemini-web-api image adapter", () => {
  it("builds the container image URL from the connection", () => {
    expect(adapter.buildUrl("gemini-auto", creds))
      .toBe("http://127.0.0.1:41002/openai/v1/images/generations");
  });

  it("defaults to b64_json and forwards model/prompt/n/size", () => {
    expect(adapter.buildBody("gemini-auto", { prompt: "cat", size: "1024x1024" }))
      .toEqual({ model: "gemini-auto", prompt: "cat", n: 1, size: "1024x1024", response_format: "b64_json" });
  });

  it("always asks the container for b64_json (Google image URLs need the session cookie)", () => {
    expect(adapter.buildBody("gemini-auto", { prompt: "cat", response_format: "url" }).response_format).toBe("b64_json");
  });

  it("tolerates a trailing slash on the connection base URL", () => {
    expect(adapter.buildUrl("gemini-auto", { providerSpecificData: { baseUrl: "http://127.0.0.1:41002/openai/v1/" } }))
      .toBe("http://127.0.0.1:41002/openai/v1/images/generations");
  });

  it("falls back to the registry media URL without a connection base URL", () => {
    expect(adapter.buildUrl("gemini-auto", {}))
      .toBe(PROVIDER_MEDIA["gemini-web-api"].imageConfig.baseUrl);
  });

  it("never forwards the stored Google cookie to the container", () => {
    const headers = adapter.buildHeaders({ apiKey: "SID=secret" });
    expect(headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.stringify(headers)).not.toContain("SID=");
  });

  it("is registered as a local adapter that normalize passes through", () => {
    expect(getImageAdapter("gemini-web-api")).toBe(adapter);
    expect(adapter.local).toBe(true);
    const body = { created: 1, data: [{ b64_json: "AAA" }] };
    expect(adapter.normalize(body)).toBe(body);
  });

  it("skips the bearer refresh path (the container takes no auth)", () => {
    expect(adapter.noAuth).toBe(true);
  });
});

describe("gemini-web-api image adapter reference images", () => {
  it("forwards a data URL array as images", () => {
    const body = adapter.buildBody("gemini-auto", { prompt: "cat", images: [DATA_URL] });
    expect(body.images).toEqual([DATA_URL]);
  });

  it("accepts a single image string", () => {
    const body = adapter.buildBody("gemini-auto", { prompt: "cat", image: DATA_URL });
    expect(body.images).toEqual([DATA_URL]);
  });

  it("keeps the wire shape unchanged when no reference image is present", () => {
    const body = adapter.buildBody("gemini-auto", { prompt: "cat" });
    expect(body).toEqual({
      model: "gemini-auto",
      prompt: "cat",
      n: 1,
      size: "1024x1024",
      response_format: "b64_json",
    });
  });

  it("rejects a non-data URL in buildBody", () => {
    expect(() => adapter.buildBody("gemini-auto", { prompt: "cat", images: ["https://x/y.png"] }))
      .toThrow("images must be data URLs (base64)");
  });

  it("rejects a non-data URL in validate before probing the container", async () => {
    await expect(
      adapter.validate({ prompt: "cat", images: ["https://x/y.png"] }, creds)
    ).rejects.toThrow("images must be data URLs (base64)");
  });

  it("passes validate when the container advertises inputImages", async () => {
    const server = await startHealthServer({ status: "ok", capabilities: { inputImages: true } });
    try {
      const connection = { providerSpecificData: { baseUrl: `${server.origin}/openai/v1` } };
      await expect(
        adapter.validate({ prompt: "cat", images: [DATA_URL] }, connection)
      ).resolves.toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("rejects reference images on an old container without the capability", async () => {
    const server = await startHealthServer({ status: "ok", service: "gemini-web-to-api" });
    try {
      const connection = { providerSpecificData: { baseUrl: `${server.origin}/openai/v1` } };
      await expect(
        adapter.validate({ prompt: "cat", images: [DATA_URL] }, connection)
      ).rejects.toThrow("container does not support reference images; rebuild the image from source");
    } finally {
      await server.close();
    }
  });
});
