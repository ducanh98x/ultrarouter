import http from "node:http";
import { describe, expect, it } from "vitest";
import {
  checkGeminiSession,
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

function fakeSessionFetch({ status = 200, location = "", body = "" } = {}) {
  return async () => ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => (name.toLowerCase() === "location" ? location : "") },
    text: async () => body,
  });
}

describe("gemini-web-api cookie session check", () => {
  it("accepts a page that carries the session token", async () => {
    const result = await checkGeminiSession({
      cookie: "SID=x",
      fetchImpl: fakeSessionFetch({ body: '{"SNlM0e":"token"}' }),
    });
    expect(result.signedOut).toBe(false);
    expect(result.reason).toBe("ok");
  });

  it("detects the redirect to the Google sign-in page", async () => {
    const result = await checkGeminiSession({
      cookie: "SID=x",
      fetchImpl: fakeSessionFetch({
        status: 302,
        location: "https://accounts.google.com/v3/signin/identifier?continue=...",
      }),
    });
    expect(result.signedOut).toBe(true);
    expect(result.reason).toBe("signin_redirect");
  });

  it("treats the Gemini landing page without a session token as signed out", async () => {
    const result = await checkGeminiSession({
      cookie: "SID=x",
      fetchImpl: fakeSessionFetch({ body: "<html>Sign in</html>" }),
    });
    expect(result.signedOut).toBe(true);
    expect(result.reason).toBe("no_session_token");
  });

  it("does nothing when there is no cookie", async () => {
    const result = await checkGeminiSession({ cookie: "" });
    expect(result.signedOut).toBe(false);
    expect(result.reason).toBe("no_cookie");
  });

  it("reports COOKIE_SIGNED_OUT instead of NO_MODELS when Google rejects the session", async () => {
    const { server, port } = await startServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: null }));
    });
    try {
      const result = await testInstance(
        {
          apiKey: "SID=x",
          providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/openai/v1` },
        },
        {
          sessionFetch: fakeSessionFetch({ status: 302, location: "https://accounts.google.com/x" }),
        }
      );
      expect(result.ok).toBe(false);
      expect(result.code).toBe("COOKIE_SIGNED_OUT");
      expect(result.message).toContain("sign-in page");
    } finally {
      await closeServer(server);
    }
  });

  it("keeps NO_MODELS when the session itself is fine", async () => {
    const { server, port } = await startServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
    });
    try {
      const result = await testInstance(
        {
          apiKey: "SID=x",
          providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/openai/v1` },
        },
        { sessionFetch: fakeSessionFetch({ body: '{"SNlM0e":"token"}' }) }
      );
      expect(result.ok).toBe(false);
      expect(result.code).toBe("NO_MODELS");
    } finally {
      await closeServer(server);
    }
  });
});
