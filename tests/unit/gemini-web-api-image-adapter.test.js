// Gemini Web API image adapter — URL/body/header contract for the local container.
import { describe, expect, it } from "vitest";
import adapter from "open-sse/handlers/imageProviders/gemini-web-api.js";
import { getImageAdapter } from "open-sse/handlers/imageProviders/index.js";
import { PROVIDER_MEDIA } from "open-sse/providers/index.js";

const creds = { providerSpecificData: { baseUrl: "http://127.0.0.1:41002/openai/v1" } };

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
});
