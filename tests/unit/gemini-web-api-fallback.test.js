// A Gemini Web API pool advertises the union of its accounts' model lists, but
// a role id only exists on accounts whose Google plan still exposes it. When an
// account refuses the id, the pool must lock that model on the account (which
// logs it in the dashboard) and rotate; an exhausted pool retries as gemini-auto.
import { describe, expect, it } from "vitest";
import { checkFallbackError, shouldRetryAsGeminiAuto } from "../../open-sse/services/accountFallback.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS } from "../../open-sse/config/errorConfig.js";

const unsupported = JSON.stringify({
  error: {
    message:
      'unsupported Gemini model "gemini-everyday-help"; available models: gemini-auto. With gemini-auto, Gemini Web chooses the model itself (Pro only when the account is allowed it); request gemini-auto, and on the OpenAI API set reasoning_effort (low, medium or high) to choose how deeply it thinks',
    type: "invalid_request_error",
  },
});

describe("gemini-web-api unsupported model", () => {
  it("locks the model on this account and rotates instead of returning the 400", () => {
    const result = checkFallbackError(400, unsupported, 0, "gemini-web-api");
    expect(result.shouldFallback).toBe(true);
    expect(result.cooldownMs).toBe(MAX_RATE_LIMIT_COOLDOWN_MS);
  });

  it("stays request-scoped for providers without that plan problem", () => {
    expect(checkFallbackError(400, unsupported, 0, "openai")).toEqual({
      shouldFallback: false,
      cooldownMs: 0,
      requestScoped: true,
    });
  });
});

describe("shouldRetryAsGeminiAuto", () => {
  it("retries a role id as gemini-auto once the pool is exhausted", () => {
    expect(
      shouldRetryAsGeminiAuto("gemini-web-api", "gemini-everyday-help", { sawUnsupportedModel: true })
    ).toBe(true);
    expect(
      shouldRetryAsGeminiAuto("gemini-web-api", "gemini-deeper-analysis", { lastError: unsupported })
    ).toBe(true);
    expect(shouldRetryAsGeminiAuto("gwa", "gemini-code-complex-work", { sawUnsupportedModel: true })).toBe(true);
  });

  it("does not loop when already asking for gemini-auto", () => {
    expect(
      shouldRetryAsGeminiAuto("gemini-web-api", "gemini-auto", { sawUnsupportedModel: true })
    ).toBe(false);
  });

  it("leaves other providers and unrelated errors alone", () => {
    expect(shouldRetryAsGeminiAuto("openai", "gpt-5.6-sol", { sawUnsupportedModel: true })).toBe(false);
    expect(shouldRetryAsGeminiAuto("gemini-web-api", "gemini-auto", { lastError: "rate limit" })).toBe(false);
  });
});
