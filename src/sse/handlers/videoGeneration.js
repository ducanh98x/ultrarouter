import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { getSettings, getProviderConnectionById } from "@/lib/localDb";
import { getModelInfo } from "../services/model.js";
import { getKeyAccessContext, enforceKeyAccessResolved } from "../services/keyAccess.js";
import { handleVideoProxyCore, getVideoConfig, sanitizeSecrets } from "open-sse/handlers/videoCore.js";
import {
  decodeJobId as decodeGeminiJobId,
  encodeJobId as encodeGeminiJobId,
  buildContentUrl as buildGeminiContentUrl,
} from "open-sse/handlers/videoProviders/gemini-web-api.js";
import { fetch as undiciFetch } from "undici";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { checkGeminiWebMediaCapable, resolveMediaCapabilityExhaustion } from "@/lib/geminiWebApi/mediaCapability.js";

const GEMINI_WEB_API_PROVIDER = "gemini-web-api";

const NO_AUTH_VIDEO_PROVIDERS = new Set(["veoaifree-web"]);
import * as log from "../utils/logger.js";

// Requests without a resolvable provider prefix (a bare model id, or a body
// with no model at all) keep the historical xAI default.
const DEFAULT_VIDEO_PROVIDER = "xai";

/**
 * Poll requests carry no model, so the provider comes from the pinned
 * connection (`x-connection-id`, returned on create) or an explicit
 * `?provider=` — falling back to the historical xAI default.
 */
async function resolveGetProvider(request, connectionId) {
  if (connectionId) {
    const conn = await getProviderConnectionById(connectionId).catch(() => null);
    if (conn?.provider && getVideoConfig(conn.provider)) return conn.provider;
  }
  const queried = new URL(request.url).searchParams.get("provider");
  if (queried && getVideoConfig(queried)) return queried;
  return DEFAULT_VIDEO_PROVIDER;
}

// Creation POSTs are billable jobs — only rotate to another account for
// errors that upstream rejects BEFORE creating a job (auth/quota). A 5xx may
// have created the job, so it is returned to the caller instead of re-sent.
const CREATE_ROTATION_STATUSES = new Set([
  HTTP_STATUS.UNAUTHORIZED,
  HTTP_STATUS.FORBIDDEN,
  HTTP_STATUS.RATE_LIMITED,
]);

// A container rejects a model this Google account does not expose before it
// creates a job, and answers 503 when it is unreachable or its session is not
// ready yet. Both are safe to retry on another account.
const PRE_JOB_MODEL_REJECTION_RE = /unsupported gemini model/i;
const VIDEO_JOB_BUSY_RE = /another video job is running/i;

function shouldRotateVideoCreate(status, error, shouldFallback) {
  if (!shouldFallback) return false;
  if (CREATE_ROTATION_STATUSES.has(status)) return true;
  if (status === HTTP_STATUS.BAD_REQUEST && PRE_JOB_MODEL_REJECTION_RE.test(String(error || ""))) {
    return true;
  }
  return status === HTTP_STATUS.SERVICE_UNAVAILABLE;
}

async function requireValidApiKey(request) {
  const apiKey = extractApiKey(request);
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    const valid = await isValidApiKey(apiKey);
    if (!valid) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
  }
  return null;
}

function formString(form, name) {
  const value = form.get(name);
  return typeof value === "string" ? value : null;
}

async function formValueToDataUrl(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value.arrayBuffer !== "function") return null;
  const bytes = Buffer.from(await value.arrayBuffer());
  if (!bytes.length) return null;
  const type = value.type || "application/octet-stream";
  return `data:${type};base64,${bytes.toString("base64")}`;
}

/**
 * Read a multipart video form into the JSON shape the Gemini Web container
 * accepts. The original bytes stay untouched for every other provider; this
 * only runs to learn `model` (OpenAI SDK clients send multipart) and to build
 * the container body when that model routes to `gemini-web-api`.
 */
