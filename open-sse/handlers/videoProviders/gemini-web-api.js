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

const FALLBACK_BASE = PROVIDER_MEDIA["gemini-web-api"]?.videoConfig?.baseUrl;

const PUBLIC_ID_RE = /^gwa_([A-Za-z0-9_-]+)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPSTREAM_ID_RE = /^[a-z0-9]+$/;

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

export default {
  local: true,

  encodeJobId,
  decodeJobId,

  buildRequest({ config, requestId, rawBody, contentType, credentials }) {
    const base = resolveVideoBase(credentials, config?.baseUrl);
    const headers = { Accept: "application/json" };

    if (requestId) {
      return { method: "GET", url: `${base}/${encodeURIComponent(requestId)}`, headers };
    }

    headers["Content-Type"] = contentType || "application/json";
    return { method: "POST", url: base, headers, body: rawBody };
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
