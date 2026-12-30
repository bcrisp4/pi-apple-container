import { describe, expect, it, vi } from "vitest";
import { SandboxManager, buildExecArgs, buildRunArgs, type ContainerPort, type ContainerResult } from "../src/container.ts";
import { guestPath, type Mount } from "../src/mounts.ts";

const workspace: Mount = {
  hostPath: "/work" as Mount["hostPath"],
  guestPath: guestPath("/workspace"),
  mode: "rw",
};

function result(exitCode = 0): ContainerResult {
  return { exitCode, stdout: new Uint8Array(), stderr: new Uint8Array() };
}

function fakePort(implementation?: (argv: readonly string[]) => Promise<ContainerResult>) {
  const calls: string[][] = [];
  const port: ContainerPort = {
    run: vi.fn(async (argv: readonly string[]) => {
      calls.push([...argv]);
      return implementation?.(argv) ?? result();
    }),
  };
  return { port, calls };
}

describe("SandboxManager", () => {
  it("builds a minimal VM invocation without host environment forwarding", () => {
    expect(buildRunArgs({ name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts: [workspace] })).toEqual([
      "run", "-d", "--init", "--name", "pi-sandbox-test", "--cpus", "4", "--memory", "4g",
      "--mount", "type=bind,source=/work,target=/workspace", "ubuntu:26.04", "sleep", "infinity",
    ]);
  });

  it("rejects option injection through image and resource values", () => {
    const base = { name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts: [workspace] };
    expect(() => buildRunArgs({ ...base, image: "--ssh" })).toThrow(/image/i);
    expect(() => buildRunArgs({ ...base, memory: "--ssh" })).toThrow(/memory/i);
  });

  it("enables exec stdin for binary file writes", () => {
    expect(buildExecArgs("pi-sandbox-test", ["cat"], { input: new Uint8Array([1]) })).toEqual([
      "exec", "-i", "pi-sandbox-test", "cat",
    ]);
  });

  it("coalesces concurrent starts and shuts down idempotently", async () => {
    const { port, calls } = fakePort();
    const manager = new SandboxManager({ name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts: [workspace], port });
    const names = await Promise.all([manager.ensureRunning(), manager.ensureRunning(), manager.ensureRunning()]);
    expect(names).toEqual(["pi-sandbox-test", "pi-sandbox-test", "pi-sandbox-test"]);
    expect(calls.filter((args) => args[0] === "run")).toHaveLength(1);
    await manager.shutdown();
    await manager.shutdown();
    expect(calls.filter((args) => args[0] === "rm")).toHaveLength(1);
    expect(manager.getState()).toBe("IDLE");
  });

  it("cleans up a partial container and fails closed after startup failure", async () => {
    const { port, calls } = fakePort(async (argv) => argv[0] === "run" ? result(1) : result());
    const manager = new SandboxManager({ name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts: [workspace], port });
    await expect(manager.ensureRunning()).rejects.toThrow(/sandbox/i);
    expect(manager.getState()).toBe("IDLE");
    expect(calls.some((args) => args[0] === "rm")).toBe(true);
    await expect(manager.exec(["/bin/true"])).rejects.toThrow();
  });

  it("points to the local image build task when default image startup fails", async () => {
    const { port } = fakePort(async () => result(1));
    const manager = new SandboxManager({ name: "pi-sandbox-test", image: "pi-sandbox:latest", cpus: 4, memory: "4g", mounts: [workspace], port });
    await expect(manager.ensureRunning()).rejects.toThrow(/just build-image/);
  });

  it("omits the local image build hint for custom images", async () => {
    const { port } = fakePort(async () => result(1));
    const manager = new SandboxManager({ name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts: [workspace], port });
    await expect(manager.ensureRunning()).rejects.not.toThrow(/just build-image/);
  });

  it("can restart after shutdown during a failed start", async () => {
    let resolveStart: ((value: ContainerResult) => void) | undefined;
    let failFirstStart = true;
    const { port } = fakePort((argv) => {
      if (argv[0] === "run" && failFirstStart) {
        failFirstStart = false;
        return new Promise<ContainerResult>((resolve) => {
          resolveStart = resolve;
        });
      }
      return Promise.resolve(result());
    });
    const manager = new SandboxManager({ name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts: [workspace], port });
    const starting = manager.ensureRunning();
    const stopping = manager.shutdown();
    resolveStart?.(result(1));
    await expect(starting).rejects.toThrow();
    await stopping;
    await manager.ensureRunning();
    await manager.shutdown();
    expect(manager.getState()).toBe("IDLE");
  });

  it("returns normal guest failures but rejects a killed sandbox", async () => {
    const runningInspection = JSON.stringify([{ status: { state: "running" } }]);
    const { port } = fakePort(async (argv) => {
      if (argv[0] === "exec") return { ...result(1), stderr: new TextEncoder().encode("guest failed") };
      if (argv[0] === "inspect") return { ...result(), stdout: new TextEncoder().encode(runningInspection) };
      return result();
    });
    const manager = new SandboxManager({ name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts: [workspace], port });
    await expect(manager.exec(["/bin/false"])).resolves.toMatchObject({ exitCode: 1 });
  });

  it("fails closed and cleans up when the container is no longer running", async () => {
    const { port, calls } = fakePort(async (argv) => {
      if (argv[0] === "exec" || argv[0] === "inspect") return result(1);
      if (argv[0] === "rm") return { ...result(1), stderr: new TextEncoder().encode("notFound: container not found") };
      return result();
    });
    const manager = new SandboxManager({ name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts: [workspace], port });
    await manager.ensureRunning();
    await expect(manager.exec(["/bin/true"])).rejects.toThrow(/not running/i);
    expect(manager.getState()).toBe("IDLE");
    expect(calls.some((args) => args[0] === "rm")).toBe(true);
  });

  it("does not execute a command when the sandbox cannot start", async () => {
    const { port, calls } = fakePort(async () => { throw new Error("container unavailable"); });
    const manager = new SandboxManager({ name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts: [workspace], port });
    await expect(manager.exec(["/bin/true"])).rejects.toThrow(/container unavailable|sandbox/i);
    expect(calls.filter((args) => args[0] === "exec")).toHaveLength(0);
  });
});