async function parseMultipartVideoBody(raw, contentType) {
  let form;
  try {
    form = await new Response(raw, { headers: { "content-type": contentType } }).formData();
  } catch {
    return null;
  }

  const body = {};
  const model = formString(form, "model");
  if (model) body.model = model;
  const prompt = formString(form, "prompt");
  if (prompt) body.prompt = prompt;
  for (const field of ["size", "aspect_ratio"]) {
    const value = formString(form, field);
    if (value) body[field] = value;
  }
  const seconds = formString(form, "seconds");
  if (seconds) {
    const parsedSeconds = Number(seconds);
    body.seconds = Number.isFinite(parsedSeconds) ? parsedSeconds : seconds;
  }

  const images = [];
  for (const field of ["input_reference", "images", "image"]) {
    for (const value of form.getAll(field)) {
      const image = await formValueToDataUrl(value);
      if (image) images.push(image);
    }
  }
  if (images.length) body.images = images;

  return body;
}

/**
 * Read the request body once, byte-preserving.
 * JSON bodies are additionally parsed so the `model` provider prefix can be
 * resolved (and stripped). Multipart bodies are parsed from the same bytes only
 * to read `model`/form fields; what is forwarded still depends on the provider.
 */
async function readForwardableBody(request) {
  const contentType = request.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const raw = await request.text();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { error: errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body") };
    }
    return { raw, parsed, contentType, json: true };
  }
  const buf = Buffer.from(await request.arrayBuffer());
  const multipart = /multipart\/form-data/i.test(contentType);
  // Multipart (or any other content type) is forwarded byte-identically to
  // providers that expect it — re-encoding FormData would change the boundary.
  return {
    raw: buf,
    parsed: multipart ? await parseMultipartVideoBody(buf, contentType) : null,
    contentType,
    json: false,
  };
}

async function resolveVideoProvider(parsedBody) {
  if (!parsedBody?.model) return { provider: DEFAULT_VIDEO_PROVIDER, model: null };

  const modelStr = String(parsedBody.model);
  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) {
    return { error: errorResponse(HTTP_STATUS.BAD_REQUEST, "Combos are not supported for video generation") };
  }
  if (!getVideoConfig(modelInfo.provider)) {
    // Bare model ids (no explicit "provider/" prefix) fall back to the default
    // video provider — the prefix-less inference targets chat providers only.
    if (!modelStr.includes("/")) {
      return { provider: DEFAULT_VIDEO_PROVIDER, model: modelStr };
    }
    return { error: errorResponse(HTTP_STATUS.BAD_REQUEST, `Provider '${modelInfo.provider}' does not support video generation`) };
  }
  return { provider: modelInfo.provider, model: modelInfo.model };
}

function withConnectionHeader(response, connectionId) {
  if (!connectionId) return response;
  const headers = new Headers(response.headers);
  // Video jobs are account-bound upstream — clients echo this back as
  // `x-connection-id` on GET polls so the same account is used.
  headers.set("x-ur-connection-id", String(connectionId));
  return new Response(response.body, { status: response.status, headers });
}

// The Gemini Web container speaks the OpenAI video shape (`in_progress`,
// `completed`, `content_url`); the documented UltraRouter contract is
// `pending|done|failed` with `video.url`. Unknown statuses pass through.
const CANONICAL_VIDEO_STATUS = {
  in_progress: "pending",
  queued: "pending",
  processing: "pending",
  pending: "pending",
  completed: "done",
  done: "done",
  succeeded: "done",
  failed: "failed",
  error: "failed",
  cancelled: "failed",
};

/**
 * Map a Gemini Web container job body to the canonical UltraRouter video shape.
 * `id` and `request_id` are the same opaque public id on create and on every
 * poll, and a finished job points `video.url` at our content proxy so the
 * client never needs the container's loopback address.
 */
