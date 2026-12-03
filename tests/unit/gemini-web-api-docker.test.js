import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createDocker } from "@/lib/geminiWebApi/docker";
import { buildRunArgs, baseUrlFor, containerNameFor, volumeNameFor } from "@/lib/geminiWebApi/containerSpec";

function fakeSpawn(handler) {
  return (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => handler({ command, args, child }));
    return child;
  };
}

function respond(child, { stdout = "", stderr = "", code = 0 }) {
  if (stdout) child.stdout.emit("data", Buffer.from(stdout));
  if (stderr) child.stderr.emit("data", Buffer.from(stderr));
  child.emit("close", code);
}

describe("gemini-web-api docker args", () => {
  it("builds a host-only run command with labels, limits and env-file", () => {
    const args = buildRunArgs({
      connectionId: "11111111-2222-3333-4444-555555555555",
      containerName: "ur-gwa-111111112222",
      volumeName: "ur-gwa-111111112222",
      hostPort: 41001,
      image: "ghcr.io/example/image:latest",
      cpus: 1.5,
      memoryMB: 2048,
      envFile: "/data/gemini-web-api/ur-gwa-111111112222.env",
    });

    expect(args).toContain("--name");
    expect(args).toContain("ur-gwa-111111112222");
    expect(args).toContain("--label");
    expect(args).toContain("com.ultrarouter.provider=gemini-web-api");
    expect(args).toContain("127.0.0.1:41001:4981");
    expect(args).toContain("ur-gwa-111111112222:/home/appuser/.cookies");
    expect(args).toContain("--env-file");
    expect(args).toContain("--cpus");
    expect(args).toContain("1.5");
    expect(args).toContain("2048m");
    expect(args.at(-1)).toBe("ghcr.io/example/image:latest");
  });

  it("derives safe container names and base urls", () => {
    expect(containerNameFor("abcdef12-3456-7890")).toBe("ur-gwa-abcdef123456");
    expect(containerNameFor("bad name!!")).toBe("ur-gwa-badname");
    expect(volumeNameFor("abcdef12-3456-7890")).toBe("ur-gwa-abcdef123456");
    expect(baseUrlFor(41001)).toBe("http://127.0.0.1:41001/openai/v1");
  });
});

describe("gemini-web-api docker wrapper", () => {
  it("detects CLI and daemon", async () => {
    const docker = createDocker({
      spawnImpl: fakeSpawn(({ args, child }) => {
        if (args[0] === "--version") respond(child, { stdout: "Docker version 29.1.3\n" });
        else respond(child, { stdout: "29.1.3\n" });
      }),
    });
    const status = await docker.detect();
    expect(status.cli).toBe(true);
    expect(status.daemon).toBe(true);
    expect(status.serverVersion).toBe("29.1.3");
  });

  it("reports a missing CLI", async () => {
    const docker = createDocker({
      spawnImpl: fakeSpawn(({ child }) => respond(child, { stderr: "not found", code: 1 })),
    });
    const status = await docker.detect();
    expect(status.cli).toBe(false);
    expect(status.daemon).toBe(false);
  });

  it("parses docker ps json lines and ignores junk", async () => {
    const docker = createDocker({
      spawnImpl: fakeSpawn(({ child }) =>
        respond(child, {
          stdout:
            '{"Names":"ur-gwa-a","State":"running","Status":"Up","Ports":"127.0.0.1:41001->4981/tcp","Labels":"com.ultrarouter.provider=gemini-web-api,com.ultrarouter.connection=c1"}\nnot-json\n',
        })
      ),
    });
    const listed = await docker.listManaged();
    expect(listed.ok).toBe(true);
    expect(listed.containers).toHaveLength(1);
    expect(listed.containers[0].Names).toBe("ur-gwa-a");
  });

  it("prefixes run with -d and appends the name to update", async () => {
    const calls = [];
    const docker = createDocker({
      spawnImpl: fakeSpawn(({ args, child }) => {
        calls.push(args);
        respond(child, { stdout: "ok" });
      }),
    });
    await docker.runContainer(["--name", "x", "img"]);
    await docker.updateContainer("x", ["--cpus", "2"]);
    expect(calls[0]).toEqual(["run", "-d", "--name", "x", "img"]);
    expect(calls[1]).toEqual(["update", "--cpus", "2", "x"]);
  });

  it("re-owns a cookie volume with a one-shot root helper", async () => {
    const calls = [];
    const docker = createDocker({
      spawnImpl: fakeSpawn(({ args, child }) => {
        calls.push(args);
        respond(child, { stdout: "" });
      }),
    });
    const result = await docker.chownVolume("ur-gwa-abcdef123456", {
      image: "ghcr.io/example/image:latest",
    });

    expect(result).toMatchObject({ ok: true, stdout: "", stderr: "" });
    expect(calls[0]).toEqual([
      "run", "--rm",
      "-u", "0",
      "--entrypoint", "/bin/sh",
      "-v", "ur-gwa-abcdef123456:/target",
      "ghcr.io/example/image:latest",
      "-c", "chown -R 100:101 /target && chmod 700 /target",
    ]);
    // The helper only touches paths, so a cookie can never leak into argv.
    expect(calls[0].join(" ")).not.toContain("__Secure-1PSID");
  });

  it("accepts an explicit uid/gid and reports helper failures", async () => {
    const calls = [];
    const docker = createDocker({
      spawnImpl: fakeSpawn(({ args, child }) => {
        calls.push(args);
        respond(child, { stderr: "read-only file system", code: 1 });
      }),
    });
    const result = await docker.chownVolume("vol", {
      image: "img",
      uid: 1000,
      gid: 1000,
    });

    expect(calls[0].at(-1)).toBe("chown -R 1000:1000 /target && chmod 700 /target");
    expect(result).toMatchObject({ ok: false, stderr: "read-only file system" });
  });

  it("returns a download link instead of installing on non-Linux", async () => {
    const docker = createDocker({ spawnImpl: fakeSpawn(({ child }) => respond(child)) });
    const result = await docker.installLinux({ dryRun: true });
    if (process.platform === "linux") {
      expect(result).toMatchObject({ ok: true, supported: true, dryRun: true });
      expect(result.command).toContain("get.docker.com");
    } else {
      expect(result).toMatchObject({ ok: false, supported: false });
      expect(result.url).toContain("docker.com");
    }
  });
});
