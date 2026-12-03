// GET /v1/models/info — an LLM model must declare its capabilities.
//
// The harness decides whether `read_image` is allowed from this endpoint; a
// gemini-web model that reports no capabilities is treated as text-only. The
// resolver is the same one /v1/models uses, so both endpoints agree.
import { describe, expect, it } from "vitest";
import { GET } from "../../src/app/api/v1/models/info/route.js";

const info = async (id, kind) => {
  const query = kind ? `?id=${encodeURIComponent(id)}&kind=${kind}` : `?id=${encodeURIComponent(id)}`;
  const res = await GET(new Request(`http://localhost/v1/models/info${query}`));
  return { status: res.status, body: await res.json() };
};

describe("GET /v1/models/info — LLM capabilities", () => {
  it("declares vision for gwa/gemini-auto", async () => {
    const { status, body } = await info("gwa/gemini-auto");

    expect(status).toBe(200);
    expect(body.kind).toBe("llm");
    expect(body.capabilities).toBeTruthy();
    expect(body.capabilities.vision).toBe(true);
    expect(body.capabilities.imageOutput).toBe(true);
    expect(body.capabilities.videoOutput).toBe(true);
    expect(body.capabilities.reasoning).toBe(true);
    expect(body.capabilities.tools).toBe(true);
    expect(body.capabilities.contextWindow).toBe(1048576);
    expect(body.capabilities.maxOutput).toBe(64000);
    expect(body.context_length).toBe(1048576);
    expect(body.max_completion_tokens).toBe(64000);
    expect(body.thinking_levels).toEqual(["low", "medium", "high"]);
  });

  it("keeps the existing response fields", async () => {
    const { body } = await info("gwa/gemini-auto");

    expect(body.id).toBe("gwa/gemini-auto");
    expect(body.name).toBeTruthy();
    expect(body.owned_by).toBe("gwa");
    expect(body.endpoint).toBe("/v1/chat/completions");
  });

  it("still returns 404 for an unknown id", async () => {
    const { status } = await info("gwa/no-such-model");
    expect(status).toBe(404);
  });
});
