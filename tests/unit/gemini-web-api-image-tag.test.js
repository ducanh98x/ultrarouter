// An instance can pin a Docker image (for example the tag produced by
// "Build from source"). Changing that image must recreate the container with
// the new tag, while an update that leaves the image alone must not.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GEMINI_WEB_API_DEFAULT_IMAGE } from "@/shared/constants/geminiWebApi.js";

const DEFAULT_IMAGE = GEMINI_WEB_API_DEFAULT_IMAGE;
const BUILT_IMAGE = "ultrarouter/gemini-web-to-api:local-202612020101";

const mocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  createProviderConnection: vi.fn(),
  deleteProviderConnection: vi.fn(),
  getProxyPoolById: vi.fn(),
  getSettings: vi.fn(),
}));

vi.mock("@/lib/localDb", () => mocks);

vi.mock("@/lib/dataDir.js", () => ({
  DATA_DIR: `${process.env.TEMP || process.env.TMPDIR || "/tmp"}/ultrarouter-test-image-tag`,
}));

const healthMocks = vi.hoisted(() => ({
  clearInputImagesCache: vi.fn(),
}));

vi.mock("@/lib/geminiWebApi/health", () => ({
  checkHealth: vi.fn(async () => ({ ok: true })),
  fetchModels: vi.fn(async () => ({ ok: true, models: [{ id: "gemini-auto" }] })),
  testInstance: vi.fn(),
  clearInputImagesCache: healthMocks.clearInputImagesCache,
}));

const { __setDockerForTests, createInstance, updateInstance } = await import(
  "@/lib/geminiWebApi/instances"
);

function baseConnection() {
  return {
    id: "abcdef12-3456-7890",
    provider: "gemini-web-api",
    authType: "cookie",
    name: "Gemini #1",
    apiKey: "__Secure-1PSID=abc; __Secure-1PSIDTS=def",
    isActive: true,
    providerSpecificData: {
      containerName: "ur-gwa-abcdef123456",
      hostPort: 41001,
      baseUrl: "http://127.0.0.1:41001/openai/v1",
      image: DEFAULT_IMAGE,
      cpus: 1,
      memoryMB: 512,
      refreshInterval: 1440,
      authUser: "",
      proxyPoolId: null,
    },
  };
}

let connection;
let docker;

beforeEach(() => {
  vi.clearAllMocks();
  connection = baseConnection();

  mocks.getProviderConnectionById.mockImplementation(async (id) =>
    id === connection.id ? connection : null
  );
  mocks.getProviderConnections.mockResolvedValue([connection]);
  mocks.getSettings.mockResolvedValue({});
  mocks.updateProviderConnection.mockImplementation(async (id, patch) => {
    const providerSpecificData = patch.providerSpecificData
      ? { ...connection.providerSpecificData, ...patch.providerSpecificData }
      : connection.providerSpecificData;
    connection = { ...connection, ...patch, providerSpecificData, id };
    return connection;
  });

  docker = {
    detect: vi.fn(async () => ({ cli: true, daemon: true })),
    imagePresent: vi.fn(async () => true),
    pull: vi.fn(async () => ({ ok: true })),
    runContainer: vi.fn(async () => ({ ok: true, stdout: "container-id" })),
    chownVolume: vi.fn(async () => ({ ok: true, stdout: "", stderr: "" })),
    stopContainer: vi.fn(async () => ({ ok: true })),
    removeContainer: vi.fn(async () => ({ ok: true })),
    removeVolume: vi.fn(async () => ({ ok: true })),
    updateContainer: vi.fn(async () => ({ ok: true })),
  };
  __setDockerForTests(docker);
});

afterEach(() => {
  __setDockerForTests(null);
});

