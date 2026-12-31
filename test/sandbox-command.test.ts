import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildSystemPrompt,
  normalizeBuildSystemPromptOptions,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js";
import { checkHostLookups } from "./renderer-check.ts";
import { createHarness, fixtureCalls, runCommand } from "./harness.ts";
import type { ContainerResult } from "../src/container.ts";

const io = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock("../src/io.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/io.ts")>();
  return {
    ...actual,
    ContainerCliPort: class {
      run = io.run;
    },
  };
});

const mountRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sandbox-m3-")));
const workspaceDir = path.join(mountRoot, "demo");
const vendorDir = path.join(mountRoot, "vendor");
const otherDir = path.join(mountRoot, "other");
const singleFile = path.join(mountRoot, "file.txt");
fs.mkdirSync(workspaceDir);
fs.mkdirSync(vendorDir);
fs.mkdirSync(otherDir);
fs.writeFileSync(singleFile, "not a directory");

function ok(): ContainerResult {
  return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
}

async function renderPrompt(harness: ReturnType<typeof createHarness>, forceSystemPrompt?: string) {
  const options = normalizeBuildSystemPromptOptions({ cwd: workspaceDir, appendSystemPrompt: "Project instructions" });
  if (forceSystemPrompt !== undefined) options.forceSystemPrompt = forceSystemPrompt;
  const result = await harness.handlers.get("before_agent_start")!(
    {
      systemPrompt: buildSystemPrompt(options),
      systemPromptOptions: options,
    },
    harness.context,
  );
  return result?.systemPrompt ?? buildSystemPrompt(options);
}

function cliCalls(): string[][] {
  return io.run.mock.calls.map(([argv]) => argv as string[]);
}

function runCalls(): string[][] {
  return cliCalls().filter((argv) => argv[0] === "run");
}

beforeEach(() => {
  vi.spyOn(process, "cwd").mockReturnValue(workspaceDir);
  io.run.mockReset();
  io.run.mockResolvedValue(ok());
});

afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(mountRoot, { recursive: true, force: true });
});

it("executes and renders completed tool calls without host file lookups", async () => {
  io.run.mockImplementation(async (argv: readonly string[]) => {
    if (argv[0] === "exec" && argv.includes("cat")) {
      return { ...ok(), stdout: Buffer.from("original") };
    }
    return ok();
  });
  const pi = createHarness();
  await pi.handlers.get("session_start")!({}, pi.context);
  await checkHostLookups(pi);
});

it("cancels startup during mount validation without starting a VM after shutdown", async () => {
  const pi = createHarness();
  const start = pi.handlers.get("session_start")!;
  const pending = start({}, pi.context);
  await pi.handlers.get("session_shutdown")!({}, pi.context);
  await pending;

  expect(runCalls()).toHaveLength(0);
  expect(pi.statuses.at(-1)).toBeUndefined();
  await runCommand(pi, "status");
  expect(pi.notifications.at(-1)?.message).toContain("not active");

  await start({}, pi.context);
  expect(runCalls()).toHaveLength(1);
  expect(pi.statuses.at(-1)).toContain("/workspace");
});

describe("sandbox system prompt", () => {
  it.each([
    ["structured", undefined],
    ["overridden", buildSystemPrompt({ cwd: workspaceDir, customPrompt: "Project instructions" })],
    ["plain text", `Project instructions\nCurrent working directory: ${workspaceDir}`],
    ["without a cwd", "Project instructions"],
  ] as const)("gives the %s prompt only the guest cwd and explains the VM", async (_mode, override) => {
    const harness = createHarness({ "sandbox-mount": vendorDir });
    await harness.handlers.get("session_start")!({}, harness.context);
    const prompt = await renderPrompt(harness, override);
    expect(prompt).not.toContain(workspaceDir);
    expect(prompt).not.toContain(vendorDir);
    expect(prompt).toContain("/mnt/vendor (ro)");
    expect(prompt.match(/<cwd>[\s\S]*?<\/cwd>/g)).toEqual(["<cwd>\n/workspace\n</cwd>"]);
    expect(prompt).toContain("Project instructions");
    expect(prompt).toContain("macOS");
    expect(prompt).toContain("Linux VM");
    expect(prompt).toContain("read-write");
    expect(prompt).toContain("persist");
  });
});

