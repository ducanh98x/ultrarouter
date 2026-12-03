// Default container image for the Gemini Web API provider.
//
// It is built from the vendored fork in this repository
// (`vendor/gemini-web-to-api`) by the `gemini-web-image` GitHub workflow and
// published to GHCR, so the container ships the media fixes: reference-image
// input, the Google signed download chain for generated images and videos, and
// the `/health` capabilities marker. The upstream GHCR image does not carry
// those fixes, so it must never be the default again.
export const GEMINI_WEB_API_DEFAULT_IMAGE =
  "ghcr.io/ducanh98x/ultrarouter-gemini-web-to-api:latest";

// Opt-in "Build from source" target. Never pulled from a registry.
export const GEMINI_WEB_API_LOCAL_IMAGE = "ultrarouter/gemini-web-to-api:latest";

// Kept for migrations: this upstream tag was the old default.
export const GEMINI_WEB_API_LEGACY_IMAGE = "ghcr.io/ntthanh2603/gemini-web-to-api:latest";

export const GEMINI_WEB_API_VENDOR_DIR = "vendor/gemini-web-to-api";

export const GEMINI_WEB_API_SOURCE_URL =
  "https://github.com/ducanh98x/ultrarouter/tree/master/vendor/gemini-web-to-api";

export function isGeminiWebApiLocalImage(image) {
  return String(image || "").trim().startsWith("ultrarouter/gemini-web-to-api");
}
