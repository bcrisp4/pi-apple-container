import type { GuestPath, Mount } from "./mounts.ts";

export type SandboxState = "IDLE" | "STARTING" | "RUNNING" | "STOPPING";

export interface ContainerResult {
  readonly exitCode: number | null;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

export interface ContainerRunOptions {
  readonly input?: Uint8Array | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly onData?: ((chunk: Uint8Array) => void) | undefined;
  readonly captureOutput?: boolean | undefined;
  readonly onCancel?: (() => Promise<void>) | undefined;
}

/** I/O port implemented by the Apple Container adapter. */
export interface ContainerPort {
  run(argv: readonly string[], options?: ContainerRunOptions): Promise<ContainerResult>;
}

export interface ExecOptions extends ContainerRunOptions {
  readonly cwd?: GuestPath | string | undefined;
  readonly user?: string | undefined;
}

export interface RunArgsOptions {
  readonly name: string;
  readonly image: string;
  readonly cpus: number;
  readonly memory: string;
  readonly mounts: readonly Mount[];
}

export interface SandboxManagerOptions extends RunArgsOptions {
  readonly port: ContainerPort;
  readonly onStateChange?: ((state: SandboxState) => void) | undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resultError(result: ContainerResult, action: string): Error {
  const detail = new TextDecoder().decode(result.stderr).trim() || `exit code ${result.exitCode}`;
  return new Error(`Sandbox ${action} failed: ${detail}`);
}

function isMissingContainer(result: ContainerResult, name: string): boolean {
  const detail = `${new TextDecoder().decode(result.stdout)}\n${new TextDecoder().decode(result.stderr)}`
    .trim()
    .replace(/^Error:\s*/, "")
    .replace(/^notFound:\s*/, "")
    .replace(/^"(.*)"$/, "$1");
  return detail === `container not found: ${name}` || detail === `container with ID ${name} not found`;
}

function isRunningInspection(result: ContainerResult): boolean {
  if (result.exitCode !== 0) return false;
  try {
    const inspected = JSON.parse(new TextDecoder().decode(result.stdout)) as Array<{ status?: { state?: string } }>;
    return inspected[0]?.status?.state === "running";
  } catch {
    return false;
  }
}

function isCancellation(error: unknown): boolean {
  return error instanceof Error && (error.message === "aborted" || error.message.startsWith("timeout:"));
}

export function containerMountArg(mount: Mount): string {
  if (/[\0\r\n,]/.test(mount.hostPath) || /[\0\r\n,]/.test(mount.guestPath)) {
    throw new Error(`Mount paths containing commas or control characters are not supported: ${mount.hostPath}`);
  }
  const readonly = mount.mode === "ro" ? ",readonly" : "";
  return `type=bind,source=${mount.hostPath},target=${mount.guestPath}${readonly}`;
}

/** Pure argv construction for INV-02 and INV-04. */
export function buildRunArgs(options: RunArgsOptions): string[] {
  if (!Number.isInteger(options.cpus) || options.cpus <= 0)
    throw new Error("Sandbox CPU count must be a positive integer");
  if (!options.memory || options.memory.startsWith("-")) throw new Error("Sandbox memory must be a non-empty size");
  if (!options.image || options.image.startsWith("-"))
    throw new Error("Sandbox image must be a non-empty image reference");
  if (options.name.startsWith("-")) throw new Error("Sandbox name must not be an option");
  const argv = [
    "run",
    "-d",
    "--init",
    "--name",
    options.name,
    "--cpus",
    String(options.cpus),
    "--memory",
    options.memory,
  ];
  for (const mount of options.mounts) argv.push("--mount", containerMountArg(mount));
  argv.push(options.image, "sleep", "infinity");
  return argv;
}

export function buildExecArgs(
  name: string,
  args: readonly string[],
  options: { cwd?: GuestPath | string | undefined; user?: string | undefined; input?: Uint8Array | undefined } = {},
): string[] {
  if (name.startsWith("-")) throw new Error("Sandbox name must not be an option");
  const argv = ["exec"];
  if (options.input !== undefined) argv.push("-i");
  if (options.cwd !== undefined) argv.push("-w", options.cwd);
  if (options.user !== undefined) argv.push("-u", options.user);
  argv.push(name, ...args);
  return argv;
}

/**
 * Session lifecycle state machine. The only side effect is through ContainerPort,
 * which makes startup, failure, and shutdown deterministic in unit tests.
 */
export class SandboxManager {
  readonly name: string;
  private readonly options: SandboxManagerOptions;
  private state: SandboxState = "IDLE";
  private starting: Promise<string> | undefined;
  private stopping: Promise<void> | undefined;
  private startupFailure: Error | undefined;
  private recreating: Promise<string> | undefined;
  private mounts: readonly Mount[];
  private activeSteps = 0;
  private recreationCancelled = false;

