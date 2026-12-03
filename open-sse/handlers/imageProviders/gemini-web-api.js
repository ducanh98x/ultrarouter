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

/** A reference-image entry: a data URL string or an object with a `url` string. */
function entryUrl(entry) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && !Array.isArray(entry) && typeof entry.url === "string") {
    return entry.url;
  }
  return null;
}

/** `images` (array or single string) plus a single `image` string/object. */
function collectImages(body) {
  const raw = body?.images;
  let images;
  if (Array.isArray(raw)) {
    images = raw.map((entry) => {
      const url = entryUrl(entry);
      if (url == null) throw new Error("images must be data URL strings or objects with a url");
      return url;
    });
  } else if (typeof raw === "string") images = [raw];
  else if (raw != null) {
    throw new Error("images must be a data URL string or an array of data URL strings");
  } else images = [];

  const single = body?.image;
  if (typeof single === "string") images.push(single);
  else if (single && typeof single === "object" && !Array.isArray(single) && typeof single.url === "string") {
    images.push(single.url);
  } else if (single != null) throw new Error("image must be a data URL string");
  return images;
}

const B64_DATA_URL_RE = /^data:[^;,]+;base64,/i;

/** Detect the image mime from its base64 signature (default PNG). */
function sniffImageMime(b64) {
  let bytes;
  try {
    bytes = Buffer.from(String(b64).replace(B64_DATA_URL_RE, "").slice(0, 64), "base64");
  } catch {
    return "image/png";
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return "image/png";
}

/**
 * Clients read `data[0].url` first (the skill documents it as the default), so
 * expose an inline `data:` URL next to the required `b64_json`. Google-hosted
 * URLs are not portable, hence never a remote URL.
 *
 * `created` is always present because the image core only prefers the
 * normalized body when it carries a `created` timestamp; without it the new
 * `url` would be dropped.
 */
function normalize(responseBody) {
  if (!responseBody || typeof responseBody !== "object") return responseBody;

  const created = Number.isFinite(responseBody.created)
    ? responseBody.created
    : Math.floor(Date.now() / 1000);
  const data = responseBody.data;

  if (!Array.isArray(data)) {
    return responseBody.created === created ? responseBody : { ...responseBody, created };
  }

  let changed = false;
  const next = data.map((item) => {
    if (!item || typeof item !== "object" || typeof item.b64_json !== "string" || item.url) return item;
    changed = true;
    const url = B64_DATA_URL_RE.test(item.b64_json)
      ? item.b64_json
      : `data:${sniffImageMime(item.b64_json)};base64,${item.b64_json}`;
    return { ...item, url };
  });

  return changed || responseBody.created !== created
    ? { ...responseBody, created, data: next }
    : responseBody;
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

  // Container already returns the OpenAI shape; add the `data:` URL clients read
  // and keep url/b64_json/other fields.
  normalize,
};
