// /v1/models must advertise the catalog the running Gemini Web API containers
// actually serve, not the registry seed. The authoritative list comes from each
// container's /openai/v1/models; Docker is mocked, the container is a local
// HTTP server so the fetch path is exercised end to end.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const stub = vi.hoisted(() => ({ instances: [] }));

vi.mock("@/lib/geminiWebApi/instances", () => ({
  listInstances: async () => ({ instances: stub.instances }),
}));

let server;
let baseUrl;
let containerModels = [];
let GET;
let createProviderConnection;

function startContainer() {
  server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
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
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ultrarouter-gwa-live-"));
  await startContainer();
  vi.resetModules();
  ({ GET } = await import("@/app/api/v1/models/route.js"));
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
  stub.instances = [];
  containerModels = [
    { id: "gemini-auto", display_name: "Auto" },
    { id: "gemini-everyday-help", display_name: "Everyday help" },
    { id: "gemini-deeper-analysis", display_name: "Deeper analysis" },
    { id: "gemini-code-complex-work", display_name: "Code & complex work" },
  ];
  await createProviderConnection({
    provider: "gemini-web-api",
    authType: "cookie",
    name: `gwa-${Date.now()}`,
    apiKey: "SID=x",
    testStatus: "active",
  });
});

async function modelIds() {
  const res = await GET(new Request("http://localhost/api/v1/models"));
  const data = await res.json();
  return data.data.filter((m) => String(m.id).startsWith("gwa/")).map((m) => m.id);
}

describe("GET /v1/models — Gemini Web API live catalog", () => {
  it("advertises the container's real model ids", async () => {
    stub.instances = [
      {
        id: "instance-1",
        name: "ducanh98mx",
        isActive: true,
        baseUrl,
        container: { state: "running" },
      },
    ];

    expect(await modelIds()).toEqual([
      "gwa/gemini-auto",
      "gwa/gemini-everyday-help",
      "gwa/gemini-deeper-analysis",
      "gwa/gemini-code-complex-work",
    ]);
  });

  it("keeps the registry seed when no container is running", async () => {
    stub.instances = [];
    expect(await modelIds()).toContain("gwa/gemini-everyday-help");
  });

  it("ignores stopped containers", async () => {
    stub.instances = [
      { id: "instance-1", isActive: true, baseUrl, container: { state: "exited" } },
    ];
    expect(await modelIds()).toContain("gwa/gemini-everyday-help");
  });

  it("stays on the seed when the container returns no models", async () => {
    containerModels = [];
    stub.instances = [
      { id: "instance-1", isActive: true, baseUrl, container: { state: "running" } },
    ];
    expect(await modelIds()).toContain("gwa/gemini-everyday-help");
  });
});