  constructor(options: SandboxManagerOptions) {
    this.options = options;
    this.name = options.name;
    this.mounts = options.mounts;
  }

  getState(): SandboxState {
    return this.state;
  }

  /** The committed mount list; changes only after a replacement container reaches RUNNING. */
  getMounts(): readonly Mount[] {
    return this.mounts;
  }

  /** Marks the start of a tool call; recreation is refused until endStep(). */
  beginStep(): void {
    this.activeSteps++;
  }

  endStep(): void {
    this.activeSteps = Math.max(0, this.activeSteps - 1);
  }

  /** Inspector state for `/sandbox status`; returns undefined when the CLI cannot report one. */
  async inspectState(): Promise<string | undefined> {
    try {
      const result = await this.options.port.run(["inspect", this.name], { captureOutput: true });
      if (result.exitCode !== 0) return undefined;
      const inspected = JSON.parse(new TextDecoder().decode(result.stdout)) as Array<{ status?: { state?: string } }>;
      const state = inspected[0]?.status?.state;
      return typeof state === "string" ? state : undefined;
    } catch {
      return undefined;
    }
  }

  private transition(state: SandboxState): void {
    if (state === "IDLE") this.startupFailure = undefined;
    this.state = state;
    this.options.onStateChange?.(state);
  }

  ensureRunning(): Promise<string> {
    // Tool paths are translated before exec, so a tool call must not enter until recreation commits.
    if (this.recreating) {
      return Promise.reject(new Error("Sandbox is being recreated; tool execution is unavailable until it finishes"));
    }
    if (this.state === "RUNNING") return Promise.resolve(this.name);
    if (this.state === "STARTING") {
      return this.starting
        ? this.starting
        : Promise.reject(new Error("Sandbox is starting; tool execution is unavailable"));
    }
    if (this.state === "STOPPING") {
      return Promise.reject(this.startupFailure ?? new Error("Sandbox is stopping; tool execution is unavailable"));
    }

    this.transition("STARTING");
    const starting = this.start();
    this.starting = starting;
    return starting;
  }

  private async start(proposedMounts: readonly Mount[] = this.mounts): Promise<string> {
    try {
      const result = await this.options.port.run(buildRunArgs({ ...this.options, mounts: proposedMounts }));
      if (result.exitCode !== 0) throw resultError(result, "startup");
      this.mounts = proposedMounts;
      this.transition("RUNNING");
      return this.name;
    } catch (error) {
      const detail = errorMessage(error);
      const message = detail.startsWith("Sandbox ") ? detail : `Sandbox startup failed: ${detail}`;
      if (!(await this.cleanupAfterFailure())) {
        this.startupFailure = new Error(`${message}. Could not confirm cleanup of ${this.name}. Restart Pi to retry.`, {
          cause: error,
        });
        this.transition("STOPPING");
        throw this.startupFailure;
      }
      this.transition("IDLE");
      throw new Error(message, { cause: error });
    } finally {
      this.starting = undefined;
    }
  }

  /**
   * Delete the current container and start a replacement with the proposed mounts.
   * Conforms to CON-04: mounts commit only once the replacement reaches RUNNING.
   */
  recreate(mounts: readonly Mount[]): Promise<string> {
    if (this.state === "STARTING" || this.state === "STOPPING") {
      return Promise.reject(new Error(`Cannot recreate sandbox while it is ${this.state.toLowerCase()}`));
    }
    if (this.activeSteps > 0) {
      return Promise.reject(new Error("Cannot recreate sandbox while a tool call is in progress"));
    }
    // Validate the replacement argv before touching the running VM (CON-03).
    try {
      buildRunArgs({ ...this.options, mounts });
    } catch (error) {
      return Promise.reject(error);
    }

    this.recreationCancelled = false;
    const previousMounts = this.mounts;
    const recreation = (async () => {
      const wasRunning = this.state === "RUNNING";
      if (wasRunning) {
        this.transition("STOPPING");
        try {
          await this.removeContainer();
        } catch (error) {
          if (this.recreationCancelled) {
            if (await this.cleanupAfterFailure()) this.transition("IDLE");
            throw this.recreationRejection();
          }
          if (await this.cleanupAfterFailure()) this.transition("IDLE");
          throw error;
        }
        if (this.recreationCancelled) {
          this.transition("IDLE");
          throw this.recreationRejection();
        }
        this.transition("IDLE");
      }
      this.transition("STARTING");
      try {
        const name = await this.start(mounts);
        if (this.recreationCancelled) {
          // Shutdown arrived during startup: undo the commit and hand the replacement
          // to shutdown's STOPPING cleanup so an unconfirmed removal stays retryable (INV-08).
          this.mounts = previousMounts;
          if (this.state === "RUNNING") this.transition("STOPPING");
          throw this.recreationRejection();
        }
        return name;
      } catch (error) {
        if (this.recreationCancelled) throw this.recreationRejection();
        throw error;
      }
    })();
    // Avoid an unhandled rejection when shutdown cancels a recreation nobody awaits yet.
    recreation.catch(() => undefined);
    this.recreating = recreation;
    void recreation
      .finally(() => {
        if (this.recreating === recreation) this.recreating = undefined;
      })
      .catch(() => undefined);
    return recreation;
  }

