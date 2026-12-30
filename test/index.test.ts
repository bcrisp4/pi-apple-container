import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const io = vi.hoisted(() => ({ validateMounts: vi.fn() }));
vi.mock("../src/io.ts", () => ({
  ContainerCliPort: class {},
  validateMounts: io.validateMounts,
}));

import extension from "../src/index.ts";

type Handler = (event: object, context: ExtensionContext) => unknown;
type Tool = {
  name: string;
  execute: (...args: unknown[]) => Promise<unknown>;
};

describe("extension configuration", () => {
  it("latches invalid configuration for later tool and user_bash calls", async () => {
    const handlers = new Map<string, Handler>();
    const tools = new Map<string, Tool>();
    const flags: Record<string, string> = { "sandbox-cpus": "0" };
    const pi = {
      registerFlag: () => undefined,
      getFlag: (name: string) => flags[name],
      registerTool: (tool: Tool) => {
        tools.set(tool.name, tool);
      },
      registerCommand: () => undefined,
      on: (event: string, handler: Handler) => {
        handlers.set(event, handler);
        return () => undefined;
      },
    } as unknown as ExtensionAPI;
    extension(pi);
    const context = { cwd: "/workspace", hasUI: false } as ExtensionContext;

    await expect(handlers.get("session_start")?.({}, context)).rejects.toThrow(/positive integer/);

    const read = tools.get("read");
    await expect(read?.execute("call", { path: "file.txt" }, undefined, undefined, context)).rejects.toThrow(/positive integer/);

    const userBash = await handlers.get("user_bash")?.({}, context) as { operations: { exec: (...args: unknown[]) => Promise<unknown> } };
    await expect(userBash.operations.exec("echo", "/workspace", { onData: () => undefined })).rejects.toThrow(/positive integer/);
    expect(io.validateMounts).not.toHaveBeenCalled();
  });
});
