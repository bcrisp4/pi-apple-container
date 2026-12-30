import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import path from "node:path";
import type { ContainerPort, ContainerResult, ContainerRunOptions } from "./container.ts";
import {
  canonicalHostDir,
  createMountTable,
  resolveHostPath,
  type CanonicalHostDir,
  type Mount,
  type MountInput,
  type MountSpec,
  type MountTable,
} from "./mounts.ts";

async function canonicalDirectory(input: string): Promise<string> {
  let canonical: string;
  try {
    canonical = await realpath(input);
  } catch (error) {
    throw new Error(`Mount path does not exist or cannot be resolved: ${input}`, { cause: error });
  }
  const info = await stat(canonical);
  if (!info.isDirectory()) throw new Error(`Mount path is not a directory: ${input}`);
  return canonical;
}

function assertMountAllowed(canonical: string, homeDir: string): void {
  const root = path.parse(canonical).root;
  const forbidden = new Set([
    root,
    homeDir,
    path.join(homeDir, ".ssh"),
    path.join(homeDir, ".gitconfig"),
    path.join(homeDir, ".pi"),
  ]);
  if (forbidden.has(canonical)) throw new Error(`Refusing to mount sensitive host path: ${canonical}`);
}

export async function canonicalMountDirectory(input: string, homeDir: string): Promise<CanonicalHostDir> {
  const canonical = await canonicalDirectory(input);
  const canonicalHome = await realpath(homeDir).catch(() => homeDir);
  assertMountAllowed(canonical, canonicalHome);
  return canonicalHostDir(canonical);
}

/**
 * Validate every mount spec before returning a new table, so a single bad spec
 * leaves the caller's committed list untouched (CON-03).
 * `retained` holds committed extra mounts: each retained entry must still
 * resolve to the same canonical target, and keeps its existing guest path so
 * surviving mounts never move when another mount is added or removed.
 */
export async function validateMountTable(
  localCwd: string,
  extraSpecs: readonly MountSpec[],
  homeDir: string,
  retained: readonly Mount[] = [],
): Promise<MountTable> {
  const workspaceInput = resolveHostPath(localCwd, localCwd, homeDir);
  const workspace = await canonicalMountDirectory(workspaceInput, homeDir);
  const extras: MountInput[] = [];
  for (const [index, spec] of extraSpecs.entries()) {
    const input = resolveHostPath(spec.hostPath, localCwd, homeDir);
    const canonical = await canonicalMountDirectory(input, homeDir);
    const previous = retained[index];
    if (previous !== undefined) {
      if (previous.hostPath !== canonical) {
        throw new Error(`Mount source changed since it was mounted: ${spec.hostPath} now resolves to ${canonical}, previously ${previous.hostPath}`);
      }
      extras.push({ hostPath: canonical, mode: spec.mode, guestPath: previous.guestPath });
    } else {
      extras.push({ hostPath: canonical, mode: spec.mode });
    }
  }
  return createMountTable(workspace, extras);
}

/** Host filesystem access is restricted to mount-root validation. */
export async function validateMounts(
  localCwd: string,
  extraSpecs: readonly MountSpec[],
  homeDir: string,
): Promise<MountTable> {
  return validateMountTable(localCwd, extraSpecs, homeDir);
}

// Do not inherit provider, SSH, Pi session, or other host credentials.
const CONTAINER_ENV = {
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
  LANG: "C",
} as const;

/** Node spawn adapter for the Apple Container CLI. */
export class ContainerCliPort implements ContainerPort {
  async run(argv: readonly string[], options: ContainerRunOptions = {}): Promise<ContainerResult> {
    if (options.signal?.aborted) throw new Error("aborted");
    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
      throw new Error("Invalid timeout");
    }

    return new Promise<ContainerResult>((resolve, reject) => {
      const child = spawn("container", [...argv], {
        cwd: "/",
        env: CONTAINER_ENV,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let timer: NodeJS.Timeout | undefined;
      let cancellation: Promise<void> | undefined;
      let aborted = false;
      let timedOut = false;
      let settled = false;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const requestCancellation = () => {
        if (!cancellation) {
          cancellation = (async () => {
            try {
              await options.onCancel?.();
            } catch {
              // The abort/timeout result is more useful than a secondary cleanup error.
            }
          })();
        }
        try {
          child.kill("SIGTERM");
        } catch {
          // The process may already have exited.
        }
      };
      const onAbort = () => {
        aborted = true;
        requestCancellation();
      };
      const capture = (target: Buffer[], chunk: Buffer) => {
        if (options.captureOutput !== false) target.push(chunk);
        options.onData?.(chunk);
      };

      child.stdout.on("data", (chunk: Buffer) => capture(stdout, chunk));
      child.stderr.on("data", (chunk: Buffer) => capture(stderr, chunk));
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.input);

      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      });
      child.once("close", (code, signal) => {
        if (settled) return;
        settled = true;
        cleanup();
        void (async () => {
          if (cancellation) await cancellation;
          if (aborted) {
            reject(new Error("aborted"));
            return;
          }
          if (timedOut) {
            reject(new Error(`timeout:${options.timeoutSeconds ?? (options.timeoutMs ?? 0) / 1000}`));
            return;
          }
          const exitCode = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : null);
          resolve({ exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
        })().catch((error) => reject(error));
      });

      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timedOut = true;
          requestCancellation();
        }, options.timeoutMs);
      }
    });
  }
}
