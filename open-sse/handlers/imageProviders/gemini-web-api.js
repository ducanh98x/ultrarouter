// Gemini Web API image adapter — one local Docker container per Google account
// exposing the gemini-web-to-api OpenAI-compatible endpoint.
//
// The call is loopback (127.0.0.1), so `local: true` makes the core use undici
// directly instead of the app's global fetch, which may route through the
// outbound proxy. The container needs no auth header (`noAuth` also skips the
// 401/403 refresh path), and the stored Google cookie never leaves the container.
//
// Reference images are accepted only as base64 data URLs and only when the
// container's /health advertises `capabilities.inputImages`; an old image would
// silently ignore `images`, so the router fails the request instead.
import { PROVIDER_MEDIA } from "../../providers/index.js";
import { checkInputImagesSupport } from "@/lib/geminiWebApi/health.js";

const FALLBACK_URL = PROVIDER_MEDIA["gemini-web-api"]?.imageConfig?.baseUrl;
const UNSUPPORTED_IMAGES_MESSAGE =
  "container does not support reference images; rebuild the image from source";

function normalizeBaseUrl(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  return raw ? raw.replace(/\/+$/, "") : "";
}

function resolveBaseUrl(credentials) {
  return normalizeBaseUrl(credentials?.providerSpecificData?.baseUrl) || FALLBACK_URL || "";
}

/** `images` (array) or a single `image` string, in that order. */
function collectImages(body) {
  const images = [];
  if (Array.isArray(body?.images)) images.push(...body.images);
  if (typeof body?.image === "string" && body.image) images.push(body.image);
  return images;
}

function assertDataUrls(images) {
  for (const image of images) {
    if (typeof image !== "string" || !image.toLowerCase().startsWith("data:")) {
      throw new Error("images must be data URLs (base64)");
    }
  }
}

export default {
  local: true,
  noAuth: true,

  buildUrl(_model, credentials) {
    const baseUrl = normalizeBaseUrl(credentials?.providerSpecificData?.baseUrl);
    return baseUrl ? `${baseUrl}/images/generations` : FALLBACK_URL;
  },

  buildHeaders() {
    return { "Content-Type": "application/json" };
  },

  buildBody(model, body) {
    const { prompt, n = 1, size = "1024x1024" } = body;
    const images = collectImages(body);
    assertDataUrls(images);

    // Always b64_json: Google-hosted image URLs need the session cookie and are
    // not portable, so the container must inline the bytes.
    const payload = { model, prompt, n, size, response_format: "b64_json" };
    // Omit the field entirely when there is no reference image so the
    // text-to-image wire shape stays byte-for-byte what it was.
    if (images.length) payload.images = images;
    return payload;
  },

  async validate(body, credentials) {
    const images = collectImages(body);
    if (!images.length) return;
    assertDataUrls(images);
    if (!(await checkInputImagesSupport(resolveBaseUrl(credentials)))) {
      throw new Error(UNSUPPORTED_IMAGES_MESSAGE);
    }
  },

  // Container already returns the OpenAI shape; keep url/other fields for debug.
  normalize: (responseBody) => responseBody,
};
