// Gemini Web API video adapter — encoded job ids and the container request plan.
//
// The public job id is opaque (`gwa_<base64url>`) so a poll/content request
// carries the owning connection without a custom header, and so a raw container
// id cannot reach the loopback container.
import { describe, expect, it } from "vitest";
import http from "node:http";
import adapter, { encodeJobId, decodeJobId } from "open-sse/handlers/videoProviders/gemini-web-api.js";
import { getVideoAdapter } from "open-sse/handlers/videoProviders/index.js";
import { PROVIDER_MEDIA } from "open-sse/providers/index.js";

const CONN = "9c4ab149-4d4a-4de1-aef5-dea46ac495bf";
// The container's real job id shape: `video_` + 32 lowercase hex characters.
const UPSTREAM_ID = "video_0123456789abcdef0123456789abcdef";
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

const createRequest = (overrides = {}) =>
  adapter.buildRequest({
    action: "generations",
    requestId: null,
    rawBody: JSON.stringify({ prompt: "cat", model: "gemini-auto" }),
    contentType: "application/json",
    credentials: creds,
    ...overrides,
  });

describe("gemini-web-api video job ids", () => {
  it("round-trips the container's real video_<32hex> job id", () => {
    const id = adapter.encodeJobId(CONN, UPSTREAM_ID);
    expect(id).toMatch(/^gwa_[A-Za-z0-9_-]+$/);
    expect(adapter.decodeJobId(id)).toEqual({ connectionId: CONN, upstreamId: UPSTREAM_ID });
  });

  it("rejects a raw container id", () => {
    expect(adapter.decodeJobId("video_abc")).toBeNull();
    expect(adapter.decodeJobId(UPSTREAM_ID)).toBeNull();
  });

  it("rejects a tampered public id", () => {
    const id = encodeJobId(CONN, UPSTREAM_ID);
    const tampered = id.slice(0, -1) + (id.endsWith("A") ? "B" : "A");
    expect(decodeJobId(tampered)).toBeNull();
  });

  it("rejects a connection id that is not a UUID", () => {
    expect(decodeJobId(encodeJobId("conn-1", UPSTREAM_ID))).toBeNull();
  });

  it("rejects path traversal, uppercase, empty and overlong upstream ids", () => {
    for (const upstreamId of [
      "../etc/passwd",
      "video/abc",
      "Video_ABC",
      "",
      "a".repeat(65),
    ]) {
      expect(decodeJobId(encodeJobId(CONN, upstreamId))).toBeNull();
    }
  });

  it("rejects non-string input", () => {
    expect(decodeJobId(null)).toBeNull();
    expect(decodeJobId(42)).toBeNull();
  });
});

describe("gemini-web-api video request plan", () => {
  it("posts to the connection's container without auth", async () => {
    const plan = await createRequest();

    expect(plan.method).toBe("POST");
    expect(plan.url).toBe("http://127.0.0.1:41002/openai/v1/videos");
    expect(plan.headers.Authorization).toBeUndefined();
    expect(plan.headers.Accept).toBe("application/json");
    expect(plan.headers["Content-Type"]).toBe("application/json");
    expect(plan.body).toBe(JSON.stringify({ prompt: "cat", model: "gemini-auto" }));
  });

  it("polls the connection's container by upstream id", async () => {
    const plan = await createRequest({ action: null, requestId: UPSTREAM_ID, rawBody: null, contentType: null });

    expect(plan.method).toBe("GET");
    expect(plan.url).toBe(`http://127.0.0.1:41002/openai/v1/videos/${UPSTREAM_ID}`);
    expect(plan.headers.Authorization).toBeUndefined();
  });

  it("tolerates a trailing slash on the connection base URL", async () => {
    const plan = await createRequest({
      credentials: { providerSpecificData: { baseUrl: "http://127.0.0.1:41002/openai/v1/" } },
    });
    expect(plan.url).toBe("http://127.0.0.1:41002/openai/v1/videos");
  });

  it("falls back to the registry video URL without a connection base URL", async () => {
    const plan = await createRequest({ credentials: {} });
    expect(plan.url).toBe(PROVIDER_MEDIA["gemini-web-api"].videoConfig.baseUrl);
  });

  it("forwards a JSON content type but never the stored cookie", async () => {
    const plan = await createRequest({ credentials: { ...creds, apiKey: "SID=secret" } });
    expect(JSON.stringify(plan.headers)).not.toContain("SID=");
    expect(plan.headers.Authorization).toBeUndefined();
  });
});

