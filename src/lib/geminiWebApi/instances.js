import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir.js";
import {
  createProviderConnection,
  deleteProviderConnection,
  getProviderConnectionById,
  getProviderConnections,
  getProxyPoolById,
  getSettings,
  updateProviderConnection,
} from "@/lib/localDb";
import { createDocker } from "./docker.js";
import { normalizeAuthUser, parseGeminiCookie } from "./cookies.js";
import { checkHealth, clearInputImagesCache, fetchModels, testInstance } from "./health.js";
import { pickContainerErrorLine } from "./logs.js";
import { GEMINI_WEB_API_DEFAULT_IMAGE, isGeminiWebApiLocalImage } from "@/shared/constants/geminiWebApi.js";
import {
  LABEL_CONNECTION,
  PROVIDER_ID,
  baseUrlFor,
  buildEnv,
  buildRunArgs,
  containerNameFor,
  normalizeProxyUrl,
  volumeNameFor,
} from "./containerSpec.js";

export {
  LABEL_CONNECTION,
  LABEL_MANAGED,
  LABEL_PROVIDER,
  PROVIDER_ID,
  baseUrlFor,
  buildEnv,
  buildRunArgs,
  containerNameFor,
  volumeNameFor,
} from "./containerSpec.js";

const HEALTH_TIMEOUT_MS = 60_000;
const HEALTH_INTERVAL_MS = 1_000;

const DEFAULT_CONFIG = {
  image: GEMINI_WEB_API_DEFAULT_IMAGE,
  defaultRefreshInterval: 1440,
  portRange: [41000, 41999],
};

let dockerSingleton = null;

export function getDocker() {
  if (!dockerSingleton) dockerSingleton = createDocker();
  return dockerSingleton;
}

export function __setDockerForTests(instance) {
  dockerSingleton = instance;
}

export class GeminiWebApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "GeminiWebApiError";
    this.status = status;
  }
}

function httpError(status, message) {
  return new GeminiWebApiError(status, message);
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function clampRefresh(value, fallback) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.max(10, number);
}

export async function readConfig() {
  const settings = await getSettings();
  const raw = settings?.geminiWebApi && typeof settings.geminiWebApi === "object"
    ? settings.geminiWebApi
    : {};
  const range = Array.isArray(raw.portRange) &&
    raw.portRange.length === 2 &&
    raw.portRange.every((value) => Number.isFinite(Number(value)))
    ? raw.portRange.map(Number)
    : DEFAULT_CONFIG.portRange;
  return { ...DEFAULT_CONFIG, ...raw, portRange: range };
}

async function ensureDocker() {
  const docker = getDocker();
  const status = await docker.detect();
  if (!status.cli) {
    throw httpError(503, "Docker CLI chưa được cài. Bấm Install Docker hoặc cài thủ công.");
  }
  if (!status.daemon) {
    throw httpError(503, status.error || "Docker daemon chưa chạy.");
  }
  return { docker, status };
}

async function ensureImage(docker, image) {
  if (await docker.imagePresent(image)) return { pulled: false };
  // Local tags are opt-in source builds and are never published to a registry.
  // Pulling one would fail, so stop with an actionable message instead. The
  // default GHCR tag is a normal registry image and falls through to pull.
  if (isGeminiWebApiLocalImage(image)) {
    throw httpError(
      400,
      `Image ${image} chưa được build từ source. Bấm "Build from source" trên trang Gemini Web API rồi thử lại.`
    );
  }
  const pull = await docker.pull(image);
  if (!pull.ok) {
    throw httpError(
      502,
      `Không pull được image ${image}: ${(pull.stderr || pull.stdout || "").trim().slice(-400)}`
    );
  }
  return { pulled: true };
}

async function resolveProxy(proxyPoolId) {
  if (!proxyPoolId || proxyPoolId === "__none__") return null;
  const pool = await getProxyPoolById(proxyPoolId);
  if (!pool) throw httpError(400, "Proxy pool không tồn tại.");
  if ((pool.type || "http") !== "http") {
    throw httpError(400, "Chỉ hỗ trợ proxy TCP (type http). Relay pool không dùng được cho container.");
  }
  if (!pool.isActive) throw httpError(400, "Proxy pool đang tắt.");
  if (!pool.proxyUrl) throw httpError(400, "Proxy pool không có proxyUrl.");
  return { pool, proxyUrl: normalizeProxyUrl(pool.proxyUrl) };
}

