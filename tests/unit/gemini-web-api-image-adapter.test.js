// Gemini Web API image adapter — URL/body/header contract for the local container.
import http from "node:http";
import { describe, expect, it } from "vitest";
import adapter from "open-sse/handlers/imageProviders/gemini-web-api.js";
import { getImageAdapter } from "open-sse/handlers/imageProviders/index.js";
import { PROVIDER_MEDIA } from "open-sse/providers/index.js";

const creds = { providerSpecificData: { baseUrl: "http://127.0.0.1:41002/openai/v1" } };

const DATA_URL = "data:image/png;base64,AAA";

function startHealthServer(body, status = 200) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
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
    const body = { created: 1, data: [{ url: "https://example.test/image.png" }] };
    expect(adapter.normalize(body)).toBe(body);
  });

  it("skips the bearer refresh path (the container takes no auth)", () => {
    expect(adapter.noAuth).toBe(true);
  });
});

describe("gemini-web-api image response normalization", () => {
  it("adds a PNG data URL next to b64_json", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString("base64");
    const out = adapter.normalize({ created: 1, data: [{ b64_json: png }] });

    expect(out.data[0].b64_json).toBe(png);
    expect(out.data[0].url).toBe(`data:image/png;base64,${png}`);
  });

  it("detects a JPEG signature", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");
    const out = adapter.normalize({ created: 1, data: [{ b64_json: jpeg }] });

    expect(out.data[0].url).toBe(`data:image/jpeg;base64,${jpeg}`);
  });

  it("detects a WebP signature", () => {
    const webp = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x1a, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]).toString("base64");
    const out = adapter.normalize({ created: 1, data: [{ b64_json: webp }] });

    expect(out.data[0].url).toBe(`data:image/webp;base64,${webp}`);
  });

  it("defaults an unknown signature to image/png", () => {
    const out = adapter.normalize({ created: 1, data: [{ b64_json: "AAA" }] });
    expect(out.data[0].url).toBe("data:image/png;base64,AAA");
  });

  it("keeps a container-provided url and the body identity", () => {
    const body = { created: 1, data: [{ b64_json: "AAA", url: "https://example.test/image.png" }] };
    expect(adapter.normalize(body)).toBe(body);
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

  it("accepts a single image object and unwraps its url", () => {
    const body = adapter.buildBody("gemini-auto", { prompt: "cat", image: { url: DATA_URL } });
    expect(body.images).toEqual([DATA_URL]);
  });

  it("accepts images entries as objects and unwraps their url", () => {
    const body = adapter.buildBody("gemini-auto", { prompt: "cat", images: [{ url: DATA_URL }] });
    expect(body.images).toEqual([DATA_URL]);
  });

  it("accepts a mixed string/object images array", () => {
    const second = "data:image/jpeg;base64,BBB";
    const body = adapter.buildBody("gemini-auto", {
      prompt: "cat",
      images: [DATA_URL, { url: second }],
    });
    expect(body.images).toEqual([DATA_URL, second]);
  });

  it("accepts images as a single string instead of dropping it", () => {
    const body = adapter.buildBody("gemini-auto", { prompt: "cat", images: DATA_URL });
    expect(body.images).toEqual([DATA_URL]);
  });

  it("keeps both image and images in the outgoing array", () => {
    const second = "data:image/jpeg;base64,BBB";
    const body = adapter.buildBody("gemini-auto", {
      prompt: "cat",
      images: [DATA_URL],
      image: second,
    });
    expect(body.images).toEqual([DATA_URL, second]);
  });

  it("rejects an images field that is neither a string nor an array", () => {
    expect(() => adapter.buildBody("gemini-auto", { prompt: "cat", images: { url: "x" } }))
      .toThrow("images must be a data URL string or an array of data URL strings");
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

  it("reports a container health-check failure with a 503 status", async () => {
    const server = await startHealthServer({ error: "busy" }, 500);
    try {
      const connection = { providerSpecificData: { baseUrl: `${server.origin}/openai/v1` } };
      await expect(
        adapter.validate({ prompt: "cat", images: [DATA_URL] }, connection)
      ).rejects.toMatchObject({
        message: "container health check failed; retry",
        status: 503,
      });
    } finally {
      await server.close();
    }
  });
});
