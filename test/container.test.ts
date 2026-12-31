import { describe, expect, it, vi } from "vitest";
import {
  SandboxManager,
  buildExecArgs,
  buildRunArgs,
  type ContainerPort,
  type ContainerResult,
} from "../src/container.ts";
import { guestPath, type CanonicalHostDir, type Mount } from "../src/mounts.ts";

const workspace: Mount = {
  hostPath: "/work" as Mount["hostPath"],
  guestPath: guestPath("/workspace"),
  mode: "rw",
};

const extra: Mount = {
  hostPath: "/extra" as CanonicalHostDir,
  guestPath: guestPath("/mnt/extra"),
  mode: "ro",
};

function mountArgs(argv: readonly string[]): string[] {
  return argv.filter((arg) => arg.startsWith("type=bind,source="));
}

function managerOptions(port: ContainerPort, mounts: readonly Mount[] = [workspace]) {
  return { name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts, port };
}

function result(exitCode = 0): ContainerResult {
  return { exitCode, stdout: new Uint8Array(), stderr: new Uint8Array() };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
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
    expect(
      buildRunArgs({ name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts: [workspace] }),
    ).toEqual([
      "run",
      "-d",
      "--init",
      "--name",
      "pi-sandbox-test",
      "--cpus",
      "4",
      "--memory",
      "4g",
      "--mount",
      "type=bind,source=/work,target=/workspace",
      "ubuntu:26.04",
      "sleep",
      "infinity",
    ]);
  });

  it("rejects option injection through image and resource values", () => {
    const base = { name: "pi-sandbox-test", image: "ubuntu:26.04", cpus: 4, memory: "4g", mounts: [workspace] };
    expect(() => buildRunArgs({ ...base, image: "--ssh" })).toThrow(/image/i);
    expect(() => buildRunArgs({ ...base, memory: "--ssh" })).toThrow(/memory/i);
  });

  it("enables exec stdin for binary file writes", () => {
    expect(buildExecArgs("pi-sandbox-test", ["cat"], { input: new Uint8Array([1]) })).toEqual([
      "exec",
      "-i",
      "pi-sandbox-test",
      "cat",
    ]);
  });

  it("coalesces concurrent starts and shuts down idempotently", async () => {
    const { port, calls } = fakePort();
    const manager = new SandboxManager({
      name: "pi-sandbox-test",
      image: "ubuntu:26.04",
      cpus: 4,
      memory: "4g",
      mounts: [workspace],
      port,
    });
    const names = await Promise.all([manager.ensureRunning(), manager.ensureRunning(), manager.ensureRunning()]);
    expect(names).toEqual(["pi-sandbox-test", "pi-sandbox-test", "pi-sandbox-test"]);
    expect(calls.filter((args) => args[0] === "run")).toHaveLength(1);
    await manager.shutdown();
    await manager.shutdown();
    expect(calls.filter((args) => args[0] === "rm")).toHaveLength(1);
    expect(manager.getState()).toBe("IDLE");
  });

  it("cleans up a partial container and fails closed after startup failure", async () => {
    const { port, calls } = fakePort(async (argv) => (argv[0] === "run" ? result(1) : result()));
    const manager = new SandboxManager({
      name: "pi-sandbox-test",
      image: "ubuntu:26.04",
      cpus: 4,
      memory: "4g",
      mounts: [workspace],
      port,
    });
    await expect(manager.ensureRunning()).rejects.toThrow(/sandbox/i);
    expect(manager.getState()).toBe("IDLE");
    expect(calls.some((args) => args[0] === "rm")).toBe(true);
    await expect(manager.exec(["/bin/true"])).rejects.toThrow();
  });

  it.each([
    "device busy",
    "service not found",
    "notFound: container not found",
    "container not found: other",
    "container not found: pi-sandbox-test-2",
    'Error: notFound: "container with ID other not found"',
  ])("blocks startup until shutdown confirms cleanup after %s", async (failure) => {
    let partialVm = false;
    let busy = true;
    const { port } = fakePort(async ([command]) => {
      if (command === "run") {
        partialVm = true;
        return result(1);
      }
      if (command === "rm") {
        if (busy) return { ...result(1), stderr: Buffer.from(failure) };
        partialVm = false;
      }
      return result();
    });
    const manager = new SandboxManager(managerOptions(port));
    await expect(manager.ensureRunning()).rejects.toThrow(/startup failed/);
    expect(manager.getState()).toBe("STOPPING");
    await expect(manager.exec(["true"])).rejects.toThrow(/cleanup/i);
    busy = false;
    await manager.shutdown();
    expect(partialVm).toBe(false);
    expect(manager.getState()).toBe("IDLE");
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
    const manager = new SandboxManager({
      name: "pi-sandbox-test",
      image: "ubuntu:26.04",
      cpus: 4,
      memory: "4g",
      mounts: [workspace],
      port,
    });
    const starting = manager.ensureRunning();
    const stopping = manager.shutdown();
    resolveStart?.(result(1));
    await expect(starting).rejects.toThrow();
    await stopping;
    await manager.ensureRunning();
    await manager.shutdown();
    expect(manager.getState()).toBe("IDLE");
  });

  it.each(["aborted", "timeout:2"])("preserves the running VM on %s", async (reason) => {
    const { port } = fakePort(async ([command]) => {
      if (command === "exec") throw new Error(reason);
      return result();
    });
    const manager = new SandboxManager(managerOptions(port));
    await expect(manager.exec(["sleep", "30"])).rejects.toThrow(new Error(reason));
    expect(manager.getState()).toBe("RUNNING");
  });

  it.each([
    [0, '[{"status":{"state":"stopped"}}]'],
    [1, '[{"status":{"state":"running"}}]'],
    [0, "invalid JSON"],
  ] as const)("rejects a failed command without a confirmed running VM (%i, %s)", async (exitCode, stdout) => {
    const { port } = fakePort(async ([command]) => {
      if (command === "exec") return result(1);
      if (command === "inspect") return { ...result(exitCode), stdout: Buffer.from(stdout) };
      return result();
    });
    const manager = new SandboxManager(managerOptions(port));
    await expect(manager.exec(["false"])).rejects.toThrow(/not running/);
    expect(manager.getState()).toBe("IDLE");
  });

  it("returns normal guest failures when the VM is running", async () => {
    const runningInspection = JSON.stringify([{ status: { state: "running" } }]);
    const { port } = fakePort(async (argv) => {
      if (argv[0] === "exec") return { ...result(1), stderr: new TextEncoder().encode("guest failed") };
      if (argv[0] === "inspect") return { ...result(), stdout: new TextEncoder().encode(runningInspection) };
      return result();
    });
    const manager = new SandboxManager({
      name: "pi-sandbox-test",
      image: "ubuntu:26.04",
      cpus: 4,
      memory: "4g",
      mounts: [workspace],
      port,
    });
    await expect(manager.exec(["/bin/false"])).resolves.toMatchObject({ exitCode: 1 });
  });

  it("fails closed and cleans up when the container is no longer running", async () => {
    const { port, calls } = fakePort(async (argv) => {
      if (argv[0] === "exec" || argv[0] === "inspect") return result(1);
      if (argv[0] === "rm")
        return { ...result(1), stderr: new TextEncoder().encode("Error: container not found: pi-sandbox-test") };
      return result();
    });
    const manager = new SandboxManager({
      name: "pi-sandbox-test",
      image: "ubuntu:26.04",
      cpus: 4,
      memory: "4g",
      mounts: [workspace],
      port,
    });
    await manager.ensureRunning();
    await expect(manager.exec(["/bin/true"])).rejects.toThrow(/not running/i);
    expect(manager.getState()).toBe("IDLE");
    expect(calls.some((args) => args[0] === "rm")).toBe(true);
  });

  it("does not execute a command when the sandbox cannot start", async () => {
    const { port, calls } = fakePort(async () => {
      throw new Error("container unavailable");
    });
    const manager = new SandboxManager({
      name: "pi-sandbox-test",
      image: "ubuntu:26.04",
      cpus: 4,
      memory: "4g",
      mounts: [workspace],
      port,
    });
    await expect(manager.exec(["/bin/true"])).rejects.toThrow(/container unavailable|sandbox/i);
    expect(calls.filter((args) => args[0] === "exec")).toHaveLength(0);
  });
});

