import { checkInputImagesSupport } from "./health.js";

export const NO_MEDIA_CAPABLE_CONTAINER_MESSAGE =
  "no media-capable container in the pool; rebuild the image from source (Build from source) and recreate the instance";

const UNVERIFIED_MEDIA_CAPABILITY_MESSAGE =
  "media capability could not be verified for the pool; retry, or rebuild every instance from source (Build from source) and recreate it";

/**
 * Gate media work on the patched container build.
 *
 * `capabilities.inputImages` is only advertised by the build that also carries
 * the video download fixes, so it doubles as the marker for "this container can
 * serve media". Reuses the cached/deduped probe in health.js — no extra HTTP
 * path.
 *
 * Returns one of:
 * - `{ outcome: "capable" }` — the connection may serve the request.
 * - `{ outcome: "unpatched", status: 400, error }` — /health says the container
 *   is an old build (`inputImages === false`).
 * - `{ outcome: "unverified", status: 503, error }` — the probe failed, timed
 *   out, or the connection has no base URL. Fail closed: the caller skips the
 *   account but cannot claim the pool is unpatched.
 */
export async function checkGeminiWebMediaCapable(provider, credentials) {
  const baseUrl = credentials?.providerSpecificData?.baseUrl;
  if (!baseUrl) {
    return {
      outcome: "unverified",
      status: 503,
      error: `[${provider}] container URL is missing; recreate the instance`,
    };
  }

  try {
    if (await checkInputImagesSupport(baseUrl)) return { outcome: "capable" };
    return {
      outcome: "unpatched",
      status: 400,
      error: `[${provider}] ${NO_MEDIA_CAPABLE_CONTAINER_MESSAGE}`,
    };
  } catch (error) {
    return {
      outcome: "unverified",
      status: error?.status || 503,
      error: `[${provider}] ${error?.message || "container health check failed; retry"}`,
    };
  }
}

/**
 * Decide the response once credential selection is exhausted.
 *
 * A rebuild 400 is only honest when every connection the gate skipped was
 * definitively unpatched. One unverified skip (probe failure, timeout, missing
 * URL) — or a rate-limited account still in the pool — means the pool's build
 * is not established, so the caller gets a retryable 503 instead.
 *
 * `attempted` is the number of capable connections that actually reached the
 * core. Once one was attempted the pool did have a patched container, so the
 * capability gate is not the failure: return null and let the handler surface
 * the provider's own error/status (lastError/lastStatus/allRateLimited).
 */
export function resolveMediaCapabilityExhaustion(
  provider,
  { skipped, sawUnverified, allUnpatched, rateLimited, attempted = 0 } = {}
) {
  if (!skipped || attempted > 0) return null;
  if (!rateLimited && !sawUnverified && allUnpatched) {
    return { status: 400, error: `[${provider}] ${NO_MEDIA_CAPABLE_CONTAINER_MESSAGE}` };
  }
  return { status: 503, error: `[${provider}] ${UNVERIFIED_MEDIA_CAPABILITY_MESSAGE}` };
}