describe("gemini-web-api video response mapping", () => {
  it("rewrites the upstream id into an encoded content URL", () => {
    const out = adapter.transformResponse(
      { id: UPSTREAM_ID, status: "in_progress" },
      { connectionId: CONN }
    );
    const publicId = encodeJobId(CONN, UPSTREAM_ID);

    expect(out.id).toBe(UPSTREAM_ID);
    expect(out.content_url).toBe(`/v1/videos/${publicId}/content`);
    expect(out.video.url).toBe(`/v1/videos/${publicId}/content`);
  });

  it("keeps existing video fields", () => {
    const out = adapter.transformResponse(
      { id: UPSTREAM_ID, status: "completed", video: { width: 1280 } },
      { connectionId: CONN }
    );
    expect(out.video.width).toBe(1280);
    expect(out.video.url).toContain("/content");
  });

  it("passes a body without an id through untouched", () => {
    const body = { status: "failed" };
    expect(adapter.transformResponse(body, { connectionId: CONN })).toBe(body);
  });
});

describe("gemini-web-api video adapter registration", () => {
  it("is registered as a local adapter", () => {
    expect(getVideoAdapter("gemini-web-api")).toBe(adapter);
    expect(adapter.local).toBe(true);
  });
});

describe("gemini-web-api video aspect/size normalization", () => {
  const build = (body) => {
    const plan = adapter.buildRequest({
      requestId: null,
      rawBody: JSON.stringify(body),
      contentType: "application/json",
      credentials: creds,
    });
    return JSON.parse(plan.body);
  };

  it("maps a 4:5 request to portrait 9:16 + 720x1280", () => {
    expect(build({ prompt: "cat", aspect_ratio: "4:5" })).toEqual({
      prompt: "cat",
      aspect_ratio: "9:16",
      size: "720x1280",
    });
  });

  it("maps 1:1 to landscape 16:9 + 1280x720", () => {
    expect(build({ prompt: "cat", aspect_ratio: "1:1" })).toEqual({
      prompt: "cat",
      aspect_ratio: "16:9",
      size: "1280x720",
    });
  });

  it("keeps an explicitly supported 16:9 + 1280x720 request", () => {
    expect(build({ prompt: "cat", aspect_ratio: "16:9", size: "1280x720" })).toEqual({
      prompt: "cat",
      aspect_ratio: "16:9",
      size: "1280x720",
    });
  });

  it("lets the explicit ratio win over a conflicting size (4:5 + 1280x720)", () => {
    expect(build({ prompt: "cat", aspect_ratio: "4:5", size: "1280x720" })).toEqual({
      prompt: "cat",
      aspect_ratio: "9:16",
      size: "720x1280",
    });
  });

  it("derives orientation from size when only size is present", () => {
    expect(build({ prompt: "cat", size: "1080x1920" })).toEqual({
      prompt: "cat",
      aspect_ratio: "9:16",
      size: "720x1280",
    });
  });

  it("defaults size-only landscape to 16:9 + 1280x720", () => {
    expect(build({ prompt: "cat", size: "1920x1080" })).toEqual({
      prompt: "cat",
      aspect_ratio: "16:9",
      size: "1280x720",
    });
  });

  it("leaves a body with neither field byte-identical", () => {
    const rawBody = JSON.stringify({ prompt: "cat", model: "gemini-auto", seconds: 8 });
    const plan = adapter.buildRequest({
      requestId: null,
      rawBody,
      contentType: "application/json",
      credentials: creds,
    });
    expect(plan.body).toBe(rawBody);
  });

  it("rejects a non-W:H aspect_ratio before forwarding", async () => {
    await expect(
      adapter.validate({ rawBody: JSON.stringify({ prompt: "cat", aspect_ratio: "wide" }), credentials: creds })
    ).rejects.toThrow("aspect_ratio must be a width:height ratio");
  });

  it("does not probe the container for a ratio-only request", async () => {
    await expect(
      adapter.validate({ rawBody: JSON.stringify({ prompt: "cat", aspect_ratio: "4:5" }), credentials: creds })
    ).resolves.toBeUndefined();
  });
});