export function toCanonicalVideoResponse(json, { publicId, origin } = {}) {
  if (!json || typeof json !== "object" || !publicId) return json;

  const rawStatus = json.status;
  const statusKey = typeof rawStatus === "string" ? rawStatus.toLowerCase() : rawStatus;
  const status = Object.prototype.hasOwnProperty.call(CANONICAL_VIDEO_STATUS, statusKey)
    ? CANONICAL_VIDEO_STATUS[statusKey]
    : rawStatus;

  const body = { ...json, id: publicId, request_id: publicId };
  if (status !== undefined) body.status = status;

  const existingVideo =
    json.video && typeof json.video === "object" && !Array.isArray(json.video)
      ? { ...json.video }
      : null;

  if (status === "done") {
    const seconds = Number(json.seconds);
    const base = typeof origin === "string" ? origin.replace(/\/+$/, "") : "";
    body.video = {
      ...(existingVideo || {}),
      url: `${base}/v1/videos/${publicId}/content`,
      ...(Number.isFinite(seconds) ? { duration: seconds } : {}),
    };
  } else {
    // A poll that is not done cannot be downloaded: never expose the adapter's
    // relative content URL to a client that may read it without checking status.
    delete body.content_url;
    if (existingVideo) {
      delete existingVideo.url;
      if (Object.keys(existingVideo).length) body.video = existingVideo;
      else delete body.video;
    } else {
      delete body.video;
    }
  }

  if (status === "failed") {
    const error = json.error;
    body.error =
      error && typeof error === "object" && !Array.isArray(error)
        ? error
        : { message: typeof error === "string" && error ? error : "Video generation failed" };
  }

  return body;
}

/**
 * Gemini Web API jobs are account-bound and the public id encodes the owning
 * connection, so the client only ever sees the opaque `gwa_` id.
 */
async function shapeGeminiVideoResponse(response, provider, connectionId, origin) {
  if (provider !== GEMINI_WEB_API_PROVIDER || !connectionId) return response;

  let json;
  try {
    json = await response.clone().json();
  } catch {
    return response;
  }
  const upstreamId = json?.id ?? json?.request_id;
  if (!upstreamId) return response;

  const publicId = encodeGeminiJobId(connectionId, String(upstreamId));
  const body = toCanonicalVideoResponse(json, { publicId, origin });

  // Keep upstream headers; only the JSON body (and its content type) changed.
  const headers = new Headers(response.headers);
  headers.set("Content-Type", "application/json");
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(JSON.stringify(body), { status: response.status, headers });
}

/**
 * POST /v1/videos/{generations|edits|extensions} — async job creation proxy.
 */
