// The default Gemini Web API image must be the published GHCR build of
// vendor/gemini-web-to-api (it carries the media fixes), and installs that still
// hold the old upstream tag or the short-lived local default must migrate on
// read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let mergeWithDefaults;
let constants;

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ultrarouter-default-image-"));
  vi.resetModules();
  ({ mergeWithDefaults } = await import("@/lib/db/repos/settingsRepo.js"));
  constants = await import("@/shared/constants/geminiWebApi.js");
});

afterAll(() => {
  try {
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch {
    // Windows may keep the sqlite handle; the temp dir is disposable
  }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("gemini-web-api default image", () => {
  it("defaults to the published GHCR build", () => {
    const settings = mergeWithDefaults({});
    expect(settings.geminiWebApi.image).toBe(constants.GEMINI_WEB_API_DEFAULT_IMAGE);
    expect(settings.geminiWebApi.image).toBe(
      "ghcr.io/ducanh98x/ultrarouter-gemini-web-to-api:latest"
    );
  });

  it("migrates the legacy upstream GHCR tag", () => {
    const settings = mergeWithDefaults({
      geminiWebApi: { image: constants.GEMINI_WEB_API_LEGACY_IMAGE },
    });
    expect(settings.geminiWebApi.image).toBe(constants.GEMINI_WEB_API_DEFAULT_IMAGE);
  });

  it("migrates the short-lived local default tag", () => {
    const settings = mergeWithDefaults({
      geminiWebApi: { image: constants.GEMINI_WEB_API_LOCAL_IMAGE },
    });
    expect(settings.geminiWebApi.image).toBe(constants.GEMINI_WEB_API_DEFAULT_IMAGE);
  });

  it("keeps a deliberately pinned image and fills missing nested keys", () => {
    const settings = mergeWithDefaults({
      geminiWebApi: { image: "ultrarouter/gemini-web-to-api:e2e-media3" },
    });
    expect(settings.geminiWebApi.image).toBe("ultrarouter/gemini-web-to-api:e2e-media3");
    expect(settings.geminiWebApi.defaultRefreshInterval).toBe(1440);
    expect(settings.geminiWebApi.portRange).toEqual([41000, 41999]);
  });

  it("keeps a deliberately pinned published-registry tag", () => {
    const settings = mergeWithDefaults({
      geminiWebApi: {
        image: "ghcr.io/ducanh98x/ultrarouter-gemini-web-to-api:sha-abc123",
      },
    });
    expect(settings.geminiWebApi.image).toBe(
      "ghcr.io/ducanh98x/ultrarouter-gemini-web-to-api:sha-abc123"
    );
  });
});
