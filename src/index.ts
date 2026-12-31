import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type {
  BashOperations,
  EditOperations,
  ExtensionAPI,
  ExtensionContext,
  ReadOperations,
  WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { SandboxManager, type SandboxState } from "./container.ts";
import { ContainerCliPort, validateMountTable } from "./io.ts";
import { parseMountSpec, parseMountSpecs, resolveHostPath, type MountSpec, type MountTable } from "./mounts.ts";
import { createGuestOperations, type GuestOperations } from "./operations.ts";
import {
  createSandboxBashDefinition,
  createSandboxEditDefinition,
  createSandboxReadDefinition,
  createSandboxWriteDefinition,
} from "./tools.ts";

interface SandboxConfig {
  readonly image: string;
  readonly cpus: number;
  readonly memory: string;
  readonly mount: string | undefined;
}

const DEFAULT_CONFIG: SandboxConfig = {
  image: "ghcr.io/bcrisp4/pi-apple-container:latest",
  cpus: 4,
  memory: "4g",
  mount: undefined,
};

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

  let config: SandboxConfig = DEFAULT_CONFIG;
  let configurationError: unknown = undefined;
  let currentContext: ExtensionContext | undefined;
  let manager: SandboxManager | undefined;
  // The committed mount table; replaced only once the manager commits a recreation.
  let table: MountTable | undefined;
  // Original specs for each extra mount, index-aligned with table.extras; used for unmount spelling.
  let tableSpecs: readonly MountSpec[] = [];
  let operations: GuestOperations | undefined;
  let initializing: Promise<GuestOperations> | undefined;
  let stepRunner: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined;
  let commandQueue: Promise<void> = Promise.resolve();

  function flag(piApi: ExtensionAPI, name: string, fallback: string): string {
    const value = piApi.getFlag(name);
    return typeof value === "string" ? value : fallback;
  }

  function configure(): void {
    try {
      configureValidated();
    } catch (error) {
      configurationError = error;
      throw error;
    }
  }

  function configureValidated(): void {
    const cpusText = flag(pi, "sandbox-cpus", String(DEFAULT_CONFIG.cpus));
    if (!/^[1-9]\d*$/.test(cpusText)) throw new Error("--sandbox-cpus must be a positive integer");
    const memory = flag(pi, "sandbox-memory", DEFAULT_CONFIG.memory);
    if (!memory || /\s/.test(memory) || memory.startsWith("-")) throw new Error("--sandbox-memory must be a non-empty size");
    const image = flag(pi, "sandbox-image", DEFAULT_CONFIG.image);
    if (!image || /\s/.test(image) || image.startsWith("-")) throw new Error("--sandbox-image must be a non-empty image reference");
    config = {
      image,
      cpus: Number(cpusText),
      memory,
      mount: flag(pi, "sandbox-mount", ""),
    };
    configurationError = undefined;
  }

  function updateStatus(state: SandboxState, sandbox = manager, mounts = table): void {
    if (!currentContext?.hasUI) return;
    const name = sandbox?.name ?? "starting";
    const extraCount = mounts?.extras.length ?? 0;
    const extraText = extraCount === 0 ? "" : `, ${extraCount} extra mount${extraCount === 1 ? "" : "s"}`;
    const text = state === "RUNNING"
      ? `Sandbox: ${name} (/workspace${extraText})`
      : `Sandbox: ${state.toLowerCase()} (${name})`;
    currentContext.ui.setStatus("sandbox", currentContext.ui.theme.fg(state === "RUNNING" ? "accent" : "muted", text));
  }

  function initialize(): Promise<GuestOperations> {
    if (configurationError !== undefined) return Promise.reject(configurationError);
    if (operations) return Promise.resolve(operations);
    if (initializing) return initializing;
    initializing = (async () => {
      const localCwd = process.cwd();
      const homeDir = homedir();
      const specs: MountSpec[] = parseMountSpecs(config.mount, localCwd, homeDir);
      const mounts = await validateMountTable(localCwd, specs, homeDir);
      if (configurationError !== undefined) throw configurationError;
      const port = new ContainerCliPort();
      const sandbox = new SandboxManager({
        name: `pi-sandbox-${randomUUID().slice(0, 8)}`,
        image: config.image,
        cpus: config.cpus,
        memory: config.memory,
        mounts: mounts.all,
        port,
        onStateChange: (state) => updateStatus(state, sandbox, table),
      });
      const inStep = async <T>(fn: () => Promise<T>): Promise<T> => {
        sandbox.beginStep();
        try {
          return await fn();
        } finally {
          sandbox.endStep();
        }
      };
      const guestOperations = createGuestOperations(sandbox, () => {
        if (!table) throw new Error("Sandbox mounts are not initialized");
        return table;
      }, {
        createId: randomUUID,
        inStep,
        // The probe runs only against an already-running container so a stale mount list never starts one.
        probeShell: (args) => {
          const state = sandbox.getState();
          if (state !== "RUNNING") return Promise.reject(new Error(`Sandbox is ${state}; tool execution is unavailable`));
          return sandbox.exec(args);
        },
      });
      stepRunner = inStep;
      manager = sandbox;
      table = mounts;
      tableSpecs = specs;
      operations = guestOperations;
      updateStatus(sandbox.getState(), sandbox, mounts);
      return guestOperations;
    })().catch((error) => {
      initializing = undefined;
      manager = undefined;
      table = undefined;
      tableSpecs = [];
      operations = undefined;
      throw error;
    });
    return initializing;
  }

  async function ensureRunning(context?: ExtensionContext): Promise<GuestOperations> {
    if (configurationError !== undefined) throw configurationError;
    if (context) currentContext = context;
    const guestOperations = await initialize();
    if (!manager) throw new Error("Sandbox manager is not initialized");
    await manager.ensureRunning();
    updateStatus(manager.getState(), manager, table);
    return guestOperations;
  }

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
    exec: (command, cwd, options) => initialize().then((guestOperations) => guestOperations.bash.exec(command, cwd, options)),
  };

  // Register overrides immediately: a startup failure must never expose Pi's local tools.
  pi.registerTool(createSandboxReadDefinition(lazyRead));
  const inStep = <T>(fn: () => Promise<T>): Promise<T> => (stepRunner ?? ((run: () => Promise<T>) => run()))(fn);
  pi.registerTool(createSandboxWriteDefinition(lazyWrite, () => table?.all ?? [], () => ensureRunning(), inStep));
  pi.registerTool(createSandboxEditDefinition(lazyEdit, () => table?.all ?? [], () => ensureRunning(), inStep));
  pi.registerTool(createSandboxBashDefinition(lazyBash));

  pi.on("tool_execution_start", (_event, context) => {
    currentContext = context;
  });

  pi.on("session_start", async (_event, context) => {
    currentContext = context;
    try {
      configure();
      await ensureRunning(context);
    } catch (error) {
      if (context.hasUI) {
        context.ui.setStatus("sandbox", context.ui.theme.fg("error", `Sandbox: error (${error instanceof Error ? error.message : String(error)})`));
        context.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
      throw error;
    }
  });

  pi.on("session_shutdown", async (_event, context) => {
    const activeManager = manager;
    manager = undefined;
    table = undefined;
    tableSpecs = [];
    operations = undefined;
    stepRunner = undefined;
    initializing = undefined;
    try {
      if (activeManager) await activeManager.shutdown();
    } finally {
      configurationError = undefined;
      config = DEFAULT_CONFIG;
      currentContext = undefined;
      if (context.hasUI) context.ui.setStatus("sandbox", undefined);
    }
  });

  pi.on("user_bash", (_event, context) => {
    currentContext = context;
    return {
      operations: {
        exec: (command: string, cwd: string, options: Parameters<BashOperations["exec"]>[2]) =>
          ensureRunning(context).then((guestOperations) => guestOperations.bash.exec(command, cwd, options)),
      } satisfies BashOperations,
    };
  });

  pi.on("before_agent_start", async (event, context) => {
    await ensureRunning(context);
    if (!table) throw new Error("Sandbox mounts are not initialized");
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

  function assertSessionReady(): { sandbox: SandboxManager; mounts: MountTable; localCwd: string } {
    if (configurationError !== undefined) throw configurationError;
    if (!manager || !table) throw new Error("Sandbox session is not active");
    return { sandbox: manager, mounts: table, localCwd: process.cwd() };
  }

  async function describeStatus(): Promise<string> {
    const { sandbox, mounts } = assertSessionReady();
    const state = await sandbox.inspectState() ?? "unknown (inspection unavailable)";
    const stopping = sandbox.getState() === "STOPPING";
    const lines = [
      `Container: ${sandbox.name}`,
      stopping ? `State: stopping (tools blocked)\nVM inspection: ${state}` : `State: ${state}`,
      `Image: ${config.image}`,
      `CPUs: ${config.cpus}`,
      `Memory: ${config.memory}`,
      stopping ? "Committed mounts (unconfirmed for this VM):" : "Mounts:",
      `  ${mounts.workspace.hostPath} -> ${mounts.workspace.guestPath} (rw)`,
      ...mounts.extras.map((mount) => `  ${mount.hostPath} -> ${mount.guestPath} (${mount.mode})`),
    ];
    return lines.join("\n");
  }

  // Commit a recreated sandbox and its mount table together, then refresh the UI (CON-04).
  async function recreateWith(context: ExtensionContext, nextSpecs: readonly MountSpec[], nextTable: MountTable, success: string): Promise<void> {
    const { sandbox } = assertSessionReady();
    // A streaming turn holds a prompt with the old mount mapping; a reused guest path could redirect it.
    if (!context.isIdle()) {
      throw new Error("Cannot change sandbox mounts while the agent is running; wait for the turn to finish");
    }
    await sandbox.recreate(nextTable.all);
    table = nextTable;
    tableSpecs = nextSpecs;
    currentContext = context;
    updateStatus(sandbox.getState(), sandbox, nextTable);
    notify(context, `${success} ${RESET_NOTICE}`);
  }

  async function handleMount(context: ExtensionContext, argument: string): Promise<void> {
    const active = assertSessionReady();
    if (!argument) {
      notify(context, "Usage: /sandbox mount <host-path>[:ro|:rw]", "error");
      return;
    }
    const addition = parseMountSpec(argument, active.localCwd, homedir());
    if (addition.mode !== "ro" && addition.mode !== "rw") throw new Error(`Invalid mount mode "${String(addition.mode)}" in ${argument}`);
    const nextSpecs = [...tableSpecs, addition];
    const nextTable = await validateMountTable(active.localCwd, nextSpecs, homedir(), active.mounts.extras);
    const added = nextTable.extras.at(-1);
    if (!added) throw new Error("Sandbox mount list is inconsistent");
    await recreateWith(context, nextSpecs, nextTable, `Mounted ${added.hostPath} at ${added.guestPath} (${added.mode}).`);
  }

  async function handleUnmount(context: ExtensionContext, argument: string): Promise<void> {
    const active = assertSessionReady();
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
      const spec = tableSpecs[mountIndex];
      return spec !== undefined && spec.hostPath === resolved;
    });
    if (index === -1) {
      throw new Error(`No extra mount matches ${input}`);
    }
    const removed = active.mounts.extras[index];
    if (!removed) throw new Error(`No extra mount matches ${input}`);
    const nextSpecs = tableSpecs.filter((_spec, specIndex) => specIndex !== index);
    const retained = active.mounts.extras.filter((_mount, mountIndex) => mountIndex !== index);
    const nextTable = await validateMountTable(active.localCwd, nextSpecs, homedir(), retained);
    await recreateWith(context, nextSpecs, nextTable, `Unmounted ${removed.guestPath} (${removed.hostPath}).`);
  }

  async function handleReset(context: ExtensionContext): Promise<void> {
    const active = assertSessionReady();
    const nextTable = await validateMountTable(active.localCwd, tableSpecs, homedir(), active.mounts.extras);
    await recreateWith(context, tableSpecs, nextTable, "Sandbox reset.");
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
        currentContext = context;
        try {
          switch (subcommand) {
            case "status":
              notify(context, await describeStatus());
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
