#!/usr/bin/env node
/**
 * End-to-end smoke test for the gemini-web-to-api container.
 *
 * It talks to Docker directly (no dashboard login), so it validates the image,
 * the pasted cookie, the optional proxy and the OpenAI endpoint:
 *
 *   node scripts/test-gemini-web-api-smoke.mjs --cookie-file .secrets/gemini.txt
 *   node scripts/test-gemini-web-api-smoke.mjs --cookie-file /tmp/gemini.txt --proxy http://127.0.0.1:8899
 *
 * Requires Docker and a real Gemini Web cookie header.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}
function has(name) {
  return argv.includes(name);
}

const image = arg("--image", "ghcr.io/ducanh98x/ultrarouter-gemini-web-to-api:latest");
const proxy = arg("--proxy", "");
const authUser = arg("--auth-user", "");
const model = arg("--model", "gemini-auto");
const cookieFile = arg("--cookie-file", "");
const skipPull = has("--skip-pull");
const keep = has("--keep");

function readCookieFile(file) {
  const text = fs.readFileSync(file, "utf8").trim();
  if (!text.startsWith("{")) return text;
  try {
    const data = JSON.parse(text);
    return String(
      data.cookie || data.cookies || data.GEMINI_COOKIES || data.geminiCookies || ""
    ).trim();
  } catch {
    return text;
  }
}

const cookie = (process.env.GEMINI_TEST_COOKIE || (cookieFile ? readCookieFile(cookieFile) : ""))
  .replace(/\r?\n/g, " ")
  .trim();

if (!cookie) {
  console.error("Missing cookie. Pass --cookie-file <path> or set GEMINI_TEST_COOKIE.");
  process.exit(2);
}
for (const required of ["__Secure-1PSID=", "__Secure-1PSIDTS="]) {
  if (!cookie.includes(required)) {
    console.error(`Cookie is missing ${required}`);
    process.exit(2);
  }
}

const results = [];
function record(step, ok, detail = "") {
  results.push({ step, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${step}${detail ? ` — ${detail}` : ""}`);
}

function run(command, args, { timeoutMs = 10 * 60_000 } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ ok: false, code: -1, out, err: error.message });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { out += chunk.toString(); });
    child.stderr.on("data", (chunk) => { err += chunk.toString(); });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, out, err: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, out, err });
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

async function waitForModels(baseUrl, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/models`);
      const data = await response.json().catch(() => null);
      last = { ok: response.ok, status: response.status, data };
      if (response.ok && Array.isArray(data?.data) && data.data.length > 0) return last;
    } catch {
      // session still initializing
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return last;
}

const name = `ur-gwa-smoke-${Date.now().toString(36)}`;
const envFile = path.join(os.tmpdir(), `${name}.env`);
let port = null;
let containerStarted = false;

try {
  const docker = await run("docker", ["--version"], { timeoutMs: 15_000 });
  record("docker CLI", docker.ok, docker.ok ? docker.out.trim() : docker.err.trim());
  if (!docker.ok) throw new Error("Docker is not available");

  const daemon = await run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 20_000 });
  record("docker daemon", daemon.ok, daemon.ok ? daemon.out.trim() : daemon.err.trim());
  if (!daemon.ok) throw new Error("Docker daemon is not running");

  const inspect = await run("docker", ["image", "inspect", image], { timeoutMs: 20_000 });
  if (!inspect.ok) {
    if (skipPull) throw new Error(`Image ${image} is missing and --skip-pull was passed`);
    const pull = await run("docker", ["pull", image]);
    record("docker pull", pull.ok, pull.ok ? image : pull.err.trim().slice(-300));
    if (!pull.ok) throw new Error("Image pull failed");
  } else {
    record("image present", true, image);
  }

  port = await freePort();
  const envLines = [
    `GEMINI_COOKIES=${cookie}`,
    `GEMINI_AUTH_USER=${authUser}`,
    "GEMINI_REFRESH_INTERVAL=1440",
    "GEMINI_MAX_RETRIES=3",
    "RATE_LIMIT_ENABLED=false",
  ];
  if (proxy) {
    envLines.push(`HTTPS_PROXY=${proxy}`, `HTTP_PROXY=${proxy}`, "NO_PROXY=localhost,127.0.0.1,::1");
  }
  fs.writeFileSync(envFile, `${envLines.join("\n")}\n`, { mode: 0o600 });

  const runResult = await run("docker", [
    "run", "-d", "--rm",
    "--name", name,
    "--label", "com.ultrarouter.provider=gemini-web-api",
    "--label", "com.ultrarouter.smoke=true",
    "-p", `127.0.0.1:${port}:4981`,
    "--env-file", envFile,
    image,
  ]);
  record("docker run", runResult.ok, runResult.ok ? `127.0.0.1:${port}` : runResult.err.trim().slice(-400));
  if (!runResult.ok) throw new Error("Container failed to start");
  containerStarted = true;

  const baseUrl = `http://127.0.0.1:${port}/openai/v1`;
  const healthy = await waitForHealth(`http://127.0.0.1:${port}`);
  record("container /health", healthy);
  if (!healthy) throw new Error("Container did not become healthy in 60s");

  const modelsResult = await waitForModels(baseUrl);
  const models = Array.isArray(modelsResult?.data?.data) ? modelsResult.data.data : [];
  record("GET /models", Boolean(modelsResult?.ok) && models.length > 0, `${models.length} model(s)`);
  if (!modelsResult?.ok) throw new Error(`Models endpoint returned ${modelsResult?.status}`);
  if (models.length === 0) {
    throw new Error("Models endpoint returned no models (session not ready or cookie invalid)");
  }

  const chatResponse = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "Reply with the single word: pong" }],
      max_tokens: 16,
      stream: false,
    }),
  });
  const chatData = await chatResponse.json().catch(() => null);
  const content = chatData?.choices?.[0]?.message?.content || "";
  record("POST /chat/completions", chatResponse.ok && content.length > 0, content.slice(0, 60));
  if (!chatResponse.ok) throw new Error(`Chat returned ${chatResponse.status}`);

  const streamResponse = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "Say pong." }],
      max_tokens: 16,
      stream: true,
    }),
  });
  const streamText = await streamResponse.text();
  record("POST /chat/completions (stream)", streamResponse.ok && streamText.includes("data:"), `${streamText.length} bytes`);
} catch (error) {
  console.error(`\nSmoke test stopped: ${error.message}`);
} finally {
  if (containerStarted && !keep) {
    await run("docker", ["rm", "-f", name], { timeoutMs: 60_000 });
  } else if (containerStarted && keep) {
    console.log(`\nKept container ${name} on port ${port}. Remove it with: docker rm -f ${name}`);
  }
  try { fs.unlinkSync(envFile); } catch { /* ignore */ }
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);

