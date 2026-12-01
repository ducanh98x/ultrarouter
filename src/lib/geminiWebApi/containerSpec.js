// Pure container specification helpers — no DB, no Docker, no filesystem.
// Keeping these separate makes the docker argument builder unit-testable.

export const PROVIDER_ID = "gemini-web-api";
export const LABEL_MANAGED = "com.ultrarouter.managed";
export const LABEL_PROVIDER = "com.ultrarouter.provider";
export const LABEL_CONNECTION = "com.ultrarouter.connection";

export const CONTAINER_PORT = 4981;
const CONTAINER_NAME_PREFIX = "ur-gwa-";

export function normalizeProxyUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
}

export function containerNameFor(connectionId) {
  const safe = String(connectionId || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 12);
  return `${CONTAINER_NAME_PREFIX}${safe || Date.now().toString(36)}`;
}

export function volumeNameFor(connectionId) {
  return containerNameFor(connectionId);
}

export function baseUrlFor(port) {
  return `http://127.0.0.1:${port}/openai/v1`;
}

export function buildEnv({ cookie, authUser, refreshInterval, proxyUrl }) {
  const env = {
    GEMINI_COOKIES: cookie,
    GEMINI_AUTH_USER: authUser || "",
    GEMINI_REFRESH_INTERVAL: String(refreshInterval),
    GEMINI_MAX_RETRIES: "3",
    RATE_LIMIT_ENABLED: "false",
  };
  if (proxyUrl) {
    env.HTTPS_PROXY = proxyUrl;
    env.HTTP_PROXY = proxyUrl;
    env.NO_PROXY = "localhost,127.0.0.1,::1";
  }
  return env;
}

export function buildRunArgs({
  connectionId,
  containerName,
  volumeName,
  hostPort,
  image,
  cpus,
  memoryMB,
  envFile,
}) {
  return [
    "--name", containerName,
    "--label", `${LABEL_MANAGED}=true`,
    "--label", `${LABEL_PROVIDER}=${PROVIDER_ID}`,
    "--label", `${LABEL_CONNECTION}=${connectionId}`,
    "--restart", "unless-stopped",
    "--cpus", String(cpus),
    "--memory", `${memoryMB}m`,
    "--memory-swap", `${memoryMB}m`,
    "-p", `127.0.0.1:${hostPort}:${CONTAINER_PORT}`,
    "-v", `${volumeName}:/home/appuser/.cookies`,
    "--env-file", envFile,
    image,
  ];
}