async function writeEnvFile(containerName, env) {
  const dir = path.join(DATA_DIR, "gemini-web-api");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${containerName}.env`);
  const content = Object.entries(env)
    .map(([key, value]) => `${key}=${String(value ?? "")}`)
    .join("\n");
  await fs.writeFile(file, `${content}\n`, { mode: 0o600 });
  return file;
}

async function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

async function allocatePort(range) {
  const [start, end] = range;
  const used = new Set();
  const connections = await getProviderConnections({ provider: PROVIDER_ID });
  for (const connection of connections) {
    const port = Number(connection.providerSpecificData?.hostPort);
    if (Number.isFinite(port) && port > 0) used.add(port);
  }
  for (let port = start; port <= end; port += 1) {
    if (used.has(port)) continue;
    if (await isPortFree(port)) return port;
  }
  throw httpError(503, `Hết port trống trong khoảng ${start}-${end}.`);
}

async function waitForHealth(baseUrl, { timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const health = await checkHealth(baseUrl);
      if (health.ok) {
        // /health is up before the Gemini session finishes initializing. Wait
        // for the model catalog so the first chat request is not a 400.
        const models = await fetchModels(baseUrl);
        if (models.ok && models.models.length > 0) return true;
      }
    } catch {
      // Container not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_INTERVAL_MS));
  }
  return false;
}

// A named volume is created root-owned the first time it is mounted, so the
// container's appuser cannot write the rotated session to
// `.cookies/pushed-session.json`. Repairing ownership is best effort: a
// read-only or busy volume must not block chat.
async function repairVolumeOwnership(docker, { volumeName, image }) {
  if (typeof docker.chownVolume !== "function") return false;
  try {
    const result = await docker.chownVolume(volumeName, { image });
    if (result?.ok) return true;
    const detail = (result?.stderr || result?.stdout || "").trim().slice(-300);
    console.warn(
      `[gemini-web-api] volume ownership repair failed for ${volumeName}${detail ? `: ${detail}` : ""}`
    );
  } catch (error) {
    console.warn(
      `[gemini-web-api] volume ownership repair failed for ${volumeName}: ${error?.message || error}`
    );
  }
  return false;
}

async function runContainer({ docker, connectionId, containerName, volumeName, hostPort, image, cpus, memoryMB, env }) {
  const envFile = await writeEnvFile(containerName, env);
  try {
    const args = buildRunArgs({
      connectionId,
      containerName,
      volumeName,
      hostPort,
      image,
      cpus,
      memoryMB,
      envFile,
    });
    const result = await docker.runContainer(args);
    if (!result.ok) {
      throw httpError(502, `docker run thất bại: ${(result.stderr || result.stdout || "").trim().slice(-500)}`);
    }
    return result.stdout.trim();
  } finally {
    await fs.unlink(envFile).catch(() => {});
  }
}

export function toPublicConnection(connection) {
  const data = connection.providerSpecificData || {};
  const locks = Object.fromEntries(
    Object.entries(connection).filter(([key]) => key.startsWith("modelLock_"))
  );
  return {
    id: connection.id,
    provider: connection.provider,
    authType: connection.authType,
    name: connection.name,
    priority: connection.priority,
    isActive: connection.isActive,
    testStatus: connection.testStatus || null,
    lastError: connection.lastError || null,
    lastErrorAt: connection.lastErrorAt || null,
    errorCode: connection.errorCode || null,
    baseUrl: data.baseUrl || null,
    containerName: data.containerName || null,
    hostPort: data.hostPort || null,
    image: data.image || null,
    cpus: data.cpus ?? null,
    memoryMB: data.memoryMB ?? null,
    refreshInterval: data.refreshInterval ?? null,
    authUser: data.authUser || "",
    proxyPoolId: data.proxyPoolId || null,
    cookieFingerprint: data.cookieFingerprint || "",
    lastContainerState: data.lastContainerState || null,
    ...locks,
  };
}

async function loadConnection(id) {
  const connection = await getProviderConnectionById(id);
  if (!connection || connection.provider !== PROVIDER_ID) {
    throw httpError(404, "Không tìm thấy instance Gemini Web API.");
  }
  return connection;
}

function parseLabels(raw) {
  const labels = {};
  for (const pair of String(raw || "").split(",")) {
    const index = pair.indexOf("=");
    if (index > 0) labels[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return labels;
}

function parseContainerRow(row) {
  const labels = parseLabels(row?.Labels);
  return {
    name: row?.Names || "",
    state: row?.State || "unknown",
    status: row?.Status || "",
    ports: row?.Ports || "",
    connectionId: labels[LABEL_CONNECTION] || "",
  };
}

export async function listInstances() {
  const connections = await getProviderConnections({ provider: PROVIDER_ID });
  const docker = getDocker();
  const status = await docker.detect();

  let containers = [];
  let listError = null;
  if (status.cli && status.daemon) {
    const listed = await docker.listManaged();
    if (listed.ok) containers = listed.containers.map(parseContainerRow);
    else listError = listed.error;
  }

  const byConnection = new Map(containers.map((container) => [container.connectionId, container]));
  const connectionIds = new Set(connections.map((connection) => connection.id));

  const instances = connections.map((connection) => {
    const container = byConnection.get(connection.id) || null;
    const state = container?.state || (!status.daemon ? "docker-off" : listError ? "unknown" : "missing");
    return {
      ...toPublicConnection(connection),
      container: {
        exists: Boolean(container),
        state,
        status: container?.status || "",
        ports: container?.ports || "",
      },
    };
  });

  const orphans = containers
    .filter((container) => !connectionIds.has(container.connectionId))
    .map((container) => ({
      name: container.name,
      state: container.state,
      status: container.status,
      connectionId: container.connectionId || null,
    }));

  return { docker: status, instances, orphans, error: listError };
}

export async function createInstance(payload = {}) {
  const parsed = parseGeminiCookie(payload.cookie);
  if (!parsed.ok) {
    throw httpError(400, `Cookie thiếu: ${parsed.missing.join(", ")}`);
  }

  const config = await readConfig();
  const { docker } = await ensureDocker();
  const image = String(payload.image || "").trim() || config.image;
  const cpus = clampNumber(payload.cpus, 0.5, 8, 1);
  const memoryMB = clampNumber(payload.memoryMB, 256, 8192, 512);
  const refreshInterval = clampRefresh(payload.refreshInterval, config.defaultRefreshInterval);
  const authUser = normalizeAuthUser(payload.authUser);
  const proxy = await resolveProxy(payload.proxyPoolId);

  await ensureImage(docker, image);

  const port = await allocatePort(config.portRange);
  const existing = await getProviderConnections({ provider: PROVIDER_ID });
  const connectionName = String(payload.name || "").trim() || `Gemini #${existing.length + 1}`;

  const connection = await createProviderConnection({
    provider: PROVIDER_ID,
    authType: "cookie",
    name: connectionName,
    apiKey: parsed.cookie,
    providerSpecificData: {
      cookieFingerprint: parsed.fingerprint,
      authUser,
      proxyPoolId: proxy?.pool?.id || null,
      refreshInterval,
      cpus,
      memoryMB,
      image,
      hostPort: port,
      baseUrl: baseUrlFor(port),
      lastContainerState: "creating",
    },
    isActive: true,
    testStatus: "unknown",
    allowOverwrite: false,
  });

  const containerName = containerNameFor(connection.id);
  const volumeName = volumeNameFor(connection.id);
  const baseUrl = baseUrlFor(port);

  await repairVolumeOwnership(docker, { volumeName, image });

  try {
    await runContainer({
      docker,
      connectionId: connection.id,
      containerName,
      volumeName,
      hostPort: port,
      image,
      cpus,
      memoryMB,
      env: buildEnv({
        cookie: parsed.cookie,
        authUser,
        refreshInterval,
        proxyUrl: proxy?.proxyUrl || "",
      }),
    });
  } catch (error) {
    await docker.removeContainer(containerName).catch(() => {});
    await docker.removeVolume(volumeName).catch(() => {});
    await deleteProviderConnection(connection.id).catch(() => {});
    throw error;
  }

  const healthy = await waitForHealth(baseUrl);
  const updated = await updateProviderConnection(connection.id, {
    providerSpecificData: {
      ...connection.providerSpecificData,
      containerName,
      hostPort: port,
      baseUrl,
      lastContainerState: healthy ? "running" : "unhealthy",
    },
    testStatus: healthy ? "active" : "error",
    lastError: healthy ? null : "Container đã chạy nhưng /health không phản hồi trong 60s.",
    lastErrorAt: healthy ? null : new Date().toISOString(),
    errorCode: healthy ? null : "UNHEALTHY",
  });
  clearInputImagesCache(baseUrl);

  return {
    connection: toPublicConnection(updated || connection),
    container: { name: containerName, port, baseUrl, healthy },
  };
}

