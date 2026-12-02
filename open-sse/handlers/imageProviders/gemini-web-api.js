// Gemini Web API image adapter — one local Docker container per Google account
// exposing the gemini-web-to-api OpenAI-compatible endpoint.
//
// The call is loopback (127.0.0.1), so `local: true` makes the core use undici
// directly instead of the app's global fetch, which may route through the
// outbound proxy. The container needs no auth header; the stored Google cookie
// never leaves the container.
import { PROVIDER_MEDIA } from "../../providers/index.js";

const FALLBACK_URL = PROVIDER_MEDIA["gemini-web-api"]?.imageConfig?.baseUrl;

function normalizeBaseUrl(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  return raw ? raw.replace(/\/+$/, "") : "";
}

export default {
  local: true,

  buildUrl(_model, credentials) {
    const baseUrl = normalizeBaseUrl(credentials?.providerSpecificData?.baseUrl);
    return baseUrl ? `${baseUrl}/images/generations` : FALLBACK_URL;
  },

  buildHeaders() {
    return { "Content-Type": "application/json" };
  },

  buildBody(model, body) {
    const { prompt, n = 1, size = "1024x1024" } = body;
    // Always b64_json: Google-hosted image URLs need the session cookie and are
    // not portable, so the container must inline the bytes.
    return { model, prompt, n, size, response_format: "b64_json" };
  },

  // Container already returns the OpenAI shape; keep url/other fields for debug.
  normalize: (responseBody) => responseBody,
};