export async function handleVideoCreate(request, action) {
  const authError = await requireValidApiKey(request);
  if (authError) return authError;

  const origin = new URL(request.url).origin;
  const bodyInfo = await readForwardableBody(request);
  if (bodyInfo.error) return bodyInfo.error;

  const resolved = await resolveVideoProvider(bodyInfo.parsed);
  if (resolved.error) return resolved.error;
  const { provider, model } = resolved;

  // Per-key access control: the routed provider/model must be listed. A body
  // with no readable model is denied for restricted keys.
  const keyAccessDenied = await enforceKeyAccessResolved(
    await getKeyAccessContext(request), bodyInfo.parsed?.model ? String(bodyInfo.parsed.model) : "", provider, model
  );
  if (keyAccessDenied) return keyAccessDenied;

  // Strip the provider prefix (e.g. "xai/grok-imagine-video") before forwarding;
  // otherwise forward the original bytes untouched.
  let forwardBody = bodyInfo.raw;
  let forwardContentType = bodyInfo.contentType || null;
  if (bodyInfo.json && bodyInfo.parsed && model && bodyInfo.parsed.model !== model) {
    forwardBody = JSON.stringify({ ...bodyInfo.parsed, model });
  }
  // A multipart create for the loopback container becomes JSON: the container
  // reads `images` data URLs, not uploaded parts. Image files were converted
  // above; the adapter still validates them and checks the capability.
  if (!bodyInfo.json && provider === GEMINI_WEB_API_PROVIDER && bodyInfo.parsed) {
    const containerBody = { ...bodyInfo.parsed };
    delete containerBody.model;
    forwardBody = JSON.stringify({ ...containerBody, ...(model ? { model } : {}) });
    forwardContentType = "application/json";
  }

  const preferredConnectionId = request.headers.get("x-connection-id") || null;
  const idempotencyKey = request.headers.get("idempotency-key") || null;

  // noAuth providers — executor-driven generation, no credential needed
  if (NO_AUTH_VIDEO_PROVIDERS.has(provider)) {
    const result = await handleVideoProxyCore({
      provider,
      action,
      rawBody: forwardBody,
      contentType: forwardContentType,
      idempotencyKey: null,
      credentials: null,
      signal: request.signal,
      log,
    });
    if (result.success) return result.response;
    return errorResponse(result.status || HTTP_STATUS.BAD_GATEWAY, result.error || "Video generation failed");
  }

  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  // A rebuild 400 is only honest when every skipped connection was
  // definitively unpatched; any unverified probe makes exhaustion a 503.
  let mediaCapabilitySkips = 0;
  let sawUnverifiedMedia = false;
  let allMediaCapabilitySkipsUnpatched = true;
  let mediaCapabilityAttempts = 0;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { preferredConnectionId });

    if (!credentials || credentials.allRateLimited) {
      const capabilityExhaustion = resolveMediaCapabilityExhaustion(provider, {
        skipped: mediaCapabilitySkips,
        sawUnverified: sawUnverifiedMedia,
        allUnpatched: allMediaCapabilitySkipsUnpatched,
        rateLimited: Boolean(credentials?.allRateLimited),
        attempted: mediaCapabilityAttempts,
      });
      if (capabilityExhaustion) {
        return errorResponse(capabilityExhaustion.status, capabilityExhaustion.error);
      }
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        return unavailableResponse(status, `[${provider}/${model || "video"}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) {
        return errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${provider}`);
      }
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable");
    }

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Video creation and download only work on the patched media build (the
    // same build that advertises `capabilities.inputImages`). Gate every gwa
    // create — with or without a reference image — so round-robin never sends a
    // job to an old container that later fails the download.
    if (provider === GEMINI_WEB_API_PROVIDER) {
      const mediaGate = await checkGeminiWebMediaCapable(provider, refreshedCredentials);
      if (mediaGate.outcome !== "capable") {
        log.warn(
          "VIDEO",
          `[${provider}/${model || "video"}] skip connection ${credentials.connectionId.slice(0, 8)}: ${mediaGate.error}`
        );
        excludeConnectionIds.add(credentials.connectionId);
        mediaCapabilitySkips += 1;
        if (mediaGate.outcome === "unverified") sawUnverifiedMedia = true;
        if (mediaGate.outcome !== "unpatched") allMediaCapabilitySkipsUnpatched = false;
        continue;
      }
      // A patched container was selected: its failure is a provider failure,
      // not a capability verdict on the pool.
      mediaCapabilityAttempts += 1;
    }

    const result = await handleVideoProxyCore({
      provider,
      action,
      rawBody: forwardBody,
      contentType: forwardContentType,
      idempotencyKey,
      credentials: refreshedCredentials,
      signal: request.signal,
      log,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          accessToken: newCreds.accessToken,
          refreshToken: newCreds.refreshToken,
          // Executor-driven web providers rotate their cookie credential in place.
          apiKey: newCreds.apiKey,
          providerSpecificData: newCreds.providerSpecificData,
          testStatus: "active",
        });
      },
    });

    if (result.success) {
      await clearAccountError(credentials.connectionId, credentials, model);
      log.info("VIDEO", `${provider.toUpperCase()} | ${action} accepted (connection ${credentials.connectionId})`);
      const shaped = await shapeGeminiVideoResponse(result.response, provider, credentials.connectionId, origin);
      return withConnectionHeader(shaped, credentials.connectionId);
    }

    // The container allows one running video job per account. That is a
    // property of this request, not a broken credential: do not lock the model
    // or rotate (another account can be just as busy).
    if (result.status === HTTP_STATUS.RATE_LIMITED && VIDEO_JOB_BUSY_RE.test(String(result.error || ""))) {
      return result.response;
    }

    // Record the failure (dashboard shows lastError/errorCode → user sees re-auth is needed)
    const { shouldFallback } = await markAccountUnavailable(
      credentials.connectionId, result.status, sanitizeSecrets(result.error, refreshedCredentials), provider, model
    );

    if (shouldRotateVideoCreate(result.status, result.error, shouldFallback)) {
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      continue;
    }

    return result.response;
  }
}

/**
 * GET /v1/videos/{request_id} — poll job status.
 * Jobs are account-bound upstream, so no cross-account rotation here: the
 * caller pins the creating account via `x-connection-id` (returned on create).
 */