describe("gemini-web-api video reference images", () => {
  const validate = (rawBody, credentials = creds) => adapter.validate({ rawBody, credentials });

  it("keeps a valid images array in the forwarded body", async () => {
    const server = await startHealthServer({ status: "ok", capabilities: { inputImages: true } });
    try {
      const connection = { providerSpecificData: { baseUrl: `${server.origin}/openai/v1` } };
      const rawBody = JSON.stringify({ prompt: "cat", images: [DATA_URL] });
      await expect(validate(rawBody, connection)).resolves.toBeUndefined();
      expect(adapter.buildRequest({ rawBody, credentials: connection }).body).toBe(rawBody);
    } finally {
      await server.close();
    }
  });

  it("accepts a single image string and promotes it to images", async () => {
    const server = await startHealthServer({ status: "ok", capabilities: { inputImages: true } });
    try {
      const connection = { providerSpecificData: { baseUrl: `${server.origin}/openai/v1` } };
      const rawBody = JSON.stringify({ prompt: "cat", model: "gemini-auto", image: DATA_URL });
      await expect(validate(rawBody, connection)).resolves.toBeUndefined();

      const plan = adapter.buildRequest({ rawBody, credentials: connection });
      expect(JSON.parse(plan.body)).toEqual({
        prompt: "cat",
        model: "gemini-auto",
        images: [DATA_URL],
      });
    } finally {
      await server.close();
    }
  });

  it("promotes a string images field to an array", async () => {
    const server = await startHealthServer({ status: "ok", capabilities: { inputImages: true } });
    try {
      const connection = { providerSpecificData: { baseUrl: `${server.origin}/openai/v1` } };
      const rawBody = JSON.stringify({ prompt: "cat", images: DATA_URL });
      await expect(validate(rawBody, connection)).resolves.toBeUndefined();

      const plan = adapter.buildRequest({ rawBody, credentials: connection });
      expect(JSON.parse(plan.body)).toEqual({ prompt: "cat", images: [DATA_URL] });
    } finally {
      await server.close();
    }
  });

  it("merges image into an existing images array", async () => {
    const server = await startHealthServer({ status: "ok", capabilities: { inputImages: true } });
    try {
      const connection = { providerSpecificData: { baseUrl: `${server.origin}/openai/v1` } };
      const second = "data:image/jpeg;base64,BBB";
      const rawBody = JSON.stringify({ prompt: "cat", images: [DATA_URL], image: second });
      await expect(validate(rawBody, connection)).resolves.toBeUndefined();

      const plan = adapter.buildRequest({ rawBody, credentials: connection });
      expect(JSON.parse(plan.body).images).toEqual([DATA_URL, second]);
      expect(JSON.parse(plan.body).image).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("accepts an image object and unwraps its url", async () => {
    const server = await startHealthServer({ status: "ok", capabilities: { inputImages: true } });
    try {
      const connection = { providerSpecificData: { baseUrl: `${server.origin}/openai/v1` } };
      const rawBody = JSON.stringify({ prompt: "cat", image: { url: DATA_URL } });
      await expect(validate(rawBody, connection)).resolves.toBeUndefined();

      const plan = adapter.buildRequest({ rawBody, credentials: connection });
      expect(JSON.parse(plan.body)).toEqual({ prompt: "cat", images: [DATA_URL] });
    } finally {
      await server.close();
    }
  });

  it("accepts images entries as objects and unwraps their url", async () => {
    const server = await startHealthServer({ status: "ok", capabilities: { inputImages: true } });
    try {
      const connection = { providerSpecificData: { baseUrl: `${server.origin}/openai/v1` } };
      const rawBody = JSON.stringify({ prompt: "cat", images: [{ url: DATA_URL }] });
      await expect(validate(rawBody, connection)).resolves.toBeUndefined();

      const plan = adapter.buildRequest({ rawBody, credentials: connection });
      expect(JSON.parse(plan.body)).toEqual({ prompt: "cat", images: [DATA_URL] });
    } finally {
      await server.close();
    }
  });

  it("accepts a mixed string/object images array", async () => {
    const server = await startHealthServer({ status: "ok", capabilities: { inputImages: true } });
    try {
      const connection = { providerSpecificData: { baseUrl: `${server.origin}/openai/v1` } };
      const second = "data:image/jpeg;base64,BBB";
      const rawBody = JSON.stringify({ prompt: "cat", images: [DATA_URL, { url: second }] });
      await expect(validate(rawBody, connection)).resolves.toBeUndefined();

      const plan = adapter.buildRequest({ rawBody, credentials: connection });
      expect(JSON.parse(plan.body).images).toEqual([DATA_URL, second]);
    } finally {
      await server.close();
    }
  });

  it("rejects an image object without a url string", async () => {
    await expect(
      validate(JSON.stringify({ prompt: "cat", image: { href: DATA_URL } }))
    ).rejects.toThrow("image must be a data URL string");
  });

  it("rejects a non-data URL", async () => {
    await expect(
      validate(JSON.stringify({ prompt: "cat", images: ["https://x/y.png"] }))
    ).rejects.toThrow("images must be data URLs (base64)");
  });


  it("rejects reference images on an old container without the capability", async () => {
    const server = await startHealthServer({ status: "ok", service: "gemini-web-to-api" });
    try {
      const connection = { providerSpecificData: { baseUrl: `${server.origin}/openai/v1` } };
      await expect(
        validate(JSON.stringify({ prompt: "cat", images: [DATA_URL] }), connection)
      ).rejects.toThrow("container does not support reference images; rebuild the image from source");
    } finally {
      await server.close();
    }
  });

  it("does not require the capability when there is no reference image", async () => {
    await expect(validate(JSON.stringify({ prompt: "cat" }))).resolves.toBeUndefined();
  });

  it("leaves an unparseable body to the container", async () => {
    await expect(validate("not json")).resolves.toBeUndefined();
  });
});
