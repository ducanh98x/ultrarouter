import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  GEMINI_WEB_API_LOCAL_IMAGE,
  GEMINI_WEB_API_SOURCE_URL,
} from "@/shared/constants/geminiWebApi.js";

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body, init = {}) => ({ ok: init.status ? init.status < 400 : true, status: init.status || 200, body }),
  },
}));

const mocks = vi.hoisted(() => ({
  getDocker: vi.fn(),
  GeminiWebApiError: class GeminiWebApiError extends Error {},
}));

vi.mock("@/lib/geminiWebApi/instances", () => mocks);

const {
  POST,
  geminiWebApiVendorDirCandidates,
  resolveVendorDir,
} = await import("@/app/api/gemini-web-api/image/build/route.js");

const originalCwd = process.cwd();
const originalVendorDir = process.env.ULTRAROUTER_VENDOR_DIR;
const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ultrarouter-vendor-"));
  tempDirs.push(dir);
  return dir;
}

function request(body = {}) {
  return { json: async () => body };
}

afterEach(() => {
  process.chdir(originalCwd);
  if (originalVendorDir === undefined) delete process.env.ULTRAROUTER_VENDOR_DIR;
  else process.env.ULTRAROUTER_VENDOR_DIR = originalVendorDir;
});

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Disposable temp dir
    }
  }
});

describe("gemini-web-api build vendor resolver", () => {
  it("prefers ULTRAROUTER_VENDOR_DIR", () => {
    const candidates = geminiWebApiVendorDirCandidates({
      env: { ULTRAROUTER_VENDOR_DIR: "/custom/vendor" },
      cwd: "/app",
    });
    expect(candidates[0]).toBe("/custom/vendor");
    expect(resolveVendorDir({
      env: { ULTRAROUTER_VENDOR_DIR: "/custom/vendor" },
      cwd: "/app",
      exists: (dir) => dir === "/custom/vendor",
    })).toBe("/custom/vendor");
  });

  it("falls back to <cwd>/vendor then <cwd>/app/vendor", () => {
    const cwd = path.join("/opt", "ultrarouter");
    const source = path.join(cwd, "vendor", "gemini-web-to-api");
    const published = path.join(cwd, "app", "vendor", "gemini-web-to-api");

    expect(geminiWebApiVendorDirCandidates({ env: {}, cwd })).toEqual([source, published]);
    expect(resolveVendorDir({
      env: {},
      cwd,
      exists: (dir) => dir === published,
    })).toBe(published);
  });

  it("uses an optional app root and returns null when nothing exists", () => {
    const appRoot = path.join("/srv", "ultrarouter");
    const appRootSource = path.join(appRoot, "vendor", "gemini-web-to-api");

    expect(resolveVendorDir({
      env: {},
      cwd: "/tmp/empty",
      appRoot,
      exists: (dir) => dir === appRootSource,
    })).toBe(appRootSource);

    expect(resolveVendorDir({
      env: {},
      cwd: "/tmp/empty",
      exists: () => false,
    })).toBeNull();
  });
});

describe("gemini-web-api build route", () => {
  it("returns 400 with checked paths and the source link when no vendor dir exists", async () => {
    delete process.env.ULTRAROUTER_VENDOR_DIR;
    const empty = tempDir();
    process.chdir(empty);

    const response = await POST(request({}));

    expect(response.status).toBe(400);
    expect(response.body.sourceUrl).toBe(GEMINI_WEB_API_SOURCE_URL);
    expect(response.body.checked.length).toBeGreaterThan(0);
    expect(response.body.error).toContain("Đã kiểm tra");
    expect(response.body.error).toContain(GEMINI_WEB_API_SOURCE_URL);
    expect(mocks.getDocker).not.toHaveBeenCalled();
  });

  it("builds the local tag from a git-checkout vendor dir and returns the source URL", async () => {
    delete process.env.ULTRAROUTER_VENDOR_DIR;
    const root = tempDir();
    const vendor = path.join(root, "vendor", "gemini-web-to-api");
    fs.mkdirSync(vendor, { recursive: true });
    fs.writeFileSync(path.join(vendor, "Dockerfile"), "FROM scratch\n");
    process.chdir(root);

    const docker = {
      detect: vi.fn(async () => ({ cli: true, daemon: true })),
      build: vi.fn(async () => ({ ok: true, stdout: "built", stderr: "" })),
    };
    mocks.getDocker.mockReturnValue(docker);

    const response = await POST(request({}));

    expect(response.status).toBe(200);
    expect(docker.build).toHaveBeenCalledWith(GEMINI_WEB_API_LOCAL_IMAGE, vendor);
    expect(response.body).toMatchObject({
      ok: true,
      tag: GEMINI_WEB_API_LOCAL_IMAGE,
      contextDir: vendor,
      sourceUrl: GEMINI_WEB_API_SOURCE_URL,
    });
  });
});