describe("/sandbox status", () => {
  it("reports the container, inspector state, limits, and canonical hosts for all mounts", async () => {
    let state = "running";
    io.run.mockImplementation(async (argv: readonly string[]) => {
      if (argv[0] === "inspect") {
        return { ...ok(), stdout: new TextEncoder().encode(JSON.stringify([{ status: { state } }])) };
      }
      return ok();
    });
    const harness = createHarness({ "sandbox-mount": vendorDir });
    await harness.handlers.get("session_start")?.({}, harness.context);

    await runCommand(harness, "status");
    const report = harness.notifications.at(-1)?.message ?? "";
    expect(report).toContain("State: running");
    expect(report).toContain("Image: ghcr.io/bcrisp4/pi-apple-container:latest");
    expect(report).toContain("CPUs: 4");
    expect(report).toContain("Memory: 4g");
    expect(report).toContain(`${workspaceDir} -> /workspace (rw)`);
    expect(report).toContain(`${vendorDir} -> /mnt/vendor (ro)`);

    state = "stopped";
    await runCommand(harness, "status");
    expect(harness.notifications.at(-1)?.message).toContain("State: stopped");

    io.run.mockRejectedValueOnce(new Error("container-apiserver unavailable"));
    await runCommand(harness, "status");
    expect(harness.notifications.at(-1)?.message).toContain("State: unknown");
  });

  it("reports blocked tools and unconfirmed mounts when a failed replacement survives cleanup", async () => {
    let starts = 0;
    io.run.mockImplementation(async ([command]: readonly string[]) => {
      if (command === "run" && ++starts === 2) return { ...ok(), exitCode: 1 };
      if (command === "rm" && starts === 2) return { ...ok(), exitCode: 1 };
      if (command === "inspect") return { ...ok(), stdout: Buffer.from('[{"status":{"state":"running"}}]') };
      return ok();
    });
    const harness = createHarness();
    await harness.handlers.get("session_start")!({}, harness.context);
    await runCommand(harness, `mount ${vendorDir}`);
    const shell = harness.handlers.get("user_bash")!({}, harness.context).operations;
    await expect(shell.exec("true", workspaceDir, { onData: () => {} })).rejects.toThrow(/cleanup/i);

    await runCommand(harness, "status");
    const report = harness.notifications.at(-1)?.message ?? "";
    expect(report).toContain("State: stopping (tools blocked)");
    expect(report).not.toContain("State: running");
    expect(report).toContain("Committed mounts (unconfirmed for this VM)");
    expect(report).toContain(`${workspaceDir} -> /workspace (rw)`);
    expect(report).not.toContain(vendorDir);
  });

  it("prints usage for unknown and missing subcommands", async () => {
    const harness = createHarness();
    await runCommand(harness, "");
    expect(harness.notifications.at(-1)?.message).toMatch(/Usage: \/sandbox/);
    await runCommand(harness, "bogus");
    expect(harness.notifications.at(-1)?.message).toMatch(/Unknown subcommand/);
    expect(harness.notifications.at(-1)?.type).toBe("error");
  });
});

