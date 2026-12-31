import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RpcClient, type BashOperations } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { createHarness } from "./harness.ts";

it("latches invalid configuration for later tool and user_bash calls", async () => {
  const pi = createHarness({ "sandbox-cpus": "0" });
  await expect(pi.handlers.get("session_start")!({}, pi.context)).rejects.toThrow(/positive integer/);
  const read = pi.tools.get("read")!;
  await expect(read.execute("call", { path: "file.txt" }, undefined, undefined, pi.context)).rejects.toThrow(
    /positive integer/,
  );
  const shell: BashOperations = pi.handlers.get("user_bash")!({}, pi.context).operations;
  await expect(shell.exec("pwd", pi.context.cwd, { onData: () => {} })).rejects.toThrow(/positive integer/);
});

it("loads the package through Pi's CLI and refuses user commands after invalid startup", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cli-"));
  const client = new RpcClient({
    cliPath: path.resolve("node_modules/.bin/pi"),
    cwd: root,
    args: [
      "--offline",
      "--no-session",
      "--agent-dir",
      path.join(root, "agent"),
      "--no-approve",
      "--no-extensions",
      "-e",
      process.cwd(),
      "--sandbox-cpus",
      "0",
    ],
  });
  try {
    await client.start();
    await expect(client.bash("pwd")).rejects.toThrow("--sandbox-cpus must be a positive integer");
  } finally {
    await client.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
