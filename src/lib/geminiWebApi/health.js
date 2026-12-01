import { fetch as undiciFetch } from "undici";

const DEFAULT_TIMEOUT_MS = 15_000;
const CHAT_TIMEOUT_MS = 120_000;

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

export async function fetchModels(baseUrl) {
  const normalized = String(baseUrl).replace(/\/+$/, "");
  const response = await localFetch(`${normalized}/models`);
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
 * Health + cookie check for one connection. `deep` sends a tiny chat request,
 * which consumes one Gemini Web request but proves the cookie end to end.
 */
export async function testInstance(connection, { deep = false, model = "" } = {}) {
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
    return {
      ok: false,
      stage: "cookie",
      httpStatus: models.status,
      code: mapStatus(models.status),
      message: models.error,
    };
  }
  if (models.models.length === 0) {
    return {
      ok: false,
      stage: "cookie",
      code: "NO_MODELS",
      message: "Gemini returned no models; the session may still be initializing or the cookie is invalid.",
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