describe("/sandbox mount and unmount", () => {
  it("recreates the container with the new mount and updates prompt, status, and tool paths", async () => {
    const harness = createHarness();
    await harness.handlers.get("session_start")?.({}, harness.context);

    await runCommand(harness, `mount ${vendorDir}:rw`);

    expect(runCalls()).toHaveLength(2);
    expect(runCalls()[1]).toContain(`type=bind,source=${vendorDir},target=/mnt/vendor`);
    expect(runCalls()[1]?.join(" ")).not.toContain("readonly");
    expect(harness.statuses.at(-1)).toContain("1 extra mount");
    expect(harness.notifications.at(-1)).toMatchObject({ type: "info" });
    expect(harness.notifications.at(-1)?.message).toMatch(/container-local state/i);

    const prompt = await renderPrompt(harness);
    expect(prompt).toContain("<cwd>\n/workspace\n</cwd>");
    expect(prompt).toContain("Extra mount: /mnt/vendor (rw)");

    await runCommand(harness, `mount ${otherDir}`);
    const write = harness.tools.get("write");
    await write?.execute("call", { path: `${otherDir}/new.txt`, content: "hi" }, undefined, undefined, harness.context);
    const execCall =
      cliCalls()
        .filter((argv) => argv[0] === "exec")
        .at(-1) ?? [];
    expect(execCall).toContain("/mnt/other/new.txt");

    const read = harness.tools.get("read");
    await read?.execute("call", { path: `${otherDir}/new.txt` }, undefined, undefined, harness.context);
    const readCall =
      cliCalls()
        .filter((argv) => argv[0] === "exec")
        .at(-1) ?? [];
    expect(readCall).toContain("/mnt/other/new.txt");
  });

  it("leaves the sandbox untouched when validation fails", async () => {
    const harness = createHarness();
    await harness.handlers.get("session_start")?.({}, harness.context);
    const statusBefore = harness.statuses.length;

    await runCommand(harness, "mount /does/not/exist");
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });
    expect(cliCalls().filter((argv) => argv[0] === "rm")).toHaveLength(0);
    expect(runCalls()).toHaveLength(1);
    expect(harness.statuses.length).toBe(statusBefore);

    for (const [target, error] of [
      ["missing", /cannot be resolved/],
      [singleFile, /not a directory/],
      [workspaceDir, /Duplicate mount/],
    ] as const) {
      const link = path.join(mountRoot, `link-${path.basename(target)}`);
      fs.symlinkSync(target, link);
      await runCommand(harness, `mount ${link}`);
      expect(harness.notifications.at(-1)?.message).toMatch(error);
    }
    expect(harness.statuses.length).toBe(statusBefore);
    expect(cliCalls().filter((argv) => argv[0] === "rm")).toHaveLength(0);

    await runCommand(harness, `mount ${singleFile}`);
    expect(harness.notifications.at(-1)?.message).toMatch(/not a directory/i);
    expect(runCalls()).toHaveLength(1);

    await runCommand(harness, `${vendorDir}`);
    expect(harness.notifications.at(-1)?.message).toMatch(/Unknown subcommand/);
  });

  it("removes an extra mount by guest path or host path", async () => {
    const harness = createHarness({ "sandbox-mount": `${vendorDir},${otherDir}:rw` });
    await harness.handlers.get("session_start")?.({}, harness.context);

    await runCommand(harness, "unmount /mnt/vendor");
    expect(harness.statuses.at(-1)).toContain("1 extra mount");
    const lastRun = runCalls().at(-1)?.join(" ") ?? "";
    expect(lastRun).not.toContain(vendorDir);
    expect(lastRun).toContain(`source=${otherDir}`);

    await runCommand(harness, `unmount ${otherDir}`);
    expect(harness.statuses.at(-1)).not.toContain("extra mount");
    expect(harness.notifications.at(-1)?.message).toMatch(/container-local state/i);
  });

  it("rejects unmounting the workspace or an unknown mount", async () => {
    const harness = createHarness();
    await harness.handlers.get("session_start")?.({}, harness.context);
    await runCommand(harness, "unmount /workspace");
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });
    await runCommand(harness, "unmount /mnt/missing");
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });
    expect(cliCalls().filter((argv) => argv[0] === "rm")).toHaveLength(0);
  });

  it("reverts mounts and reports the error when the replacement fails to start", async () => {
    let failRun = false;
    io.run.mockImplementation(async (argv: readonly string[]) => {
      if (failRun && argv[0] === "run") return { ...ok(), exitCode: 1 };
      return ok();
    });
    const harness = createHarness();
    await harness.handlers.get("session_start")?.({}, harness.context);

    failRun = true;
    await runCommand(harness, `mount ${vendorDir}`);
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });
    expect(harness.statuses.at(-1)).toContain("idle");
    expect(harness.statuses.at(-1)).not.toContain("extra mount");

    // A tool call while IDLE fails closed because startup still fails.
    const read = harness.tools.get("read");
    await expect(read?.execute("call", { path: "file.txt" }, undefined, undefined, harness.context)).rejects.toThrow(
      /sandbox/i,
    );

    failRun = false;
    const prompt = await renderPrompt(harness);
    expect(prompt).not.toContain("Extra mount");
    expect(harness.statuses.at(-1)).toContain("/workspace");
    expect(runCalls().at(-1)?.join(" ")).toContain(`source=${workspaceDir},target=/workspace`);
    expect(runCalls().at(-1)?.join(" ")).not.toContain(vendorDir);
  });

  it("requires a path argument", async () => {
    const harness = createHarness();
    await harness.handlers.get("session_start")?.({}, harness.context);
    await runCommand(harness, "mount");
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });
    expect(runCalls()).toHaveLength(1);
  });
});

