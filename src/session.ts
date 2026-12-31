import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SandboxManager, type SandboxState } from "./container.ts";
import { ContainerCliPort, validateMountTable } from "./io.ts";
import { parseMountSpecs, type MountSpec, type MountTable } from "./mounts.ts";
import { createGuestOperations, type GuestOperations } from "./operations.ts";

interface SandboxConfig {
  readonly image: string;
  readonly cpus: number;
  readonly memory: string;
  readonly mount: string | undefined;
}

export const DEFAULT_CONFIG: SandboxConfig = {
  image: "ghcr.io/bcrisp4/pi-apple-container:latest",
  cpus: 4,
  memory: "4g",
  mount: undefined,
};

export function createSandboxSession(pi: ExtensionAPI) {
  let config: SandboxConfig = DEFAULT_CONFIG;
  let configurationError: unknown = undefined;
  let currentContext: ExtensionContext | undefined;
  let manager: SandboxManager | undefined;
  // The committed mount table; replaced only once the manager commits a recreation.
  let table: MountTable | undefined;
  // Original specs for each extra mount, index-aligned with table.extras; used for unmount spelling.
  let tableSpecs: readonly MountSpec[] = [];
  let operations: GuestOperations | undefined;
  // Mount validation can outlive shutdown and finish during a subsequent session.
  let generation = 0;
  let initializing: Promise<GuestOperations> | undefined;
  let stepRunner: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined;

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
    if (!memory || /\s/.test(memory) || memory.startsWith("-"))
      throw new Error("--sandbox-memory must be a non-empty size");
    const image = flag(pi, "sandbox-image", DEFAULT_CONFIG.image);
    if (!image || /\s/.test(image) || image.startsWith("-"))
      throw new Error("--sandbox-image must be a non-empty image reference");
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
    const text =
      state === "RUNNING" ? `Sandbox: ${name} (/workspace${extraText})` : `Sandbox: ${state.toLowerCase()} (${name})`;
    currentContext.ui.setStatus("sandbox", currentContext.ui.theme.fg(state === "RUNNING" ? "accent" : "muted", text));
  }

  function initialize(): Promise<GuestOperations> {
    if (configurationError !== undefined) return Promise.reject(configurationError);
    if (operations) return Promise.resolve(operations);
    if (initializing) return initializing;
    const startedIn = generation;
    initializing = (async () => {
      const localCwd = process.cwd();
      const homeDir = homedir();
      const specs: MountSpec[] = parseMountSpecs(config.mount, localCwd, homeDir);
      const mounts = await validateMountTable(localCwd, specs, homeDir);
      if (startedIn !== generation) throw new Error("Sandbox initialization cancelled by shutdown");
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
      const guestOperations = createGuestOperations(
        sandbox,
        () => {
          if (!table) throw new Error("Sandbox mounts are not initialized");
          return table;
        },
        {
          createId: randomUUID,
          inStep,
          // The probe runs only against an already-running container so a stale mount list never starts one.
          probeShell: (args) => {
            const state = sandbox.getState();
            if (state !== "RUNNING")
              return Promise.reject(new Error(`Sandbox is ${state}; tool execution is unavailable`));
            return sandbox.exec(args);
          },
        },
      );
      stepRunner = inStep;
      manager = sandbox;
      table = mounts;
      tableSpecs = specs;
      operations = guestOperations;
      updateStatus(sandbox.getState(), sandbox, mounts);
      return guestOperations;
    })().catch((error) => {
      if (startedIn !== generation) throw error;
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
    if (!manager || operations !== guestOperations) throw new Error("Sandbox session is not active");
    await manager.ensureRunning();
    if (operations !== guestOperations) throw new Error("Sandbox session is not active");
    updateStatus(manager.getState(), manager, table);
    return guestOperations;
  }

  async function start(context: ExtensionContext): Promise<void> {
    currentContext = context;
    configure();
    const startedIn = generation;
    try {
      await ensureRunning(context);
    } catch (error) {
      // A cancelled start must not restore the error footer after shutdown.
      if (startedIn === generation) throw error;
    }
  }

  async function shutdown(context: ExtensionContext): Promise<void> {
    generation++;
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
  }

  function active() {
    if (configurationError !== undefined) throw configurationError;
    if (!manager || !table) throw new Error("Sandbox session is not active");
    return { sandbox: manager, mounts: table, specs: tableSpecs, localCwd: process.cwd() };
  }

  async function describeStatus(): Promise<string> {
    const { sandbox, mounts } = active();
    const state = (await sandbox.inspectState()) ?? "unknown (inspection unavailable)";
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
  async function recreateWith(
    context: ExtensionContext,
    nextSpecs: readonly MountSpec[],
    nextTable: MountTable,
  ): Promise<void> {
    const { sandbox } = active();
    // A streaming turn holds a prompt with the old mount mapping; a reused guest path could redirect it.
    if (!context.isIdle()) {
      throw new Error("Cannot change sandbox mounts while the agent is running; wait for the turn to finish");
    }
    await sandbox.recreate(nextTable.all);
    table = nextTable;
    tableSpecs = nextSpecs;
    currentContext = context;
    updateStatus(sandbox.getState(), sandbox, nextTable);
  }

  return {
    start,
    shutdown,
    initialize,
    ensureRunning,
    active,
    describeStatus,
    recreateWith,
    setContext(context: ExtensionContext) {
      currentContext = context;
    },
    inStep<T>(fn: () => Promise<T>) {
      return stepRunner ? stepRunner(fn) : fn();
    },
  };
}
