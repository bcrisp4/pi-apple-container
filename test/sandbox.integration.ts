import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, runCommand } from "./harness.ts";

describe("Apple Container", { timeout: 30000 }, () => {
  let root: string;
  let workspace: string;
  let pi: ReturnType<typeof createHarness>;
  let shell: BashOperations;

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-integration-")));
    workspace = path.join(root, "project");
    fs.mkdirSync(workspace);
    vi.spyOn(process, "cwd").mockReturnValue(workspace);
    pi = createHarness();
    await pi.handlers.get("session_start")!({}, pi.context);
    shell = pi.handlers.get("user_bash")!({}, pi.context).operations;
  }, 30000);

  afterEach(async () => {
    try {
      await pi.handlers.get("session_shutdown")!({}, pi.context);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  function tool(name: string, args: object) {
    return pi.tools.get(name)!.execute("live", args, undefined, undefined, pi.context);
  }

  async function containerName() {
    await runCommand(pi, "status");
    const name = /^Container: (pi-sandbox-[a-f0-9]+)$/m.exec(pi.notifications.at(-1)!.message)?.[1];
    if (!name) throw new Error("Missing test container name");
    return name;
  }

  it("translates project paths and resolves symlinks only in Linux", async () => {
    const file = path.join(workspace, "a file");
    await tool("write", { path: "a file", content: "one" });
    await tool("edit", { path: file, edits: [{ oldText: "one", newText: "two" }] });
    expect(fs.readFileSync(file, "utf8")).toBe("two");
    expect((await tool("read", { path: "/workspace/a file" })).content[0].text).toBe("two");
    const outside = path.join(root, "outside");
    fs.writeFileSync(outside, "host only");
    fs.symlinkSync(outside, path.join(workspace, "link"));
    await expect(tool("read", { path: "link" })).rejects.toThrow(/ENOENT|No such file/);
    expect((await tool("bash", { command: "uname -s; pwd" })).content[0].text.trim()).toBe("Linux\n/workspace");
  });

  it("recreates the VM with a read-only mount and preserves workspace files", async () => {
    const extra = path.join(root, "reference");
    fs.mkdirSync(extra);
    const file = path.join(extra, "note");
    fs.writeFileSync(file, "original");
    await tool("bash", { command: "touch /tmp/transient persistent" });
    await runCommand(pi, `mount ${extra}`);
    expect((await tool("read", { path: file })).content[0].text).toBe("original");
    await expect(tool("write", { path: "/mnt/reference/note", content: "changed" })).rejects.toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe("original");
    await tool("bash", { command: "test ! -e /tmp/transient && test -f persistent" });
    await runCommand(pi, "unmount /mnt/reference");
    await tool("bash", { command: "test ! -e /mnt/reference/note && test -f persistent" });
    await expect(tool("read", { path: file })).rejects.toThrow(/ENOENT|No such file/);
  });

  it("reports a lost VM without executing the user's command on the host", async () => {
    const name = await containerName();
    execFileSync("container", ["rm", "-f", name]);
    const marker = path.join(root, "fallback");
    await expect(shell.exec(`touch "${marker}"`, workspace, { onData: () => {} }))
      .rejects.toThrow(/Sandbox is not running/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it.each(["abort", "timeout"])("kills the entire guest process group on %s", async (mode) => {
    const name = await containerName();
    const controller = new AbortController();
    let output = "";
    const command = 'touch /tmp/started; sleep 60 & a=$!; sleep 61 & b=$!; echo "$$ $a $b"; wait';
    await expect(shell.exec(command, workspace, {
      signal: controller.signal,
      timeout: mode === "timeout" ? 2 : 10,
      onData(chunk) {
        output += chunk.toString();
        if (mode === "abort" && output.includes("\n")) controller.abort();
      },
    })).rejects.toThrow(mode === "abort" ? /^aborted$/ : /^timeout:2$/);
    const pids = output.trim();
    expect(pids).toMatch(/^\d+ \d+ \d+$/);
    execFileSync("container", ["exec", name, "/bin/sh", "-ec", `
      test -f /tmp/started
      for pid in ${pids}; do test ! -e /proc/$pid; done
      for file in /tmp/.pi-exec-*.pgid; do test ! -e "$file"; done
    `]);
  });
});