describe("SandboxManager recreation", () => {
  it("replaces the container with the proposed mounts and commits them on success", async () => {
    const { port, calls } = fakePort();
    const states: string[] = [];
    const manager = new SandboxManager({ ...managerOptions(port), onStateChange: (state) => states.push(state) });
    await manager.ensureRunning();

    await manager.recreate([workspace, extra]);

    expect(manager.getState()).toBe("RUNNING");
    expect(manager.getMounts()).toEqual([workspace, extra]);
    expect(calls.filter((args) => args[0] === "rm")).toHaveLength(1);
    expect(calls.filter((args) => args[0] === "run")).toHaveLength(2);
    expect(mountArgs(calls[2] ?? [])).toEqual([
      "type=bind,source=/work,target=/workspace",
      "type=bind,source=/extra,target=/mnt/extra,readonly",
    ]);
    expect(states).toEqual(["STARTING", "RUNNING", "STOPPING", "IDLE", "STARTING", "RUNNING"]);
  });

  it("reverts to the previous mounts when replacement startup fails", async () => {
    let fail = false;
    const { port, calls } = fakePort(async (argv) => (fail && argv[0] === "run" ? result(1) : result()));
    const manager = new SandboxManager(managerOptions(port, [workspace, extra]));
    await manager.ensureRunning();

    fail = true;
    await expect(manager.recreate([workspace])).rejects.toThrow(/sandbox/i);
    expect(manager.getState()).toBe("IDLE");
    expect(manager.getMounts()).toEqual([workspace, extra]);

    fail = false;
    await manager.ensureRunning();
    const lastRun = calls.filter((args) => args[0] === "run").at(-1) ?? [];
    expect(mountArgs(lastRun)).toEqual([
      "type=bind,source=/work,target=/workspace",
      "type=bind,source=/extra,target=/mnt/extra,readonly",
    ]);
  });

  it("rejects recreation while a start is in flight", async () => {
    const { port } = fakePort();
    const manager = new SandboxManager(managerOptions(port));
    const starting = manager.ensureRunning();
    await expect(manager.recreate([workspace, extra])).rejects.toThrow(/starting/i);
    await starting;
    expect(manager.getMounts()).toEqual([workspace]);
  });

  it("shuts down an idle manager without deleting anything twice", async () => {
    const { port, calls } = fakePort();
    const manager = new SandboxManager(managerOptions(port));
    await manager.shutdown();
    expect(calls).toHaveLength(0);
  });

  it("does not start a replacement when the old container cannot be deleted", async () => {
    const { port, calls } = fakePort(async (argv) =>
      argv[0] === "rm" ? { ...result(1), stderr: new TextEncoder().encode("device busy") } : result(),
    );
    const manager = new SandboxManager(managerOptions(port));
    await manager.ensureRunning();
    await expect(manager.recreate([workspace, extra])).rejects.toThrow(/recreation failed/i);
    // Cleanup could not confirm deletion, so the manager stays STOPPING and tools fail closed.
    expect(manager.getState()).toBe("STOPPING");
    expect(manager.getMounts()).toEqual([workspace]);
    expect(calls.filter((args) => args[0] === "run")).toHaveLength(1);
    await expect(manager.exec(["/bin/true"])).rejects.toThrow(/unavailable/i);
  });

  it("returns to IDLE when the old container is already gone", async () => {
    const { port, calls } = fakePort(async (argv) => {
      if (argv[0] === "rm")
        return {
          ...result(1),
          stderr: new TextEncoder().encode('notFound: "container with ID pi-sandbox-test not found"'),
        };
      return result();
    });
    const manager = new SandboxManager(managerOptions(port));
    await manager.ensureRunning();
    await manager.recreate([workspace, extra]);
    expect(manager.getState()).toBe("RUNNING");
    expect(calls.filter((args) => args[0] === "run")).toHaveLength(2);
  });

  it("cancels the replacement when shutdown arrives during removal", async () => {
    let releaseRemoval: ((value: ContainerResult) => void) | undefined;
    let blockRemoval = false;
    const { port, calls } = fakePort((argv) => {
      if (argv[0] === "rm" && blockRemoval) {
        blockRemoval = false;
        return new Promise<ContainerResult>((resolve) => {
          releaseRemoval = resolve;
        });
      }
      return Promise.resolve(result());
    });
    const manager = new SandboxManager(managerOptions(port));
    await manager.ensureRunning();

    blockRemoval = true;
    const recreation = manager.recreate([workspace, extra]);
    await waitFor(() => releaseRemoval !== undefined);
    const stopping = manager.shutdown();
    releaseRemoval?.(result());

    await expect(recreation).rejects.toThrow(/shutdown/i);
    await stopping;
    expect(manager.getState()).toBe("IDLE");
    expect(manager.getMounts()).toEqual([workspace]);
    expect(calls.filter((args) => args[0] === "rm")).toHaveLength(1);
    expect(calls.filter((args) => args[0] === "run")).toHaveLength(1);
  });

  it("removes the replacement when shutdown arrives during its startup", async () => {
    let releaseReplacement: ((value: ContainerResult) => void) | undefined;
    let runs = 0;
    const { port, calls } = fakePort((argv) => {
      if (argv[0] === "run" && ++runs === 2) {
        return new Promise<ContainerResult>((resolve) => {
          releaseReplacement = resolve;
        });
      }
      return Promise.resolve(result());
    });
    const manager = new SandboxManager(managerOptions(port));
    await manager.ensureRunning();

    const recreation = manager.recreate([workspace, extra]);
    await waitFor(() => releaseReplacement !== undefined);
    const stopping = manager.shutdown();
    releaseReplacement?.(result());

    await expect(recreation).rejects.toThrow(/shutdown/i);
    await stopping;
    expect(manager.getState()).toBe("IDLE");
    expect(calls.filter((args) => args[0] === "rm")).toHaveLength(2);
    expect(manager.getMounts()).toEqual([workspace]);
  });

  it("rejects tool entry while a replacement is starting instead of starting a second container", async () => {
    let releaseReplacement: ((value: ContainerResult) => void) | undefined;
    let runs = 0;
    const { port, calls } = fakePort((argv) => {
      if (argv[0] === "run" && ++runs === 2) {
        return new Promise<ContainerResult>((resolve) => {
          releaseReplacement = resolve;
        });
      }
      return Promise.resolve(result());
    });
    const manager = new SandboxManager(managerOptions(port));
    await manager.ensureRunning();

    const recreation = manager.recreate([workspace, extra]);
    await waitFor(() => releaseReplacement !== undefined);
    await expect(manager.ensureRunning()).rejects.toThrow(/recreated/i);
    await expect(manager.exec(["/bin/true"])).rejects.toThrow(/recreated/i);
    expect(calls.filter((args) => args[0] === "run")).toHaveLength(2);
    expect(calls.filter((args) => args[0] === "rm")).toHaveLength(1);

    releaseReplacement?.(result());
    await recreation;
    expect(manager.getState()).toBe("RUNNING");
    expect(manager.getMounts()).toEqual([workspace, extra]);
  });

  it("keeps shutdown retryable when removing a cancelled replacement fails", async () => {
    let releaseReplacement: ((value: ContainerResult) => void) | undefined;
    let runs = 0;
    let failCleanup = false;
    const { port, calls } = fakePort((argv) => {
      if (argv[0] === "run" && ++runs === 2) {
        return new Promise<ContainerResult>((resolve) => {
          releaseReplacement = resolve;
        });
      }
      if (argv[0] === "rm" && failCleanup) {
        failCleanup = false;
        return Promise.resolve({ ...result(1), stderr: new TextEncoder().encode("device busy") });
      }
      return Promise.resolve(result());
    });
    const manager = new SandboxManager(managerOptions(port));
    await manager.ensureRunning();

    const recreation = manager.recreate([workspace, extra]);
    await waitFor(() => releaseReplacement !== undefined);
    const stopping = manager.shutdown();
    failCleanup = true;
    releaseReplacement?.(result());

    await expect(recreation).rejects.toThrow(/shutdown/i);
    await expect(stopping).rejects.toThrow(/shutdown failed/i);
    expect(manager.getState()).toBe("STOPPING");
    expect(manager.getMounts()).toEqual([workspace]);

    await manager.shutdown();
    expect(manager.getState()).toBe("IDLE");
    expect(calls.filter((args) => args[0] === "rm")).toHaveLength(3);
  });

  it.each([
    ["/a,b", "/mnt/a,b"],
    ["/a,b/data", "/mnt/data"],
  ])("rejects an invalid mount from %s before stopping the VM", async (source, target) => {
    const { port, calls } = fakePort();
    const manager = new SandboxManager(managerOptions(port));
    await manager.ensureRunning();

    const comma: Mount = { hostPath: source as CanonicalHostDir, guestPath: guestPath(target), mode: "ro" };
    await expect(manager.recreate([workspace, comma])).rejects.toThrow(/comma/i);
    expect(manager.getState()).toBe("RUNNING");
    expect(manager.getMounts()).toEqual([workspace]);
    expect(calls.filter((args) => args[0] === "rm")).toHaveLength(0);
    expect(calls.filter((args) => args[0] === "run")).toHaveLength(1);
  });

  it("refuses recreation while a tool call step is in flight", async () => {
    const { port, calls } = fakePort();
    const manager = new SandboxManager(managerOptions(port));
    await manager.ensureRunning();
    manager.beginStep();
    manager.beginStep();
    manager.endStep();
    await expect(manager.recreate([workspace, extra])).rejects.toThrow(/in progress/i);
    expect(calls.filter((args) => args[0] === "rm")).toHaveLength(0);
    manager.endStep();
    await manager.recreate([workspace, extra]);
    expect(manager.getState()).toBe("RUNNING");
    expect(manager.getMounts()).toEqual([workspace, extra]);
  });
});
