import { homedir } from "node:os";
import type {
  BashOperations,
  EditOperations,
  ExtensionAPI,
  ExtensionContext,
  ReadOperations,
  WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { validateMountTable } from "./io.ts";
import { parseMountSpec, resolveHostPath } from "./mounts.ts";
import { createSandboxSession, DEFAULT_CONFIG } from "./session.ts";
import {
  createSandboxBashDefinition,
  createSandboxEditDefinition,
  createSandboxReadDefinition,
  createSandboxWriteDefinition,
} from "./tools.ts";

const USAGE = "Usage: /sandbox status | mount <host-path>[:ro|:rw] | unmount <host-or-guest-path> | reset";
const RESET_NOTICE = "Container-local state outside mounted directories has been reset.";

export default function (pi: ExtensionAPI) {
  pi.registerFlag("sandbox-image", {
    description: "Container image for the sandbox VM",
    type: "string",
    default: DEFAULT_CONFIG.image,
  });
  pi.registerFlag("sandbox-mount", {
    description: "Comma-separated extra host directories in host-path[:ro|:rw] format",
    type: "string",
  });
  pi.registerFlag("sandbox-cpus", {
    description: "CPU count for the sandbox VM",
    type: "string",
    default: String(DEFAULT_CONFIG.cpus),
  });
  pi.registerFlag("sandbox-memory", {
    description: "RAM limit for the sandbox VM",
    type: "string",
    default: DEFAULT_CONFIG.memory,
  });

  const session = createSandboxSession(pi);
  const { initialize, ensureRunning, inStep } = session;
  const getMounts = () => session.active().mounts.all;
  let commandQueue: Promise<void> = Promise.resolve();

  const lazyRead: ReadOperations = {
    readFile: async (filePath) => (await initialize()).read.readFile(filePath),
    access: async (filePath) => (await initialize()).read.access(filePath),
    detectImageMimeType: async (filePath) => (await initialize()).read.detectImageMimeType?.(filePath) ?? null,
  };
  const lazyWrite: WriteOperations = {
    writeFile: async (filePath, content) => (await initialize()).write.writeFile(filePath, content),
    mkdir: async (dirPath) => (await initialize()).write.mkdir(dirPath),
  };
  const lazyEdit: EditOperations = {
    readFile: async (filePath) => (await initialize()).edit.readFile(filePath),
    writeFile: async (filePath, content) => (await initialize()).edit.writeFile(filePath, content),
    access: async (filePath) => (await initialize()).edit.access(filePath),
  };
  const lazyBash: BashOperations = {
    exec: (command, cwd, options) =>
      initialize().then((guestOperations) => guestOperations.bash.exec(command, cwd, options)),
  };

  // Register overrides immediately: a startup failure must never expose Pi's local tools.
  pi.registerTool(createSandboxReadDefinition(lazyRead));
  pi.registerTool(createSandboxWriteDefinition(lazyWrite, getMounts, ensureRunning, inStep));
  pi.registerTool(createSandboxEditDefinition(lazyEdit, getMounts, ensureRunning, inStep));
  pi.registerTool(createSandboxBashDefinition(lazyBash));

  pi.on("tool_execution_start", (_event, context) => {
    session.setContext(context);
  });

  pi.on("session_start", async (_event, context) => {
    try {
      await session.start(context);
    } catch (error) {
      if (context.hasUI) {
        context.ui.setStatus(
          "sandbox",
          context.ui.theme.fg("error", `Sandbox: error (${error instanceof Error ? error.message : String(error)})`),
        );
        context.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
      throw error;
    }
  });

  pi.on("session_shutdown", (_event, context) => session.shutdown(context));

  pi.on("user_bash", (_event, context) => {
    session.setContext(context);
    return {
      operations: {
        exec: (command: string, cwd: string, options: Parameters<BashOperations["exec"]>[2]) =>
          ensureRunning(context).then((guestOperations) => guestOperations.bash.exec(command, cwd, options)),
      } satisfies BashOperations,
    };
  });

  pi.on("before_agent_start", async (event, context) => {
    await ensureRunning(context);
    const { mounts: table } = session.active();
    const options = event.systemPromptOptions;
    const cwd = table.workspace.guestPath;
    const sandbox = [
      "Pi runs on macOS. Your read, write, edit and bash tools run in an ephemeral Linux VM. User commands prefixed with ! or !! run in the same VM.",
      `The host project is mounted read-write at ${cwd}. Use Linux commands and guest paths.`,
      "Changes to mounted files persist on the host. Other filesystem changes disappear when the VM is recreated or the session ends.",
    ].join("\n");
    const mounts = table.extras.map((mount) => `Extra mount: ${mount.guestPath} (${mount.mode})`).join("\n");
    options.cwd = cwd;
    options.sections.sandbox = sandbox;
    options.sections.sandbox_mounts = mounts;

    // An earlier extension's complete prompt override bypasses Pi's structured sections.
    if (options.forceSystemPrompt !== undefined) {
      const guestCwd = `<cwd>\n${cwd}\n</cwd>`;
      const prompt = options.forceSystemPrompt
        .replace(/^<cwd>[^<]*<\/cwd>$|^Current working directory: .*$/gm, "")
        .trimEnd();
      const mountSection = mounts ? `\n\n<sandbox_mounts>\n${mounts}\n</sandbox_mounts>` : "";
      return { systemPrompt: `${prompt}\n\n${guestCwd}\n\n<sandbox>\n${sandbox}\n</sandbox>${mountSection}` };
    }
    return undefined;
  });

  function notify(context: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
    if (context.hasUI) context.ui.notify(message, type);
  }

  async function handleMount(context: ExtensionContext, argument: string): Promise<void> {
    const active = session.active();
    if (!argument) {
      notify(context, "Usage: /sandbox mount <host-path>[:ro|:rw]", "error");
      return;
    }
    const addition = parseMountSpec(argument, active.localCwd, homedir());
    if (addition.mode !== "ro" && addition.mode !== "rw")
      throw new Error(`Invalid mount mode "${String(addition.mode)}" in ${argument}`);
    const nextSpecs = [...active.specs, addition];
    const nextTable = await validateMountTable(active.localCwd, nextSpecs, homedir(), active.mounts.extras);
    const added = nextTable.extras.at(-1);
    if (!added) throw new Error("Sandbox mount list is inconsistent");
    await session.recreateWith(context, nextSpecs, nextTable);
    notify(context, `Mounted ${added.hostPath} at ${added.guestPath} (${added.mode}). ${RESET_NOTICE}`);
  }

  async function handleUnmount(context: ExtensionContext, argument: string): Promise<void> {
    const active = session.active();
    if (!argument) {
      notify(context, "Usage: /sandbox unmount <host-or-guest-path>", "error");
      return;
    }
    const input = argument;
    const resolved = resolveHostPath(input, active.localCwd, homedir());
    const index = active.mounts.extras.findIndex((mount, mountIndex) => {
      if (mount.guestPath === input || mount.hostPath === input) return true;
      if (mount.hostPath === resolved) return true;
      // Match the spelling the user mounted (e.g. /tmp vs /private/tmp, or a symlink alias).
      const spec = active.specs[mountIndex];
      return spec !== undefined && spec.hostPath === resolved;
    });
    if (index === -1) {
      throw new Error(`No extra mount matches ${input}`);
    }
    const removed = active.mounts.extras[index];
    if (!removed) throw new Error(`No extra mount matches ${input}`);
    const nextSpecs = active.specs.filter((_spec, specIndex) => specIndex !== index);
    const retained = active.mounts.extras.filter((_mount, mountIndex) => mountIndex !== index);
    const nextTable = await validateMountTable(active.localCwd, nextSpecs, homedir(), retained);
    await session.recreateWith(context, nextSpecs, nextTable);
    notify(context, `Unmounted ${removed.guestPath} (${removed.hostPath}). ${RESET_NOTICE}`);
  }

  async function handleReset(context: ExtensionContext): Promise<void> {
    const active = session.active();
    const nextTable = await validateMountTable(active.localCwd, active.specs, homedir(), active.mounts.extras);
    await session.recreateWith(context, active.specs, nextTable);
    notify(context, `Sandbox reset. ${RESET_NOTICE}`);
  }

  pi.registerCommand("sandbox", {
    description: "Manage the sandbox: status, mount, unmount, reset",
    getArgumentCompletions: (prefix) => {
      const subcommands = ["status", "mount", "unmount", "reset"];
      const matches = subcommands.filter((name) => name.startsWith(prefix.trim()));
      return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, context) => {
      const task = commandQueue.then(async () => {
        // Split only the subcommand and its separator so whitespace inside a path survives.
        const trimmedStart = args.replace(/^\s+/, "");
        const match = /^(\S+)(?:[ \t]+([\s\S]*))?$/.exec(trimmedStart);
        const subcommand = match?.[1] ?? "";
        const argument = (match?.[2] ?? "").replace(/\s+$/, "");
        session.setContext(context);
        try {
          switch (subcommand) {
            case "status":
              notify(context, await session.describeStatus());
              return;
            case "mount":
              await handleMount(context, argument);
              return;
            case "unmount":
              await handleUnmount(context, argument);
              return;
            case "reset":
              await handleReset(context);
              return;
            case "":
              notify(context, USAGE, "warning");
              return;
            default:
              notify(context, `Unknown subcommand "${subcommand}". ${USAGE}`, "error");
              return;
          }
        } catch (error) {
          notify(context, error instanceof Error ? error.message : String(error), "error");
        }
      });
      commandQueue = task.catch(() => undefined);
      await task;
    },
  });
}
