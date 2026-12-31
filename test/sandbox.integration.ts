import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkHostLookups } from "./renderer-check.ts";
import { createHarness, fixtureCalls, runCommand } from "./harness.ts";

const hostVariables = ["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "SSH_AUTH_SOCK", "PI_SESSION_FILE"];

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
    for (const key of hostVariables) vi.stubEnv(key, "host-only");
    pi = createHarness();
    await pi.handlers.get("session_start")!({}, pi.context);
    shell = pi.handlers.get("user_bash")!({}, pi.context).operations;
  }, 300000); // First use may download the published image.

  afterEach(async () => {
    try {
      await pi.handlers.get("session_shutdown")!({}, pi.context);
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  function tool(name: string, args: object) {
    return pi.tools.get(name)!.execute("live", args, undefined, undefined, pi.context);
  }

  async function expectSuccess(command: string) {
    const result = await tool("bash", { command });
    expect(result.structuredContent.exit_code, command).toBe(0);
  }

  async function containerName() {
    await runCommand(pi, "status");
    const name = /^Container: (pi-sandbox-[a-f0-9]+)$/m.exec(pi.notifications.at(-1)!.message)?.[1];
    if (!name) throw new Error("Missing test container name");
    return name;
  }

  it("executes and renders completed tool calls without host file lookups", async () => {
    await checkHostLookups(pi);
  });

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

  it("writes a large UTF-8 file with literal shell punctuation in its name", async () => {
    const file = "-notes 'draft' $USER.txt";
    const content = "£".repeat(600_000) + "\nend";
    await tool("write", { path: file, content });
    expect(fs.readFileSync(path.join(workspace, file), "utf8")).toBe(content);
    const result = await tool("read", { path: file, offset: 2 });
    expect(result.content[0].text.trim()).toBe("end");
  });

  it("removes the session VM on shutdown", async () => {
    const name = await containerName();
    const list = () => execFileSync("container", ["list", "--all", "--format", "json"], { encoding: "utf8" });
    expect(list()).toContain(name);
    await pi.handlers.get("session_shutdown")!({}, pi.context);
    expect(list()).not.toContain(name);
  });

  it("recreates the VM with a read-only mount and preserves workspace files", async () => {
    const extra = path.join(root, "reference");
    fs.mkdirSync(extra);
    const file = path.join(extra, "note");
    fs.writeFileSync(file, "original");
    await expectSuccess("touch /tmp/transient persistent");
    await runCommand(pi, `mount ${extra}`);
    expect((await tool("read", { path: file })).content[0].text).toBe("original");
    await expect(tool("write", { path: "/mnt/reference/note", content: "changed" })).rejects.toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe("original");
    await expectSuccess("test ! -e /tmp/transient && test -f persistent");
    await runCommand(pi, "unmount /mnt/reference");
    await expectSuccess("test ! -e /mnt/reference/note && test -f persistent");
    await expect(tool("read", { path: file })).rejects.toThrow(/ENOENT|No such file/);
  });

  it("keeps host variables out of agent and user shells", async () => {
    const command = hostVariables.map((key) => 'test -z "${' + key + '+x}"').join(" && ");
    await expectSuccess(command);
    const result = await shell.exec(command, workspace, { onData: () => {} });
    expect(result.exitCode).toBe(0);
  });

  it.each(["read", "write", "edit", "bash", "user_bash"] as const)(
    "fails closed after VM loss during %s",
    async (route) => {
      const file = path.join(workspace, "marker");
      fs.writeFileSync(file, "original");
      const args = fixtureCalls(file);
      const options = { onData: () => {} };
      const warmup = await shell.exec("true", workspace, options);
      expect(warmup.exitCode).toBe(0);
      const name = await containerName();
      execFileSync("container", ["rm", "-f", name]);
      const call = route === "user_bash" ? shell.exec(args.bash.command, workspace, options) : tool(route, args[route]);
      await expect(call).rejects.toThrow(/Sandbox is not running/);
      expect(fs.readFileSync(file, "utf8")).toBe("original");
    },
  );

  it.each(["abort", "timeout"])("kills the entire guest process group on %s", async (mode) => {
    const name = await containerName();
    const controller = new AbortController();
    let output = "";
    const command = 'touch /tmp/started; sleep 60 & a=$!; sleep 61 & b=$!; echo "$$ $a $b"; wait';
    await expect(
      shell.exec(command, workspace, {
        signal: controller.signal,
        timeout: mode === "timeout" ? 2 : 10,
        onData(chunk) {
          output += chunk.toString();
          if (mode === "abort" && output.includes("\n")) controller.abort();
        },
      }),
    ).rejects.toThrow(mode === "abort" ? /^aborted$/ : /^timeout:2$/);
    const pids = output.trim();
    expect(pids).toMatch(/^\d+ \d+ \d+$/);
    execFileSync("container", [
      "exec",
      name,
      "/bin/sh",
      "-ec",
      `
      test -f /tmp/started
      for pid in ${pids}; do test ! -e /proc/$pid; done
      for file in /tmp/.pi-exec-*.pgid; do test ! -e "$file"; done
    `,
    ]);
  });
});

it("uses Alpine's default user and /bin/sh without bash or sudo", async () => {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-alpine-")));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(workspace);
  const pi = createHarness({ "sandbox-image": "alpine:3.23" });
  const tool = (name: string, args: object) =>
    pi.tools.get(name)!.execute("alpine", args, undefined, undefined, pi.context);
  try {
    await pi.handlers.get("session_start")!({}, pi.context);
    const marker = `/tmp/pi-agent-${randomUUID()}`;
    const result = await tool("bash", {
      command: `id -u; echo "$0"; pwd; ! command -v bash && ! command -v sudo && printf agent > ${marker}`,
    });
    expect(result.structuredContent.exit_code).toBe(0);
    expect(result.content[0].text.trim()).toBe("0\n/bin/sh\n/workspace");

    await tool("write", { path: "nested/note", content: "one" });
    await tool("edit", { path: "nested/note", edits: [{ oldText: "one", newText: "two" }] });
    expect((await tool("read", { path: "nested/note" })).content[0].text).toBe("two");
    const shell: BashOperations = pi.handlers.get("user_bash")!({}, pi.context).operations;
    const check = await shell.exec(`test "$(cat nested/note)" = two && test "$(cat ${marker})" = agent`, workspace, {
      onData: () => {},
    });
    expect(check.exitCode).toBe(0);
  } finally {
    cwd.mockRestore();
    try {
      await pi.handlers.get("session_shutdown")!({}, pi.context);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }
}, 300000);
