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
import { DEFAULT_LOCAL_IMAGE, SandboxManager, type SandboxState } from "./container.ts";
import { ContainerCliPort, validateMounts } from "./io.ts";
import { parseMountSpecs, type MountSpec, type MountTable } from "./mounts.ts";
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
  image: DEFAULT_LOCAL_IMAGE,
  cpus: 4,
  memory: "4g",
  mount: undefined,
};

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
  let table: MountTable | undefined;
  let operations: GuestOperations | undefined;
  let initializing: Promise<GuestOperations> | undefined;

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
      const mounts = await validateMounts(localCwd, specs, homeDir);
      if (configurationError !== undefined) throw configurationError;
      const port = new ContainerCliPort();
      let sandbox: SandboxManager;
      sandbox = new SandboxManager({
        name: `pi-sandbox-${randomUUID().slice(0, 8)}`,
        image: config.image,
        cpus: config.cpus,
        memory: config.memory,
        mounts: mounts.all,
        port,
        onStateChange: (state) => updateStatus(state, sandbox, mounts),
      });
      const guestOperations = createGuestOperations(sandbox, mounts, { createId: randomUUID });
      manager = sandbox;
      table = mounts;
      operations = guestOperations;
      updateStatus(sandbox.getState(), sandbox, mounts);
      return guestOperations;
    })().catch((error) => {
      initializing = undefined;
      manager = undefined;
      table = undefined;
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
  pi.registerTool(createSandboxWriteDefinition(lazyWrite, () => table?.all ?? [], () => ensureRunning()));
  pi.registerTool(createSandboxEditDefinition(lazyEdit, () => table?.all ?? [], () => ensureRunning()));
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
    operations = undefined;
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
    const localLine = `Current working directory: ${process.cwd()}`;
    const guestLines = [
      "Current working directory: /workspace",
      ...table.extras.map((mount) => `Extra mount: ${mount.guestPath} (${mount.mode}) -> ${mount.hostPath}`),
    ];
    const systemPrompt = event.systemPrompt.includes(localLine)
      ? event.systemPrompt.replace(localLine, guestLines.join("\n"))
      : `${event.systemPrompt}\n\n${guestLines.join("\n")}`;
    return { systemPrompt };
  });
}