export async function handleVideoGet(request, requestId) {
  const authError = await requireValidApiKey(request);
  if (authError) return authError;

  if (!requestId) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing video request id");

  const origin = new URL(request.url).origin;

  // A Gemini Web API job id encodes its owning connection, so poll without any
  // custom header. Everything else keeps the historical provider resolution.
  // A `gwa_` id that fails decoding is never a raw container id and must not
  // fall through to the xAI default (which would forward it upstream).
  const geminiJob = decodeGeminiJobId(requestId);
  if (!geminiJob && String(requestId).startsWith("gwa_")) return unknownVideoIdResponse();
  let provider;
  let credentials;
  let upstreamRequestId = requestId;
  if (geminiJob) {
    provider = GEMINI_WEB_API_PROVIDER;
    upstreamRequestId = geminiJob.upstreamId;
    credentials = await getProviderCredentials(provider, null, null, {
      preferredConnectionId: geminiJob.connectionId,
    });
  } else {
    const preferredConnectionId = request.headers.get("x-connection-id") || null;
    provider = await resolveGetProvider(request, preferredConnectionId);
    credentials = await getProviderCredentials(provider, null, null, { preferredConnectionId });
  }
  if (!credentials || credentials.allRateLimited) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${provider}`);
  }

  const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

  const result = await handleVideoProxyCore({
    provider,
    requestId: upstreamRequestId,
    credentials: refreshedCredentials,
    signal: request.signal,
    log,
    onCredentialsRefreshed: async (newCreds) => {
      await updateProviderCredentials(credentials.connectionId, {
        accessToken: newCreds.accessToken,
        refreshToken: newCreds.refreshToken,
        providerSpecificData: newCreds.providerSpecificData,
        testStatus: "active",
      });
    },
  });

  if (result.success) {
    await clearAccountError(credentials.connectionId, credentials, null);
    const shaped = await shapeGeminiVideoResponse(result.response, provider, credentials.connectionId, origin);
    return withConnectionHeader(shaped, credentials.connectionId);
  }

  // An expired/unknown job id (in-memory store, one-hour retention) is normal
  // and says nothing about the credential. Locking the whole connection here
  // would also remove it from chat/image rotation for two minutes.
  if (result.status !== HTTP_STATUS.NOT_FOUND && result.status !== 410) {
    await markAccountUnavailable(
      credentials.connectionId, result.status, sanitizeSecrets(result.error, refreshedCredentials), provider, null
    );
  }
  return result.response;
}

/** An unknown id and an id for another provider are indistinguishable to clients. */
function unknownVideoIdResponse() {
  return errorResponse(HTTP_STATUS.NOT_FOUND, "Unknown video id");
}

/**
 * GET /v1/videos/{gwa_id}/content — stream the finished video from the
 * connection's container. The public id carries the connection, so no header
 * is needed; the container is loopback and must be reached with undici.
 */
export async function handleVideoContent(request, id) {
  const authError = await requireValidApiKey(request);
  if (authError) return authError;

  const job = decodeGeminiJobId(id);
  if (!job) return unknownVideoIdResponse();

  const connection = await getProviderConnectionById(job.connectionId).catch(() => null);
  if (!connection || connection.provider !== GEMINI_WEB_API_PROVIDER) return unknownVideoIdResponse();

  let upstream;
  try {
    upstream = await undiciFetch(buildGeminiContentUrl(connection, job.upstreamId), {
      signal: request.signal,
    });
  } catch (error) {
    log.warn("VIDEO", `${GEMINI_WEB_API_PROVIDER} | content fetch failed: ${sanitizeSecrets(error.message, connection)}`);
    return errorResponse(
      HTTP_STATUS.BAD_GATEWAY,
      sanitizeSecrets(`[${GEMINI_WEB_API_PROVIDER}] video content fetch failed: ${error.message}`, connection)
    );
  }

  if (upstream.status === 200) {
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": upstream.headers.get("content-type") || "video/mp4",
        "Content-Disposition": 'inline; filename="video.mp4"',
        "Access-Control-Allow-Origin": "*",
      },
    });
  }

  const bodyText = await upstream.text().catch(() => "");
  return errorResponse(
    upstream.status,
    sanitizeSecrets(bodyText || `HTTP ${upstream.status}`, connection)
  );
}
