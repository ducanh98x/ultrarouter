// Gemini Web API models are roles from the account's Gemini picker, not Google
// API ids, so the static capability table never matched them. A client's
// reasoning choice must reach the container as OpenAI `reasoning_effort`
// (low|medium|high), which the container maps to Gemini's thinking level.
import { describe, expect, it } from "vitest";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { applyThinking } from "open-sse/translator/concerns/thinkingUnified.js";

const MODELS = [
  "gemini-auto",
  "gemini-everyday-help",
  "gemini-deeper-analysis",
  "gemini-code-complex-work",
];

describe("gemini-web-api reasoning", () => {
  it.each(MODELS)("%s is a reasoning model with vision", (model) => {
    const caps = getCapabilitiesForModel("gemini-web-api", model);
    expect(caps.reasoning).toBe(true);
    expect(caps.vision).toBe(true);
    expect(caps.thinkingFormat).toBe("openai");
    expect(caps.thinkingCanDisable).toBe(false);
  });

  it.each(MODELS)("%s offers low/medium/high thinking levels", (model) => {
    expect(getThinkingLevels("gemini-web-api", model)).toEqual(["low", "medium", "high"]);
  });

  it.each(["low", "medium", "high"])("forwards reasoning_effort %s to the container", (level) => {
    const body = { model: "gemini-auto", messages: [{ role: "user", content: "hi" }], reasoning_effort: level };
    applyThinking("openai", "gemini-auto", body, "gemini-web-api");
    expect(body.reasoning_effort).toBe(level);
  });

  it("keeps xhigh/max meaningful for the container to clamp", () => {
    const body = { model: "gemini-deeper-analysis", messages: [], reasoning_effort: "max" };
    applyThinking("openai", "gemini-deeper-analysis", body, "gemini-web-api");
    // normalizeOpenAILevel maps unsupported max/ultra to xhigh; the container
    // clamps xhigh to high, so the intent is never dropped.
    expect(["high", "xhigh"]).toContain(body.reasoning_effort);
  });

  it("does not forward an invalid raw level", () => {
    const body = { model: "gemini-auto", messages: [], reasoning_effort: "none" };
    applyThinking("openai", "gemini-auto", body, "gemini-web-api");
    // Thinking cannot be disabled: none becomes the nearest level, which the
    // container clamps (minimal → low) instead of rejecting the request.
    expect(body.reasoning_effort).toBe("minimal");
  });
});