describe("/sandbox reset", () => {
  it("recreates the sandbox with the same mounts and notifies the user", async () => {
    const harness = createHarness({ "sandbox-mount": vendorDir });
    await harness.handlers.get("session_start")?.({}, harness.context);

    await runCommand(harness, "reset");

    expect(runCalls()).toHaveLength(2);
    expect(runCalls()[1]).toEqual(runCalls()[0]);
    expect(harness.statuses.at(-1)).toContain("1 extra mount");
    expect(harness.notifications.at(-1)).toMatchObject({ type: "info" });
    expect(harness.notifications.at(-1)?.message).toMatch(/container-local state/i);
  });

  it("rejects recreation when a retained symlink mount now points elsewhere", async () => {
    const one = path.join(mountRoot, "one");
    const two = path.join(mountRoot, "two");
    fs.mkdirSync(one, { recursive: true });
    fs.mkdirSync(two, { recursive: true });
    const link = path.join(mountRoot, "current");
    fs.symlinkSync(one, link);
    const harness = createHarness({ "sandbox-mount": link });
    await harness.handlers.get("session_start")?.({}, harness.context);
    expect(runCalls()[0]?.join(" ")).toContain(`source=${one}`);

    fs.unlinkSync(link);
    fs.symlinkSync(two, link);
    const before = cliCalls().length;
    await runCommand(harness, "reset");
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });
    expect(harness.notifications.at(-1)?.message).toMatch(/changed/i);
    expect(
      cliCalls()
        .slice(before)
        .some((argv) => argv[0] === "rm"),
    ).toBe(false);
  });

  it("keeps retained mounts on their committed canonical paths when adding another", async () => {
    const one = path.join(mountRoot, "keep-one");
    fs.mkdirSync(one, { recursive: true });
    const link = path.join(mountRoot, "alias");
    fs.symlinkSync(one, link);
    const harness = createHarness({ "sandbox-mount": link });
    await harness.handlers.get("session_start")?.({}, harness.context);

    await runCommand(harness, `mount ${vendorDir}`);
    expect(harness.notifications.at(-1)).toMatchObject({ type: "info" });
    expect(runCalls().at(-1)?.join(" ")).toContain(`source=${one}`);
  });
});

describe("/sandbox unmount aliases", () => {
  it("accepts the original spelling of a mount whose canonical path differs", async () => {
    const canonical = fs.realpathSync(mountRoot);
    const linkParent = path.join(os.tmpdir(), `pi-sandbox-link-${process.pid}-${Date.now()}`);
    fs.symlinkSync(mountRoot, linkParent);
    const spelled = path.join(linkParent, "vendor");
    try {
      const harness = createHarness({ "sandbox-mount": spelled });
      await harness.handlers.get("session_start")?.({}, harness.context);
      expect(runCalls()[0]?.join(" ")).toContain(`source=${canonical}/vendor`);

      await runCommand(harness, `unmount ${spelled}`);
      expect(harness.notifications.at(-1)).toMatchObject({ type: "info" });
      expect(harness.statuses.at(-1)).not.toContain("extra mount");
    } finally {
      fs.unlinkSync(linkParent);
    }
  });
});

