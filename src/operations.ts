import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import type { ContainerResult, ExecOptions } from "./container.ts";
import { toGuestPath, type GuestPath, type Mount, type MountTable } from "./mounts.ts";

/** The manager is an injected port; this module contains command and error logic only. */
export interface GuestExecutor {
  exec(args: readonly string[], options?: ExecOptions): Promise<ContainerResult>;
}

export interface WriteBytesOperations extends WriteOperations {
  writeBytes(absolutePath: string, content: Uint8Array): Promise<void>;
}

export interface GuestOperations {
  readonly read: ReadOperations;
  readonly write: WriteBytesOperations;
  readonly edit: EditOperations;
  readonly bash: BashOperations;
}

export interface GuestOperationsOptions {
  readonly createId?: (() => string) | undefined;
  readonly probeShell?: ((args: readonly string[]) => Promise<ContainerResult>) | undefined;
  /** Runs fn while pinning the sandbox generation for the whole operation. */
  readonly inStep?: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined;
}

export interface BashCommandPlan {
  readonly args: readonly string[];
  readonly cwd: GuestPath;
  readonly cancelArgs: readonly string[];
}

const PGID_WRAPPER = 'printf "%s\\n" "$$" > "$1"; shift; exec "$@"';
const CLEANUP_SCRIPT =
  'if [ -r "$1" ]; then pgid=$(cat "$1"); kill -TERM "-$pgid" 2>/dev/null || true; kill -KILL "-$pgid" 2>/dev/null || true; fi; rm -f "$1"';
const decoder = new TextDecoder();

function decode(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function resultError(result: ContainerResult, action: string): Error & { code?: string } {
  const detail = decode(result.stderr).trim() || `exit code ${result.exitCode}`;
  const lower = detail.toLowerCase();
  let code = "EIO";
  if (lower.includes("no such file") || lower.includes("not found")) code = "ENOENT";
  else if (lower.includes("permission denied") || lower.includes("read-only") || lower.includes("read only"))
    code = "EACCES";
  else if (lower.includes("is a directory")) code = "EISDIR";
  return Object.assign(new Error(`Sandbox ${action} failed: ${detail}`), { code });
}

function checkResult(result: ContainerResult, action: string): void {
  if (result.exitCode !== 0) throw resultError(result, action);
}

function imageMimeType(bytes: Uint8Array): string | null {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  const ascii = (start: number, end: number) => decode(bytes.subarray(start, end));
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 2) === "BM") return "image/bmp";
  return null;
}

function createAccess(
  executor: GuestExecutor,
  mounts: () => readonly Mount[],
  writable: boolean,
  inStep: <T>(fn: () => Promise<T>) => Promise<T>,
): (filePath: string) => Promise<void> {
  return (filePath) =>
    inStep(async () => {
      const script = writable
        ? 'if [ ! -e "$1" ]; then exit 2; elif [ ! -r "$1" ] || [ ! -w "$1" ]; then exit 3; fi'
        : 'if [ ! -e "$1" ]; then exit 2; elif [ ! -r "$1" ]; then exit 3; fi';
      const result = await executor.exec(["/bin/sh", "-c", script, "sh", toGuestPath(filePath, mounts())], {
        cwd: "/workspace",
        captureOutput: true,
      });
      if (result.exitCode === 2) throw codedError("ENOENT", `No such file: ${filePath}`);
      if (result.exitCode === 3) throw codedError("EACCES", `Permission denied: ${filePath}`);
      checkResult(result, "access");
    });
}

function createReadOperations(
  executor: GuestExecutor,
  mounts: () => readonly Mount[],
  inStep: <T>(fn: () => Promise<T>) => Promise<T>,
): ReadOperations {
  const guest = (filePath: string) => toGuestPath(filePath, mounts());
  const readFile = (filePath: string): Promise<Buffer> =>
    inStep(async () => {
      const result = await executor.exec(["cat", guest(filePath)], { cwd: "/workspace", captureOutput: true });
      checkResult(result, "read");
      return Buffer.from(result.stdout);
    });
  return {
    readFile,
    access: createAccess(executor, mounts, false, inStep),
    detectImageMimeType: async (filePath) => imageMimeType(await readFile(filePath)),
  };
}