async function recreateInstance({ docker, connection, next }) {
  const data = connection.providerSpecificData || {};
  const containerName = data.containerName || containerNameFor(connection.id);
  const volumeName = volumeNameFor(connection.id);
  const hostPort = Number(next.hostPort || data.hostPort);
  const image = next.image || data.image || DEFAULT_CONFIG.image;
  const cpus = next.cpus ?? data.cpus ?? 1;
  const memoryMB = next.memoryMB ?? data.memoryMB ?? 512;
  const refreshInterval = next.refreshInterval ?? data.refreshInterval ?? 1440;
  const authUser = next.authUser ?? data.authUser ?? "";
  const cookie = next.cookie || connection.apiKey;
  const proxyUrl = next.proxyUrl !== undefined ? next.proxyUrl : "";

  if (!hostPort) throw httpError(400, "Instance thiếu hostPort, không thể recreate.");

  await docker.stopContainer(containerName).catch(() => {});
  await docker.removeContainer(containerName).catch(() => {});

  await repairVolumeOwnership(docker, { volumeName, image });

  try {
    await runContainer({
      docker,
      connectionId: connection.id,
      containerName,
      volumeName,
      hostPort,
      image,
      cpus,
      memoryMB,
      env: buildEnv({ cookie, authUser, refreshInterval, proxyUrl }),
    });
  } catch (error) {
    await updateProviderConnection(connection.id, {
      testStatus: "error",
      lastError: error?.message || "Recreate failed",
      lastErrorAt: new Date().toISOString(),
      errorCode: "RECREATE_FAILED",
      providerSpecificData: { ...data, lastContainerState: "missing" },
    });
    throw error;
  }

  const baseUrl = baseUrlFor(hostPort);
  const healthy = await waitForHealth(baseUrl);

  const updated = await updateProviderConnection(connection.id, {
    providerSpecificData: {
      ...data,
      containerName,
      hostPort,
      baseUrl,
      image,
      cpus,
      memoryMB,
      refreshInterval,
      authUser,
      proxyPoolId: next.proxyPoolId !== undefined ? next.proxyPoolId : data.proxyPoolId || null,
      cookieFingerprint: next.cookie ? parseGeminiCookie(next.cookie).fingerprint : data.cookieFingerprint,
      lastContainerState: healthy ? "running" : "unhealthy",
    },
    testStatus: healthy ? "active" : "error",
    lastError: healthy ? null : "Container đã chạy nhưng /health không phản hồi trong 60s.",
    lastErrorAt: healthy ? null : new Date().toISOString(),
    errorCode: healthy ? null : "UNHEALTHY",
  });
  // The same host port can now serve a different image (patched ↔ GHCR), so a
  // cached `inputImages: false` would reject images for five minutes and a
  // stale `true` would forward images into a container that ignores them.
  clearInputImagesCache(baseUrl);

  return updated;
}

