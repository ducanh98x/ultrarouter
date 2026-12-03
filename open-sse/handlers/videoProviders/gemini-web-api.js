// Gemini Web API video adapter — one local Docker container per Google account
// exposing the gemini-web-to-api OpenAI-compatible video endpoints.
//
// Public job ids are encoded (`gwa_<base64url({c,j})>`) so a poll or a content
// download carries the owning connection with it: video jobs are account-bound
// upstream, and clients should not have to send a custom header. Decoding is
// strict (regex + canonical re-encode) so a raw container id or a tampered id
// can never reach the loopback container.
//
// The container is loopback (127.0.0.1), so `local: true` makes the core use
// undici directly instead of the app's global fetch, which may route through
// the outbound proxy. It needs no auth header; the stored Google cookie never
// leaves the container.
import { PROVIDER_MEDIA } from "../../providers/index.js";
import { checkInputImagesSupport } from "@/lib/geminiWebApi/health.js";

const FALLBACK_BASE = PROVIDER_MEDIA["gemini-web-api"]?.videoConfig?.baseUrl;
const UNSUPPORTED_IMAGES_MESSAGE =
  "container does not support reference images; rebuild the image from source";

const PUBLIC_ID_RE = /^gwa_([A-Za-z0-9_-]+)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The container prefixes video ids with `video_` and suffixes 32 lowercase hex
// characters (`video_<32hex>`); older/raw ids are shorter. Underscores are part
// of the real contract, while `/`, `.`, uppercase and empty stay invalid.
const UPSTREAM_ID_RE = /^[a-z0-9_]{1,64}$/;

// The container only accepts these two orientations for video (it answers
// "aspect ratio must be 16:9 or 9:16" otherwise), and `size` must agree.
const ORIENTATIONS = {
  landscape: { aspect_ratio: "16:9", size: "1280x720" },
  portrait: { aspect_ratio: "9:16", size: "720x1280" },
};

function parseAspectRatio(value) {
  if (typeof value !== "string") return null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(value);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!(width > 0) || !(height > 0)) return null;
  return { width, height };
}

function parseSize(value) {
  if (typeof value !== "string") return null;
  const match = /^\s*(\d+)\s*x\s*(\d+)\s*$/i.exec(value);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!(width > 0) || !(height > 0)) return null;
  return { width, height };
}

/**
 * Pick the container's orientation from the request. An explicit `aspect_ratio`
 * wins over a conflicting `size`; `1:1` and every other square/landscape ratio
 * are landscape. A `W:H` string that cannot be parsed is a client error rather
 * than something the container should reject with its generic message.
 */
function resolveOrientation(parsed) {
  const ratio = parsed?.aspect_ratio;
  if (ratio != null) {
    const dimensions = parseAspectRatio(ratio);
    if (!dimensions) {
      throw new Error("aspect_ratio must be a width:height ratio such as 16:9 or 9:16");
    }
    return dimensions.height > dimensions.width ? "portrait" : "landscape";
  }

  const size = parseSize(parsed?.size);
  if (size) return size.height > size.width ? "portrait" : "landscape";
  return "landscape";
}


/** Connection base (`.../openai/v1`) → the video collection (`.../openai/v1/videos`). */
function normalizeBaseUrl(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  const trimmed = raw.replace(/\/+$/, "");
  return /\/videos$/.test(trimmed) ? trimmed : `${trimmed}/videos`;
}

/** The container's video base for a connection, falling back to config/registry. */
export function resolveVideoBase(credentials, fallback = FALLBACK_BASE) {
  return (
    normalizeBaseUrl(credentials?.providerSpecificData?.baseUrl) ||
    normalizeBaseUrl(fallback) ||
    FALLBACK_BASE
  );
}

export function encodeJobId(connectionId, upstreamId) {
  const payload = JSON.stringify({ c: connectionId, j: upstreamId });
  return `gwa_${Buffer.from(payload, "utf8").toString("base64url")}`;
}