function createWriteOperations(
  executor: GuestExecutor,
  mounts: () => readonly Mount[],
  inStep: <T>(fn: () => Promise<T>) => Promise<T>,
): WriteBytesOperations {
  const guest = (filePath: string) => toGuestPath(filePath, mounts());
  const writeBytes = (filePath: string, content: Uint8Array): Promise<void> =>
    inStep(async () => {
      const result = await executor.exec(["/bin/sh", "-c", 'cat > "$1"', "sh", guest(filePath)], {
        cwd: "/workspace",
        input: content,
        captureOutput: true,
      });
      checkResult(result, "write");
    });
  return {
    writeBytes,
    writeFile: (filePath, content) => writeBytes(filePath, Buffer.from(content, "utf8")),
    mkdir: (dirPath) =>
      inStep(async () => {
        const result = await executor.exec(["mkdir", "-p", guest(dirPath)], { cwd: "/workspace", captureOutput: true });
        checkResult(result, "mkdir");
      }),
  };
}

function createEditOperations(
  executor: GuestExecutor,
  mounts: () => readonly Mount[],
  inStep: <T>(fn: () => Promise<T>) => Promise<T>,
): EditOperations {
  const read = createReadOperations(executor, mounts, inStep);
  const write = createWriteOperations(executor, mounts, inStep);
  return {
    readFile: read.readFile,
    writeFile: write.writeFile,
    access: createAccess(executor, mounts, true, inStep),
  };
}

export function planBashCommand(
  command: string,
  cwd: string,
  shell: string,
  pgidFile: string,
  mounts: readonly Mount[],
): BashCommandPlan {
  return {
    args: ["/bin/sh", "-c", PGID_WRAPPER, "sh", pgidFile, shell, "-c", command],
    cwd: toGuestPath(cwd, mounts),
    cancelArgs: ["/bin/sh", "-c", CLEANUP_SCRIPT, "sh", pgidFile],
  };
}

function createBashOperations(
  executor: GuestExecutor,
  mounts: () => readonly Mount[],
  options: GuestOperationsOptions,
): BashOperations {
  let nextId = 0;
  const createId = options.createId ?? (() => `command-${++nextId}`);
  const probe = options.probeShell ?? ((args) => executor.exec(args, { cwd: "/workspace", captureOutput: true }));
  const inStep = options.inStep ?? (<T>(fn: () => Promise<T>) => fn());
  let shellPromise: Promise<string> | undefined;
  const shell = (): Promise<string> => {
    if (!shellPromise) {
      shellPromise = (async () => {
        const result = await probe(["/bin/sh", "-c", "command -v bash || true"]);
        checkResult(result, "shell probe");
        return decode(result.stdout).trim() || "/bin/sh";
      })().catch((error) => {
        shellPromise = undefined;
        throw error;
      });
    }
    return shellPromise;
  };

  return {
    exec: async (command, cwd, { onData, signal, timeout }) => {
      if (signal?.aborted) throw new Error("aborted");
      if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
        throw new Error("Invalid timeout: must be a finite number of seconds");
      }
      const timeoutMs = timeout === undefined ? undefined : timeout * 1000;
      if (timeoutMs !== undefined && timeoutMs > 2_147_483_647) throw new Error("Invalid timeout: maximum exceeded");
      return inStep(async () => {
        // Probe, mount resolution, and cleanup all run inside one step so recreation cannot interleave.
        const shellPath = await shell();
        const id = createId();
        if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid command id");
        const pgidFile = `/tmp/.pi-exec-${id}.pgid`;
        const plan = planBashCommand(command, cwd, shellPath, pgidFile, mounts());
        let completed = false;
        try {
          const result = await executor.exec(plan.args, {
            cwd: plan.cwd,
            signal,
            timeoutMs,
            timeoutSeconds: timeout,
            captureOutput: false,
            onData: (chunk) => onData(Buffer.from(chunk)),
            onCancel: async () => {
              await executor.exec(plan.cancelArgs, { cwd: "/workspace", user: "0", captureOutput: true });
            },
          });
          completed = true;
          return { exitCode: result.exitCode };
        } catch (error) {
          if (signal?.aborted) throw new Error("aborted", { cause: error });
          throw error;
        } finally {
          // Cancellation cleanup is already in flight. Do not start a replacement just to clean up.
          if (completed) {
            await executor
              .exec(["rm", "-f", pgidFile], { cwd: "/workspace", user: "0", captureOutput: true })
              .catch(() => undefined);
          }
        }
      });
    },
  };
}

export function createGuestOperations(
  executor: GuestExecutor,
  table: MountTable | (() => MountTable),
  options: GuestOperationsOptions = {},
): GuestOperations {
  const all = typeof table === "function" ? () => table().all : () => table.all;
  const inStep = options.inStep ?? (<T>(fn: () => Promise<T>) => fn());
  return {
    read: createReadOperations(executor, all, inStep),
    write: createWriteOperations(executor, all, inStep),
    edit: createEditOperations(executor, all, inStep),
    bash: createBashOperations(executor, all, { ...options, inStep }),
  };
}