export async function updateInstance(id, payload = {}) {
  const connection = await loadConnection(id);
  const data = connection.providerSpecificData || {};
  const { docker } = await ensureDocker();

  const wantsCookie = typeof payload.cookie === "string" && payload.cookie.trim().length > 0;
  const wantsProxy = Object.hasOwn(payload, "proxyPoolId");
  const wantsRefresh = payload.refreshInterval !== undefined && payload.refreshInterval !== null;
  const wantsAuthUser = Object.hasOwn(payload, "authUser");
  const wantsImage = typeof payload.image === "string" && payload.image.trim() && payload.image.trim() !== data.image;

  let parsedCookie = null;
  if (wantsCookie) {
    parsedCookie = parseGeminiCookie(payload.cookie);
    if (!parsedCookie.ok) throw httpError(400, `Cookie thiếu: ${parsedCookie.missing.join(", ")}`);
  }

  let proxy = null;
  if (wantsProxy) proxy = await resolveProxy(payload.proxyPoolId);
  // Recreating for a cookie/interval/authUser change must keep the existing
  // proxy. Resolve it again so the container is rebuilt with the same egress.
  let existingProxy = null;
  if (!wantsProxy && data.proxyPoolId) existingProxy = await resolveProxy(data.proxyPoolId);

  const next = {
    hostPort: data.hostPort,
    image: wantsImage ? payload.image.trim() : data.image,
    cpus: payload.cpus !== undefined ? clampNumber(payload.cpus, 0.5, 8, data.cpus ?? 1) : (data.cpus ?? 1),
    memoryMB: payload.memoryMB !== undefined ? clampNumber(payload.memoryMB, 256, 8192, data.memoryMB ?? 512) : (data.memoryMB ?? 512),
    refreshInterval: wantsRefresh ? clampRefresh(payload.refreshInterval, data.refreshInterval ?? 1440) : data.refreshInterval,
    authUser: wantsAuthUser ? normalizeAuthUser(payload.authUser) : data.authUser,
    cookie: wantsCookie ? parsedCookie.cookie : null,
    proxyPoolId: wantsProxy ? proxy?.pool?.id || null : data.proxyPoolId || null,
    proxyUrl: wantsProxy ? proxy?.proxyUrl || "" : existingProxy?.proxyUrl || "",
  };

  let updated = connection;

  if (wantsCookie || wantsProxy || wantsRefresh || wantsAuthUser || wantsImage) {
    if (wantsImage) await ensureImage(docker, next.image);
    updated = await recreateInstance({ docker, connection, next });
  } else if (payload.cpus !== undefined || payload.memoryMB !== undefined) {
    const containerName = data.containerName || containerNameFor(connection.id);
    const args = [
      "--cpus", String(next.cpus),
      "--memory", `${next.memoryMB}m`,
      "--memory-swap", `${next.memoryMB}m`,
    ];
    const result = await docker.updateContainer(containerName, args);
    if (!result.ok) {
      throw httpError(502, `docker update thất bại: ${(result.stderr || result.stdout || "").trim().slice(-400)}`);
    }
    updated = await updateProviderConnection(connection.id, {
      providerSpecificData: {
        ...data,
        cpus: next.cpus,
        memoryMB: next.memoryMB,
      },
    });
  }

  if (payload.name !== undefined && String(payload.name).trim()) {
    updated = await updateProviderConnection(connection.id, { name: String(payload.name).trim() });
  }

  if (payload.isActive !== undefined) {
    updated = payload.isActive
      ? await startInstance(connection.id)
      : await stopInstance(connection.id);
  }

  return toPublicConnection(updated);
}