export function decodeJobId(publicId) {
  if (typeof publicId !== "string") return null;
  const match = PUBLIC_ID_RE.exec(publicId);
  if (!match) return null;

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const { c, j } = parsed;
  if (typeof c !== "string" || !UUID_RE.test(c)) return null;
  if (typeof j !== "string" || !UPSTREAM_ID_RE.test(j)) return null;
  // Canonical form only: rejects stray padding / non-base64url encodings.
  if (encodeJobId(c, j) !== publicId) return null;

  return { connectionId: c, upstreamId: j };
}

export function buildContentUrl(credentials, upstreamId) {
  return `${resolveVideoBase(credentials)}/${encodeURIComponent(upstreamId)}/content`;
}

/** Raw JSON body → object, or null when absent/unparseable (container decides). */
function parseRawBody(rawBody) {
  if (!rawBody) return null;
  try {
    const text =
      typeof rawBody === "string"
        ? rawBody
        : Buffer.isBuffer(rawBody)
          ? rawBody.toString("utf8")
          : String(rawBody);
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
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
function collectImages(parsed) {
  const raw = parsed?.images;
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

  const single = parsed?.image;
  if (typeof single === "string") images.push(single);
  else if (single && typeof single === "object" && !Array.isArray(single) && typeof single.url === "string") {
    images.push(single.url);
  } else if (single != null) throw new Error("image must be a data URL string");
  return images;
}

/**
 * Rewrite the JSON body for the container: only `16:9`/`9:16` with the matching
 * `1280x720`/`720x1280` size may reach it, and a single `image` is promoted to
 * the `images` array it reads. An untouched body (no images, no ratio/size) is
 * returned byte-identical.
 */
function normalizeForwardBody(rawBody) {
  const parsed = parseRawBody(rawBody);
  if (!parsed) return rawBody;

  const hasOrientation = parsed.aspect_ratio != null || parsed.size != null;
  const oriented = hasOrientation
    ? { ...parsed, ...ORIENTATIONS[resolveOrientation(parsed)] }
    : parsed;

  const rawImages = parsed.images;
  const plainStringArray =
    Array.isArray(rawImages) && rawImages.every((entry) => typeof entry === "string");
  const needsImageRewrite = parsed.image != null || (rawImages != null && !plainStringArray);
  if (!hasOrientation && !needsImageRewrite) return rawBody;

  const rest = { ...oriented };
  if (needsImageRewrite) {
    rest.images = collectImages(parsed);
    delete rest.image;
  }
  return JSON.stringify(rest);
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

  encodeJobId,
  decodeJobId,

  async validate({ rawBody, credentials } = {}) {
    const parsed = parseRawBody(rawBody);
    // Reject a non-W:H ratio here so the client gets a precise 400 instead of
    // the container's generic "aspect ratio must be 16:9 or 9:16".
    if (parsed && (parsed.aspect_ratio != null || parsed.size != null)) resolveOrientation(parsed);
    const images = collectImages(parsed);
    if (!images.length) return;
    assertDataUrls(images);
    if (!(await checkInputImagesSupport(resolveVideoBase(credentials)))) {
      throw new Error(UNSUPPORTED_IMAGES_MESSAGE);
    }
  },

  buildRequest({ config, requestId, rawBody, contentType, credentials }) {
    const base = resolveVideoBase(credentials, config?.baseUrl);
    const headers = { Accept: "application/json" };

    if (requestId) {
      return { method: "GET", url: `${base}/${encodeURIComponent(requestId)}`, headers };
    }

    headers["Content-Type"] = contentType || "application/json";
    return { method: "POST", url: base, headers, body: normalizeForwardBody(rawBody) };
  },

  // The container returns `{ id, status, ... }` and a loopback content endpoint.
  // Point the client at our proxy with the id it can reuse for polling.
  transformResponse(json, ctx) {
    if (!json || typeof json !== "object") return json;
    const upstreamId = json.id ?? json.request_id;
    if (!upstreamId || !ctx?.connectionId) return json;

    const contentUrl = `/v1/videos/${encodeJobId(ctx.connectionId, String(upstreamId))}/content`;
    return {
      ...json,
      content_url: contentUrl,
      video: { ...(json.video || {}), url: contentUrl },
    };
  },
};
