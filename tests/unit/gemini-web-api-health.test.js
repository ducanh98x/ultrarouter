import http from "node:http";
import { describe, expect, it } from "vitest";
import {
  fetchModels,
  mapStatus,
  probeChat,
  testInstance,
} from "@/lib/geminiWebApi/health";

function startServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

describe("gemini-web-api health", () => {
  it("maps upstream status codes to readable codes", () => {
    expect(mapStatus(200)).toBe("ok");
    expect(mapStatus(401)).toBe("cookie_invalid");
    expect(mapStatus(403)).toBe("cookie_invalid");
    expect(mapStatus(429)).toBe("rate_limited");
    expect(mapStatus(404)).toBe("model_unavailable");
    expect(mapStatus(400)).toBe("request_rejected");
    expect(mapStatus(503)).toBe("upstream_error");
  });

  it("reads the OpenAI-shaped model list", async () => {
    const { server, port } = await startServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "gemini-auto", display_name: "Auto" }] }));
    });
    try {
      const result = await fetchModels(`http://127.0.0.1:${port}/openai/v1`);
      expect(result.ok).toBe(true);
      expect(result.models).toEqual([{ id: "gemini-auto", name: "Auto" }]);
    } finally {
      await closeServer(server);
    }
  });

  it("reports a healthy container and a working cookie", async () => {
    const { server, port } = await startServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "gemini-auto" }] }));
    });
    try {
      const result = await testInstance({
        providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/openai/v1` },
      });
      expect(result.ok).toBe(true);
      expect(result.models).toHaveLength(1);
    } finally {
      await closeServer(server);
    }
  });

  it("reports an invalid cookie as 401", async () => {
    const { server, port } = await startServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "expired cookie" } }));
    });
    try {
      const result = await testInstance({
        providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/openai/v1` },
      });
      expect(result.ok).toBe(false);
      expect(result.stage).toBe("cookie");
      expect(result.code).toBe("cookie_invalid");
    } finally {
      await closeServer(server);
    }
  });

  it("reports an unreachable container", async () => {
    const result = await testInstance({
      providerSpecificData: { baseUrl: "http://127.0.0.1:1/openai/v1" },
    });
    expect(result.ok).toBe(false);
    expect(result.stage).toBe("container");
  });

  it("runs the optional chat probe", async () => {
    const { server, port } = await startServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "x", choices: [{ message: { content: "pong" } }] }));
    });
    try {
      const result = await probeChat(`http://127.0.0.1:${port}/openai/v1`, "gemini-auto");
      expect(result.ok).toBe(true);
    } finally {
      await closeServer(server);
    }
  });
});
