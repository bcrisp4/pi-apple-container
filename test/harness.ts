import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";

type Handler = (event: any, context: ExtensionContext) => any;
type Command = { handler: (args: string, context: ExtensionCommandContext) => Promise<void> };
type Tool = ToolRenderers & { name: string; execute: (...args: unknown[]) => Promise<any> };

export function createHarness(flags: Record<string, string> = {}) {
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, Tool>();
  const commands = new Map<string, Command>();
  const notifications: Array<{ message: string; type: string | undefined }> = [];
  const statuses: Array<string | undefined> = [];
  let idle = true;
  const pi = {
    registerFlag: () => undefined,
    getFlag: (name: string) => flags[name],
    registerTool: (tool: Tool) => {
      tools.set(tool.name, tool);
    },
    registerCommand: (name: string, command: Command) => {
      commands.set(name, command);
    },
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => undefined;
    },
  } as unknown as ExtensionAPI;
  extension(pi);
  const context = {
    cwd: process.cwd(),
    hasUI: true,
    isIdle: () => idle,
    ui: {
      notify: (message: string, type?: string) => notifications.push({ message, type }),
      setStatus: (_key: string, text: string | undefined) => statuses.push(text),
      theme: { fg: (_color: string, text: string) => text },
    },
  } as unknown as ExtensionCommandContext;
  return {
    handlers,
    tools,
    commands,
    notifications,
    statuses,
    context,
    setIdle: (value: boolean) => {
      idle = value;
    },
  };
}

export async function runCommand(harness: ReturnType<typeof createHarness>, args: string): Promise<void> {
  await harness.commands.get("sandbox")?.handler(args, harness.context);
}

export function fixtureCalls(file: string) {
  return {
    read: { path: file },
    write: { path: file, content: "changed" },
    edit: { path: file, edits: [{ oldText: "original", newText: "changed" }] },
    bash: { command: `echo changed > "${file}"` },
  };
}
