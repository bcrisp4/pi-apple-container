import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import type { TUI } from "@earendil-works/pi-tui";
import { type BashOperations, initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { expect, vi } from "vitest";
// Pi 1.12.0 does not export the TUI renderer resolver at the package root.
import { withBuiltInRenderers } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/renderers/index.js";
import { type createHarness, fixtureCalls } from "./harness.ts";

export async function checkHostLookups(pi: ReturnType<typeof createHarness>) {
  const workspace = pi.context.cwd;
  initTheme("dark", false);
  const ui = { requestRender() {} } as TUI;
  const file = path.join(workspace, "preview.txt");
  fs.writeFileSync(file, "original");
  const methods = ["realpath", "stat", "lstat", "access", "open", "readFile", "writeFile"] as const;
  const spies = methods.flatMap((method) => [
    vi.spyOn(fs, method),
    vi.spyOn(fs, `${method}Sync` as const),
    vi.spyOn(fs.promises, method),
  ]);
  // Pi uses named imports from Node built-ins, which otherwise retain the original functions.
  syncBuiltinESMExports();
  try {
    const { read, edit, write } = fixtureCalls(file);
    const bash = { command: "cat preview.txt" };
    for (const [name, args] of Object.entries({ read, edit, write, bash })) {
      const renderers = withBuiltInRenderers(name, pi.tools.get(name)!);
      const view = new ToolExecutionComponent(name, "live", args, {}, renderers, ui, workspace);
      view.setArgsComplete();
      view.render(100);
      view.markExecutionStarted();
      const result = await pi.tools.get(name)!.execute("live", args, undefined, undefined, pi.context);
      expect(result.isError).not.toBe(true);
      view.updateResult({ ...result, isError: false });
      view.render(100);
    }
    const shell: BashOperations = pi.handlers.get("user_bash")!({}, pi.context).operations;
    const result = await shell.exec(bash.command, workspace, { onData: () => {} });
    expect(result.exitCode).toBe(0);
    await Promise.allSettled(spies.flatMap((spy) => spy.mock.results.map((result) => result.value)));
    for (const spy of spies) {
      const paths = spy.mock.calls.map(([value]) => String(value));
      expect(paths.filter((p) => p.includes("preview.txt") || p === workspace || p === "/workspace")).toEqual([]);
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
    syncBuiltinESMExports();
  }
}
