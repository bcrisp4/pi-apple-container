import path from "node:path";
import { fileURLToPath } from "node:url";

declare const hostDirectoryBrand: unique symbol;
declare const guestPathBrand: unique symbol;

export type CanonicalHostDir = string & { readonly [hostDirectoryBrand]: true };
export type GuestPath = string & { readonly [guestPathBrand]: true };
export type MountMode = "ro" | "rw";

export interface Mount {
  readonly hostPath: CanonicalHostDir;
  readonly guestPath: GuestPath;
  readonly mode: MountMode;
}

export interface MountInput {
  readonly hostPath: CanonicalHostDir;
  readonly guestPath?: GuestPath | undefined;
  readonly mode: MountMode;
}

export interface MountTable {
  readonly workspace: Mount;
  readonly extras: readonly Mount[];
  readonly all: readonly Mount[];
}

export interface MountSpec {
  readonly hostPath: string;
  readonly mode: MountMode;
}

export function guestPath(value: string): GuestPath {
  return value as GuestPath;
}

export function canonicalHostDir(value: string): CanonicalHostDir {
  return value as CanonicalHostDir;
}

function expandHome(input: string, homeDir: string): string {
  if (input === "~") return homeDir;
  if (input.startsWith("~/")) return path.join(homeDir, input.slice(2));
  if (input.startsWith("~")) throw new Error(`Unsupported home path: ${input}`);
  return input;
}

/** Resolve a mount specification lexically. Canonicalization is an I/O adapter concern. */
export function resolveHostPath(input: string, localCwd: string, homeDir: string): string {
  if (!input || input.includes("\0")) throw new Error("Mount path must be non-empty and contain no NUL bytes");
  return path.resolve(localCwd, expandHome(input, homeDir));
}

export function parseMountSpec(spec: string, localCwd: string, homeDir: string): MountSpec {
  const match = /^(.*):([^:]*)$/.exec(spec);
  let hostInput = spec;
  let mode: MountMode = "ro";
  if (match) {
    hostInput = match[1] ?? "";
    const requestedMode = match[2] ?? "";
    if (requestedMode !== "ro" && requestedMode !== "rw") {
      throw new Error(`Invalid mount mode "${requestedMode}" in ${spec}`);
    }
    mode = requestedMode;
  }
  return { hostPath: resolveHostPath(hostInput, localCwd, homeDir), mode };
}

export function parseMountSpecs(value: string | undefined, localCwd: string, homeDir: string): MountSpec[] {
  if (value === undefined || value.trim() === "") return [];
  return value.split(",").map((part) => parseMountSpec(part.trim(), localCwd, homeDir));
}

function isInsideHost(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function isInsideGuest(root: string, candidate: string): boolean {
  const relative = path.posix.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith("../") && !path.posix.isAbsolute(relative));
}

function segmentCount(value: string, separator: string): number {
  return value.split(separator).filter(Boolean).length;
}

function deepestHostMount(hostPath: string, mounts: readonly Mount[]): Mount | undefined {
  return mounts
    .filter((mount) => isInsideHost(mount.hostPath, hostPath))
    .sort((left, right) => segmentCount(right.hostPath, path.sep) - segmentCount(left.hostPath, path.sep))[0];
}

function deepestGuestMount(guestPathValue: string, mounts: readonly Mount[]): Mount | undefined {
  return mounts
    .filter((mount) => isInsideGuest(mount.guestPath, guestPathValue))
    .sort((left, right) => segmentCount(right.guestPath, "/") - segmentCount(left.guestPath, "/"))[0];
}

function joinGuestMount(mount: Mount, hostPath: string): GuestPath {
  const relative = path.relative(mount.hostPath, hostPath);
  if (relative === "") return mount.guestPath;
  return guestPath(path.posix.join(mount.guestPath, relative.split(path.sep).join("/")));
}

function normalizeGuestAbsolute(input: string): string {
  return path.posix.resolve("/", input.split(path.sep).join("/"));
}

/**
 * Translate a host or guest path without consulting the host filesystem.
 * Host mount matches win; already-guest paths under a mount are left unchanged.
 */
export function toGuestPath(inputPath: string, mounts: readonly Mount[]): GuestPath {
  if (inputPath === "") return guestPath("/workspace");

  let input = inputPath;
  if (input.startsWith("file://")) {
    try {
      input = fileURLToPath(input);
    } catch {
      // Leave malformed URLs lexical; the guest will report the missing path.
    }
  }

  if (!path.isAbsolute(input)) {
    return guestPath(path.posix.resolve("/workspace", input.split(path.sep).join("/")));
  }

  const hostAbsolute = path.resolve(input);
  const hostMount = deepestHostMount(hostAbsolute, mounts);
  if (hostMount) return joinGuestMount(hostMount, hostAbsolute);

  const guestAbsolute = normalizeGuestAbsolute(input);
  const guestMount = deepestGuestMount(guestAbsolute, mounts);
  if (guestMount) return guestPath(guestAbsolute);
  return guestPath(guestAbsolute);
}

/** Build the validated mount table, including deterministic basename collision handling. */
export function createMountTable(
  workspaceHostPath: CanonicalHostDir,
  extraInputs: readonly MountInput[],
): MountTable {
  const workspace: Mount = {
    hostPath: workspaceHostPath,
    guestPath: guestPath("/workspace"),
    mode: "rw",
  };
  const usedHostPaths = new Set<string>([workspace.hostPath]);
  const usedGuestPaths = new Set<string>([workspace.guestPath]);
  const extras: Mount[] = [];

  for (const input of extraInputs) {
    if (usedHostPaths.has(input.hostPath)) {
      throw new Error(`Duplicate mount host path: ${input.hostPath}`);
    }
    usedHostPaths.add(input.hostPath);

    const basename = path.posix.basename(input.hostPath);
    if (!basename || basename === "." || basename === "..") {
      throw new Error(`Cannot derive a guest mount name from ${input.hostPath}`);
    }
    const base = input.guestPath ?? guestPath(`/mnt/${basename}`);
    let candidate = base;
    let suffix = 2;
    while (usedGuestPaths.has(candidate)) candidate = guestPath(`${base}-${suffix++}`);
    usedGuestPaths.add(candidate);
    extras.push({ hostPath: input.hostPath, guestPath: candidate, mode: input.mode });
  }

  return { workspace, extras, all: [workspace, ...extras] };
}
