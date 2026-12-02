// Gemini Web API — one Docker container per Google account, each exposing the
// gemini-web-to-api OpenAI-compatible endpoint. ultrarouter owns the container
// lifecycle; this registry entry only describes how to reach a connection.
export default {
  id: "gemini-web-api",
  priority: 219,
  alias: "gwa",
  aliases: ["gemini-web-api", "geminiwebapi"],
  uiAlias: "gwa",
  display: {
    name: "Gemini Web API",
    icon: "dns",
    color: "#4285F4",
    textIcon: "GWA",
    website: "https://github.com/ntthanh2603/gemini-web-to-api",
  },
  // Surfaces in the dashboard's OAuth Providers section. Connections are stored
  // with authType "cookie" (the container holds the Google session cookie).
  category: "oauth",
  authType: "cookie",
  serviceKinds: ["llm", "image", "video"],
  // Cùng một container/model phục vụ chat, ảnh và video; không có model riêng.
  mediaModelKinds: ["image", "video"],
  imageConfig: { baseUrl: "http://127.0.0.1:4981/openai/v1/images/generations" },
  videoConfig: { baseUrl: "http://127.0.0.1:4981/openai/v1/videos" },
  authHint:
    "Paste the full Cookie request header copied from a gemini.google.com batchexecute?rpcids= request. The container is created by ultrarouter.",
  transport: {
    // Per-connection baseUrl (http://127.0.0.1:<port>/openai/v1) overrides this.
    baseUrl: "http://127.0.0.1:4981/openai/v1",
    format: "openai",
    authType: "cookie",
    // The container already retries internally (GEMINI_MAX_RETRIES); a dead
    // local container must fail fast so the account fallback can pick the next
    // connection instead of sleeping through 502/503 retries.
    retry: {
      502: { attempts: 0 },
      503: { attempts: 0 },
      504: { attempts: 0 },
    },
  },
  // Seed catalog shown before the first live fetch. Live /openai/v1/models from
  // each container replaces this list; it is never used to substitute a model.
  // Keep the ids in sync with gemini-web-to-api's own picker (v3.3.0 renamed
  // the 3.x entries to these four roles).
  models: [
    { id: "gemini-auto", name: "Gemini Auto (web)" },
    { id: "gemini-everyday-help", name: "Gemini Everyday Help (web)" },
    { id: "gemini-deeper-analysis", name: "Gemini Deeper Analysis (web)" },
    { id: "gemini-code-complex-work", name: "Gemini Code & Complex Work (web)" },
  ],
};
