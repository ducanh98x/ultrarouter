import { spawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 60_000;
const LONG_TIMEOUT_MS = 10 * 60_000;
const MAX_BUFFER = 8 * 1024 * 1024;

function runProcess(spawnImpl, command, args, { timeoutMs = DEFAULT_TIMEOUT_MS, onLine = null, env = process.env } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let child;

    try {
      child = spawnImpl(command, args, { windowsHide: true, env });
    } catch (error) {
      resolve({ ok: false, code: -1, stdout, stderr: error?.message || String(error), timedOut });
      return;
    }

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try { child.kill("SIGKILL"); } catch { /* already gone */ }
        }, timeoutMs)
      : null;

    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        ok: code === 0 && !timedOut && !error,
        code: code ?? -1,
        stdout,
        stderr: stderr || error?.message || "",
        timedOut,
      });
    };

    child.stdout?.on("data", (chunk) => {
      const text = chunk.toString();
      stdout = (stdout + text).slice(-MAX_BUFFER);
      onLine?.(text);
    });
    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-MAX_BUFFER);
      onLine?.(text);
    });
    child.on?.("error", (error) => finish(-1, error));
    child.on?.("close", (code) => finish(code));
  });
}

/**
 * Thin wrapper around the Docker CLI. Injected `spawnImpl` keeps the module
 * testable without Docker installed.
 */
export function createDocker({ spawnImpl = spawn } = {}) {
  const run = (args, options) => runProcess(spawnImpl, "docker", args, options);

  async function detect() {
    const platform = process.platform;
    const cli = await run(["--version"], { timeoutMs: 10_000 });
    if (!cli.ok) {
      return {
        cli: false,
        daemon: false,
        platform,
        clientVersion: "",
        serverVersion: "",
        error: (cli.stderr || "Docker CLI not found").trim(),
      };
    }
    const daemon = await run(["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 15_000 });
    return {
      cli: true,
      daemon: daemon.ok,
      platform,
      clientVersion: cli.stdout.trim(),
      serverVersion: daemon.stdout.trim(),
      error: daemon.ok ? null : (daemon.stderr || "Docker daemon is not running").trim(),
    };
  }

  async function imagePresent(ref) {
    if (!ref) return false;
    const result = await run(["image", "inspect", ref, "--format", "{{.Id}}"], { timeoutMs: 15_000 });
    return result.ok && Boolean(result.stdout.trim());
  }

  async function imageDigest(ref) {
    const result = await run(["image", "inspect", ref, "--format", "{{index .RepoDigests 0}}"], { timeoutMs: 15_000 });
    return result.ok ? result.stdout.trim() : "";
  }

  async function pull(ref, onLine) {
    return run(["pull", ref], { timeoutMs: LONG_TIMEOUT_MS, onLine });
  }

  async function build(tag, contextDir, onLine) {
    return run(["build", "-t", tag, contextDir], { timeoutMs: LONG_TIMEOUT_MS, onLine });
  }

  async function listManaged() {
    const result = await run(
      ["ps", "-a", "--filter", "label=com.ultrarouter.provider=gemini-web-api", "--format", "{{json .}}"],
      { timeoutMs: 20_000 }
    );
    if (!result.ok) return { ok: false, containers: [], error: result.stderr };
    const containers = [];
    for (const line of result.stdout.split(/\r?\n/)) {
      const text = line.trim();
      if (!text) continue;
      try {
        containers.push(JSON.parse(text));
      } catch {
        // Ignore malformed lines rather than failing the whole list.
      }
    }
    return { ok: true, containers, error: null };
  }

  async function inspect(name) {
    const result = await run(["inspect", name, "--format", "{{json .}}"], { timeoutMs: 20_000 });
    if (!result.ok) return null;
    try {
      return JSON.parse(result.stdout);
    } catch {
      return null;
    }
  }

  async function runContainer(args) {
    return run(["run", "-d", ...args], { timeoutMs: 120_000 });
  }

  /**
   * Re-own a named volume created by an older image. Docker creates a named
   * volume root-owned, so the container's appuser (100:101) cannot write the
   * rotated session to `.cookies`. A one-shot helper container fixes it.
   * Only paths are passed, never cookie values.
   */
  async function chownVolume(volumeName, { image, uid = 100, gid = 101 } = {}) {
    if (!volumeName) return { ok: false, stdout: "", stderr: "missing volume name" };
    if (!image) return { ok: false, stdout: "", stderr: "missing image reference" };
    const result = await run(
      [
        "run", "--rm",
        "-u", "0",
        "--entrypoint", "/bin/sh",
        "-v", `${volumeName}:/target`,
        image,
        "-c", `chown -R ${uid}:${gid} /target && chmod 700 /target`,
      ],
      { timeoutMs: 120_000 }
    );
    return { ok: result.ok, stdout: result.stdout, stderr: result.stderr };
  }

  async function updateContainer(name, args) {
    return run(["update", ...args, name], { timeoutMs: 30_000 });
  }

  async function removeContainer(name) {
    return run(["rm", "-f", name], { timeoutMs: 30_000 });
  }

  async function removeVolume(name) {
    return run(["volume", "rm", "-f", name], { timeoutMs: 30_000 });
  }

  async function startContainer(name) {
    return run(["start", name], { timeoutMs: 60_000 });
  }

  async function stopContainer(name) {
    return run(["stop", name], { timeoutMs: 60_000 });
  }

  async function restartContainer(name) {
    return run(["restart", name], { timeoutMs: 60_000 });
  }

  async function logs(name, tail = 200) {
    const result = await run(["logs", "--tail", String(tail), name], { timeoutMs: 30_000 });
    return {
      ok: result.ok,
      text: [result.stdout, result.stderr].filter(Boolean).join("\n").trim(),
      error: result.ok ? null : result.stderr,
    };
  }

  async function installLinux({ dryRun = false, onLine } = {}) {
    if (process.platform !== "linux") {
      return {
        ok: false,
        supported: false,
        platform: process.platform,
        url: "https://docs.docker.com/get-docker/",
        message: "Tự động cài Docker chỉ hỗ trợ Linux. Hãy tải Docker Desktop.",
      };
    }

    const command = "curl -fsSL https://get.docker.com | sh";
    if (dryRun) {
      return { ok: true, supported: true, dryRun: true, command };
    }

    const existing = await run(["--version"], { timeoutMs: 10_000 });
    if (existing.ok) {
      return {
        ok: true,
        supported: true,
        alreadyInstalled: true,
        version: existing.stdout.trim(),
        message: "Docker đã được cài.",
      };
    }

    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (uid !== null && uid !== 0) {
      return {
        ok: false,
        supported: true,
        needsRoot: true,
        command: `curl -fsSL https://get.docker.com | sudo sh`,
        message: "Cần quyền root để cài Docker. Chạy: curl -fsSL https://get.docker.com | sudo sh",
      };
    }

    const result = await runProcess(spawnImpl, "sh", ["-c", command], {
      timeoutMs: LONG_TIMEOUT_MS,
      onLine,
    });
    return { ...result, supported: true, command };
  }

  return {
    detect,
    imagePresent,
    imageDigest,
    pull,
    build,
    listManaged,
    inspect,
    runContainer,
    chownVolume,
    updateContainer,
    removeContainer,
    removeVolume,
    startContainer,
    stopContainer,
    restartContainer,
    logs,
    installLinux,
  };
}

export default createDocker;
