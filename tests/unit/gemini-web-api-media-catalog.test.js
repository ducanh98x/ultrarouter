// Gemini Web API serves chat, images and video from the same container and the
// same model ids, so the provider must publish one catalog entry per media kind
// rather than a separate image/video model. Both layers are covered here:
//   1. registry -> PROVIDER_MEDIA / capabilities (declaration)
//   2. GET /v1/models/{kind} (catalog the client actually reads)
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_MEDIA } from "open-sse/providers/index.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";

const stub = vi.hoisted(() => ({ instances: [] }));

vi.mock("@/lib/geminiWebApi/instances", () => ({
  listInstances: async () => ({ instances: stub.instances }),
}));

describe("gemini-web-api media catalog — declaration", () => {
  it("declares image + video service kinds", () => {
    const media = PROVIDER_MEDIA["gemini-web-api"];
    expect(media.serviceKinds).toEqual(expect.arrayContaining(["llm", "image", "video"]));
    expect(media.imageConfig.baseUrl).toContain("/openai/v1/images/generations");
    expect(media.videoConfig.baseUrl).toContain("/openai/v1/videos");
  });

  it("exposes the media kinds the chat models also serve", () => {
    const media = PROVIDER_MEDIA["gemini-web-api"];
    expect(media.mediaModelKinds).toEqual(expect.arrayContaining(["image", "video"]));
  });

  it("marks chat models as media-capable", () => {
    const caps = getCapabilitiesForModel("gemini-web-api", "gemini-auto");
    expect(caps.imageOutput).toBe(true);
    expect(caps.videoOutput).toBe(true);
  });
});

let server;
let baseUrl;
let containerModels = [];
let kindGET;
let createProviderConnection;

function startContainer() {
  server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: containerModels }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      baseUrl = `http://127.0.0.1:${server.address().port}/openai/v1`;
      resolve();
    });
  });
}

const originalDataDir = process.env.DATA_DIR;

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ultrarouter-gwa-media-"));
  await startContainer();
  vi.resetModules();
  ({ GET: kindGET } = await import("@/app/api/v1/models/[...model]/route.js"));
  ({ createProviderConnection } = await import("@/models/index.js"));
});

afterAll(() => {
  try {
    server?.close();
  } catch {}
  try {
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch {
    // Windows may keep the sqlite handle; the temp dir is disposable anyway
  }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

beforeEach(async () => {
  containerModels = [
    { id: "gemini-auto", display_name: "Auto" },
    { id: "gemini-everyday-help", display_name: "Everyday help" },
    { id: "gemini-deeper-analysis", display_name: "Deeper analysis" },
    { id: "gemini-code-complex-work", display_name: "Code & complex work" },
  ];
  stub.instances = [
    { id: "instance-1", isActive: true, baseUrl, container: { state: "running" } },
  ];
  await createProviderConnection({
    provider: "gemini-web-api",
    authType: "cookie",
    name: `gwa-media-${Date.now()}-${Math.random()}`,
    apiKey: "SID=x",
    testStatus: "active",
  });
});

async function kindModelIds(kind) {
  const res = await kindGET(new Request(`http://localhost/api/v1/models/${kind}`), {
    params: Promise.resolve({ model: [kind] }),
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  return data.data.filter((m) => String(m.id).startsWith("gwa/")).map((m) => m.id);
}

describe("GET /v1/models/{kind} — gemini-web-api", () => {
  it("lists the chat model ids under /v1/models/image", async () => {
    expect(await kindModelIds("image")).toContain("gwa/gemini-auto");
  });

  it("lists the chat model ids under /v1/models/video", async () => {
    expect(await kindModelIds("video")).toContain("gwa/gemini-auto");
  });

  it("keeps the LLM catalog unchanged", async () => {
    const res = await kindGET(new Request("http://localhost/api/v1/models/gwa/gemini-auto"), {
      params: Promise.resolve({ model: ["gwa", "gemini-auto"] }),
    });
    expect(res.status).toBe(200);
    const model = await res.json();
    expect(model.id).toBe("gwa/gemini-auto");
  });
});
