import { BaseExecutor } from "./base.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:4981/openai/v1";

function normalizeBaseUrl(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  return raw ? raw.replace(/\/+$/, "") : "";
}

function resolveBaseUrl(credentials) {
  const direct = normalizeBaseUrl(credentials?.providerSpecificData?.baseUrl);
  if (direct) return direct;
  const port = Number(credentials?.providerSpecificData?.hostPort);
  return Number.isFinite(port) && port > 0 ? `http://127.0.0.1:${port}/openai/v1` : "";
}

function errorResponse(status, message) {
  return new Response(
    JSON.stringify({
      error: { message, type: "api_error", code: status },
    }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * GeminiWebApiExecutor — talks to the local gemini-web-to-api container.
 *
 * Every connection carries its own container baseUrl in providerSpecificData.
 * The call is local (127.0.0.1) and must bypass the outbound proxy configured
 * for ultrarouter; the proxy lives inside the container instead.
 */
export class GeminiWebApiExecutor extends BaseExecutor {
  constructor() {
    super("gemini-web-api", {
      id: "gemini-web-api",
      baseUrl: DEFAULT_BASE_URL,
      retry: {
        502: { attempts: 0 },
        503: { attempts: 0 },
        504: { attempts: 0 },
      },
    });
  }

  buildUrl(model, stream, urlIndex, credentials) {
    const baseUrl = resolveBaseUrl(credentials) || normalizeBaseUrl(this.config.baseUrl) || DEFAULT_BASE_URL;
    return `${baseUrl}/chat/completions`;
  }

  buildHeaders(credentials, stream = true) {
    // The container does not require an API key. Never forward the stored
    // Google cookie as a Bearer token.
    return {
      "Content-Type": "application/json",
      Accept: stream ? "text/event-stream" : "application/json",
    };
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null, providerOverrides = null }) {
    const baseUrl = resolveBaseUrl(credentials);
    if (!baseUrl) {
      return {
        response: errorResponse(
          HTTP_STATUS.SERVICE_UNAVAILABLE,
          "Gemini Web API instance has no container URL. Create the Docker instance from the provider page."
        ),
        url: this.config.baseUrl,
        headers: {},
        transformedBody: body,
      };
    }

    try {
      return await super.execute({
        model,
        body,
        stream,
        credentials,
        signal,
        log,
        // Local container call: ignore the connection/global proxy.
        proxyOptions: { ...(proxyOptions || {}), bypassProxy: true },
        providerOverrides,
      });
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      log?.warn?.("GEMINI-WEB-API", `container unreachable at ${baseUrl}: ${error?.message || error}`);
      return {
        response: errorResponse(
          HTTP_STATUS.SERVICE_UNAVAILABLE,
          `Gemini Web API container unreachable: ${error?.message || "network error"}`
        ),
        url: `${baseUrl}/chat/completions`,
        headers: {},
        transformedBody: body,
      };
    }
  }
}

export default GeminiWebApiExecutor;