export async function deleteInstance(id) {
  const connection = await loadConnection(id);
  const data = connection.providerSpecificData || {};
  const containerName = data.containerName || containerNameFor(connection.id);
  const docker = getDocker();

  await docker.removeContainer(containerName).catch(() => {});
  await docker.removeVolume(volumeNameFor(connection.id)).catch(() => {});
  await deleteProviderConnection(connection.id);
  if (data.baseUrl) clearInputImagesCache(data.baseUrl);
  return { ok: true };
}

export async function startInstance(id) {
  const connection = await loadConnection(id);
  const data = connection.providerSpecificData || {};
  const containerName = data.containerName || containerNameFor(connection.id);
  const { docker } = await ensureDocker();

  await repairVolumeOwnership(docker, {
    volumeName: volumeNameFor(connection.id),
    image: data.image || DEFAULT_CONFIG.image,
  });

  const result = await docker.startContainer(containerName);
  if (!result.ok) {
    throw httpError(502, `docker start thất bại: ${(result.stderr || result.stdout || "").trim().slice(-400)}`);
  }

  const baseUrl = data.baseUrl || baseUrlFor(data.hostPort);
  const healthy = baseUrl ? await waitForHealth(baseUrl) : false;
  return updateProviderConnection(connection.id, {
    isActive: true,
    testStatus: healthy ? "active" : "error",
    lastError: healthy ? null : "Container started but /health did not respond.",
    lastErrorAt: healthy ? null : new Date().toISOString(),
    errorCode: healthy ? null : "UNHEALTHY",
    providerSpecificData: { ...data, lastContainerState: healthy ? "running" : "unhealthy" },
  });
}

export async function stopInstance(id) {
  const connection = await loadConnection(id);
  const data = connection.providerSpecificData || {};
  const containerName = data.containerName || containerNameFor(connection.id);
  const docker = getDocker();

  const result = await docker.stopContainer(containerName);
  if (!result.ok) {
    throw httpError(502, `docker stop thất bại: ${(result.stderr || result.stdout || "").trim().slice(-400)}`);
  }
  return updateProviderConnection(connection.id, {
    isActive: false,
    providerSpecificData: { ...data, lastContainerState: "exited" },
  });
}

