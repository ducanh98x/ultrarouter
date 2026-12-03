import { checkInputImagesSupport } from "./health.js";

export const NO_MEDIA_CAPABLE_CONTAINER_MESSAGE =
  "no media-capable container in the pool; rebuild the image from source (Build from source) and recreate the instance";

/**
 * Gate media work on the patched container build.
 *
 * `capabilities.inputImages` is only advertised by the build that also carries
 * the video download fixes, so it doubles as the marker for "this container can
 * serve media". Reuses the cached/deduped probe in health.js — no extra HTTP
 * path.
 *
 * Returns `null` when the connection may serve the request, or
 * `{ status, error }` when the caller must skip the account. A connection with
 * no `baseUrl` is left alone: the adapter keeps its existing error.
 */
export async function checkGeminiWebMediaCapable(provider, credentials) {
  const baseUrl = credentials?.providerSpecificData?.baseUrl;
  if (!baseUrl) return null;

  try {
    if (await checkInputImagesSupport(baseUrl)) return null;
    return {
      status: 400,
      error: `[${provider}] ${NO_MEDIA_CAPABLE_CONTAINER_MESSAGE}`,
      unpatched: true,
    };
  } catch (error) {
    return {
      status: error?.status || 503,
      error: `[${provider}] ${error?.message || "container health check failed; retry"}`,
    };
  }
}