describe("/sandbox path whitespace", () => {
  it("keeps internal whitespace in a path intact", async () => {
    const twoSpaces = path.join(mountRoot, "a  b");
    fs.mkdirSync(twoSpaces, { recursive: true });
    const harness = createHarness();
    await harness.handlers.get("session_start")?.({}, harness.context);

    await runCommand(harness, `mount ${twoSpaces}`);
    expect(harness.notifications.at(-1)).toMatchObject({ type: "info" });
    expect(runCalls().at(-1)?.join(" ")).toContain(`source=${twoSpaces}`);

    await runCommand(harness, `unmount ${twoSpaces}`);
    expect(harness.notifications.at(-1)).toMatchObject({ type: "info" });
    expect(harness.statuses.at(-1)).not.toContain("extra mount");
  });
});

describe("/sandbox mount path stability", () => {
  it("keeps surviving guest paths when another mount is removed and on reset", async () => {
    const first = path.join(mountRoot, "stable-a", "data");
    const second = path.join(mountRoot, "stable-b", "data");
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    const harness = createHarness({ "sandbox-mount": `${first},${second}` });
    await harness.handlers.get("session_start")?.({}, harness.context);
    expect(runCalls()[0]?.join(" ")).toContain(`source=${second},target=/mnt/data-2`);

    await runCommand(harness, "unmount /mnt/data");
    expect(harness.notifications.at(-1)).toMatchObject({ type: "info" });
    const afterUnmount = runCalls().at(-1)?.join(" ") ?? "";
    expect(afterUnmount).toContain(`source=${second},target=/mnt/data-2`);
    expect(afterUnmount).not.toContain("target=/mnt/data,");

    const prompt = await renderPrompt(harness);
    expect(prompt).toContain("Extra mount: /mnt/data-2 (ro)");

    await runCommand(harness, "reset");
    expect(runCalls().at(-1)?.join(" ")).toContain(`source=${second},target=/mnt/data-2`);
  });
});

describe("/sandbox during an active turn", () => {
  it("rejects unmount followed by a same-basename mount while the agent is streaming", async () => {
    const first = path.join(mountRoot, "turn-one", "data");
    const second = path.join(mountRoot, "turn-two", "data");
    const third = path.join(mountRoot, "turn-three", "data");
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    fs.mkdirSync(third, { recursive: true });
    const harness = createHarness({ "sandbox-mount": `${first},${second}` });
    await harness.handlers.get("session_start")?.({}, harness.context);
    const before = cliCalls().length;
    const beforeStatus = harness.statuses.at(-1);

    harness.setIdle(false);
    await runCommand(harness, "unmount /mnt/data");
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });
    expect(harness.notifications.at(-1)?.message).toMatch(/running/i);
    await runCommand(harness, `mount ${third}:rw`);
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });
    expect(harness.notifications.at(-1)?.message).toMatch(/running/i);
    await runCommand(harness, "reset");
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });

    expect(cliCalls().slice(before)).toEqual([]);
    expect(harness.statuses.at(-1)).toBe(beforeStatus);
    const prompt = await renderPrompt(harness);
    expect(prompt).toContain("Extra mount: /mnt/data (ro)");
    expect(prompt).toContain("Extra mount: /mnt/data-2 (ro)");

    harness.setIdle(true);
    await runCommand(harness, "unmount /mnt/data");
    await runCommand(harness, `mount ${third}:rw`);
    expect(harness.notifications.at(-1)).toMatchObject({ type: "info" });
    expect(runCalls().at(-1)?.join(" ")).toContain(`source=${third},target=/mnt/data `);
    const refreshed = await renderPrompt(harness);
    expect(refreshed).not.toContain("/mnt/data (ro)");
    expect(refreshed).toContain("Extra mount: /mnt/data (rw)");
    expect(refreshed).toContain("Extra mount: /mnt/data-2 (ro)");
  });
});

