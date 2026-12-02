import { fetch as undiciFetch } from "undici";
import https from "node:https";

const DEFAULT_TIMEOUT_MS = 15_000;
const CHAT_TIMEOUT_MS = 120_000;
const GEMINI_APP_URL = "https://gemini.google.com";
const SESSION_CHECK_TIMEOUT_MS = 12_000;

/**
 * Fetch a local container endpoint directly. This intentionally uses undici's
 * fetch instead of the globally patched one so the outbound proxy configured
 * for ultrarouter never intercepts 127.0.0.1 calls.
 */
export async function localFetch(url, { method = "GET", headers, body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  try {
    return await undiciFetch(url, { method, headers, body, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function originOf(baseUrl) {
  return new URL(baseUrl).origin;
}

export async function checkHealth(baseUrl) {
  const response = await localFetch(`${originOf(baseUrl)}/health`, { timeoutMs: 5_000 });
  return { ok: response.ok, status: response.status };
}

// Reference-image support is a property of the running container image. Only a
// definitive /health answer is cached (5 minutes per origin); a probe error is
// never cached, so a restarting/busy container recovers on the next request.
const INPUT_IMAGES_TTL_MS = 5 * 60_000;
const inputImagesCache = new Map();
const inputImagesInflight = new Map();
const HEALTH_CHECK_FAILED_MESSAGE = "container health check failed; retry";

/**
 * Drop the cached capabilities. Pass the connection's base URL (or any URL on
 * the container's origin) after a recreate/restart/delete, because the same
 * host port can come back with a different image; omit it to clear every
 * origin (tests, or a process-wide reset).
 */
export function clearInputImagesCache(baseUrl) {
  if (!baseUrl) {
    inputImagesCache.clear();
    inputImagesInflight.clear();
    return;
  }
  let origin;
  try {
    origin = originOf(baseUrl);
  } catch {
    return;
  }
  inputImagesCache.delete(origin);
  inputImagesInflight.delete(origin);
}

function healthCheckError(cause) {
  const error = new Error(HEALTH_CHECK_FAILED_MESSAGE);
  error.status = 503;
  if (cause) error.cause = cause;
  return error;
}

/**
 * True when the container's /health advertises `capabilities.inputImages`.
 * Older GHCR images omit `capabilities` entirely, which reads as unsupported.
 * Uses undici's local fetch by default so a loopback container never goes
 * through the outbound proxy; `fetchImpl` is injectable for tests.
 *
 * A definitive HTTP 200 JSON answer is cached for `ttlMs`; network errors,
 * timeouts, non-200 responses and unparseable JSON throw a 503-shaped error and
 * are not cached. Concurrent callers for the same origin share one probe.
 */
export async function checkInputImagesSupport(baseUrl, { fetchImpl, ttlMs = INPUT_IMAGES_TTL_MS } = {}) {
  let origin;
  try {
    origin = originOf(baseUrl);
  } catch (error) {
    throw healthCheckError(error);
  }

  const cached = inputImagesCache.get(origin);
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.supported;
    inputImagesCache.delete(origin);
  }

  const pending = inputImagesInflight.get(origin);
  if (pending) return pending;

  const probe = (async () => {
    const doFetch = typeof fetchImpl === "function" ? fetchImpl : localFetch;

    let response;
    try {
      response = await doFetch(`${origin}/health`, { timeoutMs: 5_000 });
    } catch (error) {
      throw healthCheckError(error);
    }
    if (!response?.ok) throw healthCheckError(new Error(`HTTP ${response?.status ?? "error"}`));

    const data = await readJson(response);
    if (!data || typeof data !== "object") throw healthCheckError(new Error("invalid /health payload"));

    const supported = data.capabilities?.inputImages === true;
    inputImagesCache.set(origin, { supported, expiresAt: Date.now() + ttlMs });
    return supported;
  })();

  inputImagesInflight.set(origin, probe);
  try {
    return await probe;
  } finally {
    inputImagesInflight.delete(origin);
  }
}

export async function fetchModels(baseUrl, { timeoutMs } = {}) {
  const normalized = String(baseUrl).replace(/\/+$/, "");
  const response = await localFetch(`${normalized}/models`, timeoutMs ? { timeoutMs } : {});
  const data = await readJson(response);
  const models = Array.isArray(data?.data)
    ? data.data
        .map((model) => ({
          id: model?.id,
          name: model?.display_name || model?.displayName || model?.id,
        }))
        .filter((model) => Boolean(model.id))
    : [];
  return {
    ok: response.ok,
    status: response.status,
    models,
    error: response.ok ? null : (data?.error?.message || data?.error || `HTTP ${response.status}`),
  };
}

export async function probeChat(baseUrl, model) {
  const normalized = String(baseUrl).replace(/\/+$/, "");
  const response = await localFetch(`${normalized}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 8,
      stream: false,
    }),
    timeoutMs: CHAT_TIMEOUT_MS,
  });
  const data = await readJson(response);
  return {
    ok: response.ok,
    status: response.status,
    message: response.ok
      ? "ok"
      : (data?.error?.message || data?.error || `HTTP ${response.status}`),
  };
}

export function mapStatus(status) {
  if (status >= 200 && status < 300) return "ok";
  if (status === 401 || status === 403) return "cookie_invalid";
  if (status === 429) return "rate_limited";
  if (status === 404) return "model_unavailable";
  if (status === 400) return "request_rejected";
  if (status >= 500) return "upstream_error";
  return "error";
}

/**
 * Gemini answers the app page with dozens of oversized Set-Cookie headers.
 * Node's fetch (undici) aborts on them with a HeadersOverflowError, so the
 * probe uses node:https with a raised header limit and reads only what it
 * needs: the redirect target and whether the page carries `SNlM0e`.
 */
function fetchGeminiPage(url, cookie) {
  return new Promise((resolve) => {
    const request = https.request(
      url,
      {
        method: "GET",
        timeout: SESSION_CHECK_TIMEOUT_MS,
        maxHeaderSize: 256 * 1024,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "X-Same-Domain": "1",
          Cookie: cookie,
        },
      },
      (response) => {
        const status = response.statusCode || 0;
        const location = String(response.headers?.location || "");
        if (status >= 300 && status < 400) {
          response.resume();
          resolve({ status, location, body: "" });
          return;
        }
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          // The session token sits in the page head; stop growing the buffer.
          if (body.length < 400_000) body += chunk;
        });
        response.on("end", () => resolve({ status, location, body }));
      }
    );
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", (error) => resolve({ error: error?.message || "request_failed" }));
    request.end();
  });
}

/**
 * Ask Google directly whether the pasted cookie still signs this browser
 * session in to Gemini. The container reports a bare "HTTP 400" when Google
 * refuses the session during model discovery, which reads like a bug; a
 * cookie that authenticates on google.com but is redirected to the sign-in
 * page for gemini.google.com needs a fresh copy, not a restart.
 *
 * `fetchImpl` is injectable so tests never touch the network.
 */
export async function checkGeminiSession({ cookie, authUser = "", fetchImpl } = {}) {
  const value = String(cookie || "").trim();
  if (!value) return { signedOut: false, reason: "no_cookie" };

  const slot = String(authUser || "").trim();
  const url = `${GEMINI_APP_URL}${slot ? `/u/${slot}` : ""}/app?hl=en`;

  let result;
  if (fetchImpl) {
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        headers: { Cookie: value, "X-Same-Domain": "1" },
      });
      result = {
        status: response.status,
        location: response.headers?.get?.("location") || "",
        body: await response.text(),
      };
    } catch (error) {
      return { signedOut: false, reason: error?.message || "session_check_failed" };
    }
  } else {
    result = await fetchGeminiPage(url, value);
  }

  if (result.error) return { signedOut: false, reason: result.error };
  if (result.status >= 300 && result.status < 400 && /accounts\.google\.com/i.test(result.location)) {
    return { signedOut: true, reason: "signin_redirect", status: result.status };
  }
  if (result.status < 200 || result.status >= 300) {
    return { signedOut: false, reason: `http_${result.status}` };
  }
  if (/"SNlM0e"\s*:/.test(result.body)) return { signedOut: false, reason: "ok" };
  return { signedOut: true, reason: "no_session_token", status: result.status };
}

const SIGNED_OUT_MESSAGE =
  "Gemini signed this cookie out: gemini.google.com redirects to the Google sign-in page even though the cookie still works on other Google sites. Copy the complete Cookie header again from an active Gemini tab (DevTools → Network → batchexecute?rpcids=otAQ7b) and save it; if the tab URL has /u/N/, set the account slot to N as well.";

async function cookieSessionState(connection, fetchImpl) {
  const cookie = connection?.apiKey;
  if (!cookie) return { signedOut: false, reason: "no_cookie" };
  return checkGeminiSession({
    cookie,
    authUser: connection?.providerSpecificData?.authUser || "",
    fetchImpl,
  });
}

/**
 * Health + cookie check for one connection. `deep` sends a tiny chat request,
 * which consumes one Gemini Web request but proves the cookie end to end.
 */
export async function testInstance(connection, { deep = false, model = "", sessionFetch } = {}) {
  const baseUrl = connection?.providerSpecificData?.baseUrl;
  if (!baseUrl) {
    return {
      ok: false,
      stage: "config",
      code: "NO_BASE_URL",
      message: "Instance has no container URL. Recreate it from the provider page.",
    };
  }

  let health;
  try {
    health = await checkHealth(baseUrl);
  } catch (error) {
    return {
      ok: false,
      stage: "container",
      code: "UNREACHABLE",
      message: error?.message || "Container is not reachable",
    };
  }
  if (!health.ok) {
    return {
      ok: false,
      stage: "container",
      code: `HTTP_${health.status}`,
      message: `Container /health returned ${health.status}`,
    };
  }

  let models;
  try {
    models = await fetchModels(baseUrl);
  } catch (error) {
    return {
      ok: false,
      stage: "container",
      code: "UNREACHABLE",
      message: error?.message || "Container is not reachable",
    };
  }
  if (!models.ok) {
    if ([400, 401, 403].includes(models.status)) {
      const session = await cookieSessionState(connection, sessionFetch);
      if (session.signedOut) {
        return {
          ok: false,
          stage: "cookie",
          httpStatus: models.status,
          code: "COOKIE_SIGNED_OUT",
          message: SIGNED_OUT_MESSAGE,
        };
      }
    }
    return {
      ok: false,
      stage: "cookie",
      httpStatus: models.status,
      code: mapStatus(models.status),
      message: models.error,
    };
  }
  if (models.models.length === 0) {
    const session = await cookieSessionState(connection, sessionFetch);
    if (session.signedOut) {
      return {
        ok: false,
        stage: "cookie",
        code: "COOKIE_SIGNED_OUT",
        message: SIGNED_OUT_MESSAGE,
      };
    }
    return {
      ok: false,
      stage: "cookie",
      code: "NO_MODELS",
      message:
        "Gemini returned no models; the session may still be initializing or the cookie is invalid.",
    };
  }

  let deepResult = null;
  if (deep) {
    const auto = models.models.find((item) => item.id === "gemini-auto");
    const targetModel = model || auto?.id || models.models[0]?.id || "gemini-auto";
    try {
      deepResult = await probeChat(baseUrl, targetModel);
    } catch (error) {
      return {
        ok: false,
        stage: "chat",
        code: "UNREACHABLE",
        message: error?.message || "Chat probe failed",
      };
    }
    if (!deepResult.ok) {
      return {
        ok: false,
        stage: "chat",
        httpStatus: deepResult.status,
        code: mapStatus(deepResult.status),
        message: deepResult.message,
      };
    }
  }

  return {
    ok: true,
    stage: "done",
    health,
    models: models.models,
    deep: deepResult,
  };
}
