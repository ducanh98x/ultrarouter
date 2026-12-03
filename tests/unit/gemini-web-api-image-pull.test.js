import { describe, expect, it, vi } from "vitest";
import {
  GEMINI_WEB_API_DEFAULT_IMAGE,
  GEMINI_WEB_API_LOCAL_IMAGE,
} from "@/shared/constants/geminiWebApi.js";

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body, init = {}) => ({ ok: init.status ? init.status < 400 : true, status: init.status || 200, body }),
  },
}));

const mocks = vi.hoisted(() => ({
  getDocker: vi.fn(),
  readConfig: vi.fn(),
  GeminiWebApiError: class GeminiWebApiError extends Error {},
}));

vi.mock("@/lib/geminiWebApi/instances", () => mocks);

const { POST } = await import("@/app/api/gemini-web-api/image/pull/route.js");

function request(body = {}) {
  return { json: async () => body };
}

describe("gemini-web-api image pull route", () => {
  it("rejects a local build tag with an actionable 400", async () => {
    const docker = { detect: vi.fn(), pull: vi.fn() };
    mocks.getDocker.mockReturnValue(docker);
    mocks.readConfig.mockResolvedValue({ image: GEMINI_WEB_API_DEFAULT_IMAGE });

    const response = await POST(request({ image: GEMINI_WEB_API_LOCAL_IMAGE }));

    expect(response.status).toBe(400);
    expect(response.body.error).toBe(
      `Image ${GEMINI_WEB_API_LOCAL_IMAGE} is a local build and cannot be pulled from a registry. Use Build from source.`
    );
    expect(docker.detect).not.toHaveBeenCalled();
    expect(docker.pull).not.toHaveBeenCalled();
  });

  it("pulls a registry image", async () => {
    const docker = {
      detect: vi.fn(async () => ({ cli: true, daemon: true })),
      pull: vi.fn(async () => ({ ok: true, stdout: "pulled", stderr: "" })),
    };
    mocks.getDocker.mockReturnValue(docker);
    mocks.readConfig.mockResolvedValue({ image: GEMINI_WEB_API_DEFAULT_IMAGE });

    const response = await POST(request({ image: GEMINI_WEB_API_DEFAULT_IMAGE }));

    expect(response.status).toBe(200);
    expect(docker.pull).toHaveBeenCalledWith(GEMINI_WEB_API_DEFAULT_IMAGE);
    expect(response.body).toMatchObject({
      ok: true,
      image: GEMINI_WEB_API_DEFAULT_IMAGE,
    });
  });

  it("falls back to the configured image when the body has none", async () => {
    const docker = {
      detect: vi.fn(async () => ({ cli: true, daemon: true })),
      pull: vi.fn(async () => ({ ok: false, stdout: "", stderr: "denied" })),
    };
    mocks.getDocker.mockReturnValue(docker);
    mocks.readConfig.mockResolvedValue({ image: GEMINI_WEB_API_DEFAULT_IMAGE });

    const response = await POST(request({}));

    expect(docker.pull).toHaveBeenCalledWith(GEMINI_WEB_API_DEFAULT_IMAGE);
    expect(response.status).toBe(502);
    expect(response.body.ok).toBe(false);
  });
});