export async function restartInstance(id) {
  const connection = await loadConnection(id);
  const data = connection.providerSpecificData || {};
  const containerName = data.containerName || containerNameFor(connection.id);
  const { docker } = await ensureDocker();

  await repairVolumeOwnership(docker, {
    volumeName: volumeNameFor(connection.id),
    image: data.image || DEFAULT_CONFIG.image,
  });

  const result = await docker.restartContainer(containerName);
  if (!result.ok) {
    throw httpError(502, `docker restart thất bại: ${(result.stderr || result.stdout || "").trim().slice(-400)}`);
  }

  const baseUrl = data.baseUrl || baseUrlFor(data.hostPort);
  const healthy = baseUrl ? await waitForHealth(baseUrl) : false;
  const updated = await updateProviderConnection(connection.id, {
    isActive: true,
    testStatus: healthy ? "active" : "error",
    lastError: healthy ? null : "Container restarted but /health did not respond.",
    lastErrorAt: healthy ? null : new Date().toISOString(),
    errorCode: healthy ? null : "UNHEALTHY",
    providerSpecificData: { ...data, lastContainerState: healthy ? "running" : "unhealthy" },
  });
  if (baseUrl) clearInputImagesCache(baseUrl);
  return updated;
}

export async function getInstanceLogs(id, tail = 200) {
  const connection = await loadConnection(id);
  const data = connection.providerSpecificData || {};
  const containerName = data.containerName || containerNameFor(connection.id);
  const docker = getDocker();
  return docker.logs(containerName, tail);
}

export async function cleanupOrphans() {
  const { docker } = await ensureDocker();
  const listed = await docker.listManaged();
  if (!listed.ok) {
    throw httpError(502, listed.error || "docker ps failed");
  }

  const connections = await getProviderConnections({ provider: PROVIDER_ID });
  const known = new Set(connections.map((connection) => connection.id));
  const removed = [];

  for (const row of listed.containers) {
    const labels = parseLabels(row.Labels);
    const connectionId = labels[LABEL_CONNECTION] || "";
    if (connectionId && known.has(connectionId)) continue;
    const name = row.Names || "";
    if (!name) continue;
    await docker.removeContainer(name).catch(() => {});
    if (connectionId) await docker.removeVolume(volumeNameFor(connectionId)).catch(() => {});
    removed.push(name);
  }

  return { removed };
}

export async function testConnection(id, { deep = false, model = "" } = {}) {
  const connection = await loadConnection(id);
  const result = await testInstance(connection, { deep, model });

  if (result.ok) {
    await updateProviderConnection(connection.id, {
      testStatus: "active",
      lastError: null,
      lastErrorAt: null,
      errorCode: null,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        lastHealthAt: new Date().toISOString(),
        lastHealthCode: 200,
        lastContainerLog: null,
      },
    });
  } else {
    const containerLog = await readContainerErrorLine(connection);
    const detail = containerLog ? `${result.message} · container: ${containerLog}` : result.message;
    await updateProviderConnection(connection.id, {
      testStatus: "error",
      lastError: detail || "Test failed",
      lastErrorAt: new Date().toISOString(),
      errorCode: String(result.httpStatus || result.code || "ERROR"),
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        lastContainerLog: containerLog || null,
      },
    });
    if (containerLog) result.containerLog = containerLog;
  }

  return result;
}

const LOG_TAIL_LINES = 60;

async function readContainerErrorLine(connection) {
  const containerName = connection?.providerSpecificData?.containerName;
  if (!containerName) return "";
  try {
    const logs = await getDocker().logs(containerName, LOG_TAIL_LINES);
    return logs?.ok ? pickContainerErrorLine(logs.text) : "";
  } catch {
    return "";
  }
}

export async function getInstance(id) {
  const connection = await loadConnection(id);
  const data = connection.providerSpecificData || {};
  const docker = getDocker();
  const status = await docker.detect();
  let container = null;
  if (status.cli && status.daemon && data.containerName) {
    container = await docker.inspect(data.containerName);
  }
  return {
    ...toPublicConnection(connection),
    container: container
      ? {
          exists: true,
          state: container?.State?.Status || "unknown",
          running: container?.State?.Running === true,
        }
      : { exists: false, state: status.daemon ? "missing" : "docker-off", running: false },
  };
}