  private recreationRejection(): Error {
    return new Error("Sandbox recreation was cancelled by shutdown");
  }

  private async removeContainer(): Promise<void> {
    let result: ContainerResult;
    try {
      result = await this.options.port.run(["rm", "-f", this.name]);
    } catch (error) {
      throw new Error(`Sandbox recreation failed: ${errorMessage(error)}`, { cause: error });
    }
    if (result.exitCode !== 0 && !isMissingContainer(result, this.name)) {
      throw new Error(`Sandbox recreation failed: ${resultError(result, "recreate").message}`);
    }
  }

  async exec(args: readonly string[], options: ExecOptions = {}): Promise<ContainerResult> {
    const { cwd, user, ...runOptions } = options;
    const name = await this.ensureRunning();
    let result: ContainerResult;
    try {
      result = await this.options.port.run(buildExecArgs(name, args, { cwd, user, input: options.input }), runOptions);
    } catch (error) {
      if (isCancellation(error)) throw error;
      await this.invalidate();
      throw new Error(`Sandbox exec failed: ${errorMessage(error)}`, { cause: error });
    }

    if (result.exitCode !== 0) {
      let running = false;
      try {
        running = isRunningInspection(await this.options.port.run(["inspect", name], { captureOutput: true }));
      } catch {
        // An unavailable inspection is fail-closed, just like an unavailable exec.
      }
      if (!running) {
        await this.invalidate();
        throw new Error(`Sandbox is not running: ${resultError(result, "exec").message}`);
      }
    }
    return result;
  }

  private async cleanupAfterFailure(): Promise<boolean> {
    try {
      const result = await this.options.port.run(["rm", "-f", this.name]);
      return result.exitCode === 0 || isMissingContainer(result, this.name);
    } catch {
      return false;
    }
  }

  private async invalidate(): Promise<void> {
    if (this.state === "RUNNING") this.transition("STOPPING");
    const cleaned = await this.cleanupAfterFailure();
    if (cleaned && this.state === "STOPPING") this.transition("IDLE");
  }

  shutdown(): Promise<void> {
    if (this.state === "IDLE") return Promise.resolve();
    // A recreation in flight must not start a replacement after shutdown begins.
    if (this.state === "STARTING" || this.state === "STOPPING") this.recreationCancelled = true;
    if (this.stopping) return this.stopping;

    const starting = this.starting;
    const recreating = this.recreating;
    const stopping = (async () => {
      if (recreating) await recreating.catch(() => undefined);
      if (starting) await starting.catch(() => undefined);
      await this.stopRunning();
    })();
    this.stopping = stopping;
    return stopping;
  }

  private async stopRunning(): Promise<void> {
    try {
      if (this.state === "IDLE") return;
      if (this.state !== "RUNNING" && this.state !== "STOPPING") {
        throw new Error(`Cannot stop sandbox in ${this.state} state`);
      }
      if (this.state === "RUNNING") this.transition("STOPPING");
      try {
        const result = await this.options.port.run(["rm", "-f", this.name]);
        if (result.exitCode !== 0 && !isMissingContainer(result, this.name)) throw resultError(result, "shutdown");
        this.transition("IDLE");
      } catch (error) {
        // Keep STOPPING so a later shutdown can retry cleanup; tools remain fail-closed.
        throw new Error(`Sandbox shutdown failed: ${errorMessage(error)}`, { cause: error });
      }
    } finally {
      this.stopping = undefined;
    }
  }
}