describe("gemini-web-api instance image tag", () => {
  it("recreates the container with a newly pinned image tag", async () => {
    const result = await updateInstance(connection.id, { image: BUILT_IMAGE });

    expect(docker.imagePresent).toHaveBeenCalledWith(BUILT_IMAGE);
    expect(docker.stopContainer).toHaveBeenCalledWith("ur-gwa-abcdef123456");
    expect(docker.removeContainer).toHaveBeenCalledWith("ur-gwa-abcdef123456");
    expect(docker.runContainer).toHaveBeenCalledTimes(1);

    const runArgs = docker.runContainer.mock.calls[0][0];
    expect(runArgs.at(-1)).toBe(BUILT_IMAGE);

    const patch = mocks.updateProviderConnection.mock.calls.at(-1)[1];
    expect(patch.providerSpecificData.image).toBe(BUILT_IMAGE);
    expect(result.image).toBe(BUILT_IMAGE);

    // The recreated container keeps the same origin, so the cached
    // `inputImages` capability must be dropped or an old image's verdict
    // sticks for five minutes.
    expect(healthMocks.clearInputImagesCache).toHaveBeenCalledWith(
      "http://127.0.0.1:41001/openai/v1"
    );
  });

  it("does not recreate when the update leaves the image unchanged", async () => {
    await updateInstance(connection.id, { cpus: 2 });

    expect(docker.removeContainer).not.toHaveBeenCalled();
    expect(docker.runContainer).not.toHaveBeenCalled();
    expect(docker.updateContainer).toHaveBeenCalledWith(
      "ur-gwa-abcdef123456",
      ["--cpus", "2", "--memory", "512m", "--memory-swap", "512m"]
    );
    expect(connection.providerSpecificData.image).toBe(DEFAULT_IMAGE);
  });

  it("does not recreate when the pinned image is the current image", async () => {
    await updateInstance(connection.id, { image: DEFAULT_IMAGE });

    expect(docker.removeContainer).not.toHaveBeenCalled();
    expect(docker.runContainer).not.toHaveBeenCalled();
  });

  it("does not recreate when the image is empty", async () => {
    await updateInstance(connection.id, { image: "" });

    expect(docker.removeContainer).not.toHaveBeenCalled();
    expect(docker.runContainer).not.toHaveBeenCalled();
    expect(connection.providerSpecificData.image).toBe(DEFAULT_IMAGE);
  });

  it("does not recreate when the image is only whitespace", async () => {
    await updateInstance(connection.id, { image: "   " });

    expect(docker.removeContainer).not.toHaveBeenCalled();
    expect(docker.runContainer).not.toHaveBeenCalled();
    expect(connection.providerSpecificData.image).toBe(DEFAULT_IMAGE);
  });

  it("asks the user to build when a local media image is missing", async () => {
    docker.imagePresent.mockResolvedValue(false);

    await expect(
      updateInstance(connection.id, { image: BUILT_IMAGE })
    ).rejects.toThrow(/Build from source/i);

    expect(docker.pull).not.toHaveBeenCalled();
    expect(docker.runContainer).not.toHaveBeenCalled();
  });
});

// Docker creates a named volume root-owned, so the appuser inside the
// container cannot write `.cookies/pushed-session.json` until the router
// repairs ownership.
describe("gemini-web-api cookie volume ownership", () => {
  it("repairs the volume before the first container start", async () => {
    mocks.getProviderConnections.mockResolvedValue([]);
    mocks.createProviderConnection.mockImplementation(async (payload) => ({
      id: "abcdef12-3456-7890",
      provider: "gemini-web-api",
      authType: "cookie",
      name: payload.name,
      apiKey: payload.apiKey,
      isActive: true,
      testStatus: "unknown",
      providerSpecificData: { ...payload.providerSpecificData },
    }));

    await createInstance({ cookie: "__Secure-1PSID=abc; __Secure-1PSIDTS=def" });

    expect(docker.chownVolume).toHaveBeenCalledWith("ur-gwa-abcdef123456", {
      image: DEFAULT_IMAGE,
    });
    expect(docker.chownVolume.mock.invocationCallOrder[0]).toBeLessThan(
      docker.runContainer.mock.invocationCallOrder[0]
    );
    expect(docker.runContainer.mock.calls[0][0]).toContain(
      "ur-gwa-abcdef123456:/home/appuser/.cookies"
    );
  });

  it("repairs the volume before recreating the container", async () => {
    await updateInstance(connection.id, {
      cookie: "__Secure-1PSID=abc2; __Secure-1PSIDTS=def2",
    });

    expect(docker.chownVolume).toHaveBeenCalledWith("ur-gwa-abcdef123456", {
      image: DEFAULT_IMAGE,
    });
    expect(docker.chownVolume.mock.invocationCallOrder[0]).toBeLessThan(
      docker.runContainer.mock.invocationCallOrder[0]
    );
    expect(docker.runContainer).toHaveBeenCalledTimes(1);
  });

  it("still starts the container when the ownership repair fails", async () => {
    docker.chownVolume.mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "read-only file system",
    });

    await expect(
      updateInstance(connection.id, { refreshInterval: 30 })
    ).resolves.toBeTruthy();

    expect(docker.chownVolume).toHaveBeenCalledTimes(1);
    expect(docker.runContainer).toHaveBeenCalledTimes(1);
  });

  it("still starts the container when the repair throws", async () => {
    docker.chownVolume.mockRejectedValue(new Error("docker unavailable"));

    await expect(
      updateInstance(connection.id, { refreshInterval: 30 })
    ).resolves.toBeTruthy();

    expect(docker.runContainer).toHaveBeenCalledTimes(1);
  });
});
