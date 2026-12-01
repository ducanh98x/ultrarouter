import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { GeminiWebApiExecutor } from "open-sse/executors/gemini-web-api.js";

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

describe("gemini-web-api executor", () => {
  const executor = new GeminiWebApiExecutor();
  const savedProxy = process.env.HTTP_PROXY;

  afterEach(() => {
    if (savedProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = savedProxy;
  });

  it("builds the URL from the connection baseUrl", () => {
    const url = executor.buildUrl("gemini-auto", false, 0, {
      providerSpecificData: { baseUrl: "http://127.0.0.1:41001/openai/v1/" },
    });
    expect(url).toBe("http://127.0.0.1:41001/openai/v1/chat/completions");
  });

  it("never forwards the stored cookie as a bearer token", () => {
    const headers = executor.buildHeaders({ apiKey: "__Secure-1PSID=secret" }, true);
    expect(headers.Authorization).toBeUndefined();
    expect(headers.Accept).toBe("text/event-stream");
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("returns 503 when the connection has no container URL", async () => {
    const result = await executor.execute({
      model: "gemini-auto",
      body: { messages: [] },
      stream: false,
      credentials: { providerSpecificData: {} },
      log: {},
    });
    expect(result.response.status).toBe(503);
  });

  it("reaches the local container even when a global proxy is configured", async () => {
    let received = null;
    const { server, port } = await startServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        received = {
          url: req.url,
          authorization: req.headers.authorization,
          body: Buffer.concat(chunks).toString(),
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "ok", choices: [] }));
      });
    });

    // Point the env proxy at a closed port. A local call that used it would fail.
    process.env.HTTP_PROXY = "http://127.0.0.1:1";

    try {
      const result = await executor.execute({
        model: "gemini-auto",
        body: { model: "gemini-auto", messages: [{ role: "user", content: "hi" }], stream: false },
        stream: false,
        credentials: {
          providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/openai/v1` },
          apiKey: "__Secure-1PSID=secret",
        },
        log: {},
      });

      expect(result.response.status).toBe(200);
      expect(received.url).toBe("/openai/v1/chat/completions");
      expect(received.authorization).toBeUndefined();
      expect(received.body).toContain("gemini-auto");
    } finally {
      await closeServer(server);
    }
  });

  it("maps a dead container to 503 so account fallback can continue", async () => {
    const result = await executor.execute({
      model: "gemini-auto",
      body: { messages: [] },
      stream: false,
      credentials: { providerSpecificData: { baseUrl: "http://127.0.0.1:1/openai/v1" } },
      log: {},
    });
    expect(result.response.status).toBe(503);
  });
});