describe("/sandbox during tool calls", () => {
  it("refuses recreation while a write is in flight and keeps the write on its original mount", async () => {
    const one = path.join(mountRoot, "one");
    const two = path.join(mountRoot, "two");
    const first = path.join(one, "data");
    const second = path.join(two, "data");
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    let releaseMkdir: ((value: ContainerResult) => void) | undefined;
    io.run.mockImplementation((argv: readonly string[]) => {
      const text = (argv as string[]).join(" ");
      if ((argv as string[])[0] === "exec" && text.includes("mkdir -p /mnt/data")) {
        return new Promise<ContainerResult>((resolve) => {
          releaseMkdir = resolve;
        });
      }
      return Promise.resolve(ok());
    });
    const harness = createHarness({ "sandbox-mount": `${first},${second}` });
    await harness.handlers.get("session_start")?.({}, harness.context);

    const write = harness.tools.get("write");
    const pending = write?.execute(
      "call",
      { path: `${first}/f.txt`, content: "x" },
      undefined,
      undefined,
      harness.context,
    );
    await vi.waitFor(() => expect(releaseMkdir).toBeDefined());
    await runCommand(harness, `unmount ${first}`);
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });
    expect(harness.notifications.at(-1)?.message).toMatch(/in progress/i);
    releaseMkdir?.(ok());
    await expect(pending).resolves.toMatchObject({
      content: [{ type: "text", text: `Successfully wrote to ${first}/f.txt` }],
    });
    const execTexts = cliCalls()
      .filter((argv) => argv[0] === "exec")
      .map((argv) => argv.join(" "));
    expect(execTexts.some((text) => text.endsWith(`/mnt/data/f.txt`))).toBe(true);
    expect(execTexts.some((text) => text.includes("/mnt/data-2/f.txt"))).toBe(false);
  });
});

describe("/sandbox during the bash shell probe", () => {
  it("refuses reset while the initial shell probe is pending", async () => {
    let releaseProbe: ((value: ContainerResult) => void) | undefined;
    io.run.mockImplementation((argv: readonly string[]) => {
      const text = (argv as string[]).join(" ");
      if ((argv as string[])[0] === "exec" && text.includes("command -v bash")) {
        return new Promise<ContainerResult>((resolve) => {
          releaseProbe = resolve;
        });
      }
      return Promise.resolve(ok());
    });
    const harness = createHarness();
    await harness.handlers.get("session_start")?.({}, harness.context);
    const bash = harness.tools.get("bash");
    const pending = bash?.execute("call", { command: "true" }, undefined, undefined, harness.context);
    await vi.waitFor(() => expect(releaseProbe).toBeDefined());

    await runCommand(harness, "reset");
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });
    expect(harness.notifications.at(-1)?.message).toMatch(/in progress/i);
    expect(cliCalls().filter((argv) => argv[0] === "rm")).toHaveLength(0);

    releaseProbe?.({ ...ok(), stdout: new TextEncoder().encode("/bin/bash\n") });
    await expect(pending).resolves.toBeTruthy();
  });
});

describe("/sandbox without an active session", () => {
  it("reports an error instead of throwing", async () => {
    const harness = createHarness();
    await expect(runCommand(harness, "status")).resolves.toBeUndefined();
    expect(harness.notifications.at(-1)).toMatchObject({ type: "error" });
    expect(harness.notifications.at(-1)?.message).toMatch(/not active/i);
  });
});

describe("unavailable container backend", () => {
  it.each(["spawn container ENOENT", "container-apiserver unavailable", "image not found"])(
    "keeps every registered tool sandboxed after %s",
    async (failure) => {
      if (failure === "spawn container ENOENT") {
        io.run.mockRejectedValue(new Error(failure));
      } else {
        io.run.mockResolvedValue({ ...ok(), exitCode: 1, stderr: Buffer.from(failure) });
      }
      const pi = createHarness();
      const file = path.join(workspaceDir, "marker");
      fs.writeFileSync(file, "original");
      await expect(pi.handlers.get("session_start")!({}, pi.context)).rejects.toThrow(failure);
      const args = fixtureCalls(file);
      for (const [name, input] of Object.entries(args)) {
        const call = pi.tools.get(name)!.execute("failed", input, undefined, undefined, pi.context);
        await expect(call).rejects.toThrow(name === "bash" ? "tool execution is unavailable" : failure);
        expect(fs.readFileSync(file, "utf8")).toBe("original");
      }
      const shell = pi.handlers.get("user_bash")!({}, pi.context).operations;
      await expect(shell.exec(args.bash.command, workspaceDir, { onData: () => {} })).rejects.toThrow(failure);
      expect(fs.readFileSync(file, "utf8")).toBe("original");
    },
  );
});
