# Invariants and Contracts

This specification defines the security invariants (`INV-*`) and module contracts (`CON-*`) of `pi-apple-container`. Code comments, tests, and pull requests cite these IDs directly (for example `// Enforces INV-09`).

## Security and lifecycle invariants

### INV-01: Fail-closed execution

Once Pi loads the extension, `read`, `write`, `edit`, `bash`, and `user_bash` (`!` and `!!`) must never execute on the host filesystem or host shell. If the sandbox is not in `RUNNING` state and cannot reach `RUNNING`, every tool call rejects with an explicit error.

Formal predicate:

```text
for all op in {read, write, edit, bash, user_bash}:
  if sandbox.ensureRunning() fails:
    op rejects with Error
    and hostFsMutations(op) == 0
    and hostShellCallsOutsideContainerCli(op) == 0
```

Verification:

- Fault-injection tests with a missing `container` binary, a stopped `container-apiserver`, a nonexistent image, and a killed sandbox container.
- Lint rule that forbids imports of `createLocalBashOperations` in `src/`.

### INV-02: Mount surface minimality

Each `container run` invocation mounts no host path except the canonical project directory (`cwd`, `rw` at `/workspace`) and user-approved extra mounts (`ro` by default at `/mnt/<name>`). The extension never mounts `/`, `$HOME`, `~/.ssh`, `~/.gitconfig`, `~/.pi`, or single files.

Formal predicate:

```text
for all m in argvMounts(containerRun):
  m.hostPath == realpath(m.hostPath)
  and isDirectory(m.hostPath) == true
  and (m == workspaceMount or m in approvedExtraMounts)
```

Verification:

- Property-based tests (`fast-check`) over mount specs with files, symlinks, missing paths, `..` segments, and duplicate targets.
- Unit assertions on the exact `container run` argument array.

### INV-03: Zero host credential and environment leakage

No `container run` or `container exec` invocation forwards `--ssh`, `--env-file`, host-inheriting `-e KEY`, or `process.env`. The overridden `bash` tool sets `exposeSessionEnvironment: false` so `PI_SESSION_*`, `PI_PROVIDER`, `PI_MODEL`, and `PI_REASONING_LEVEL` stay out of the guest.

Formal predicate:

```text
for all argv in containerCliInvocations:
  "--ssh" not in argv
  and "--env-file" not in argv
  and for all ("-e", spec) in argv: spec in explicitSafeAllowlist (empty in v1)
```

Verification:

- Unit assertions on generated `container run` and `container exec` argument arrays.
- Live Apple Container test that sets dummy secret variables (`OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `SSH_AUTH_SOCK`, `PI_SESSION_FILE`) on the host and verifies they are unset inside guest `env`.

### INV-04: VM runtime boundary

Every sandbox creation calls `container run -d --init` with explicit `--cpus` and `--memory` flags. The extension never invokes `container machine`, `--cap-add ALL`, `--masked-path NONE`, or `--read-only-path NONE`.

Formal predicate:

```text
for all argv in containerRunInvocations:
  argv[0] == "run"
  and "--init" in argv
  and "--cpus" in argv
  and "--memory" in argv
  and "machine" not in argv
  and intersection(argv, {"--cap-add=ALL", "--masked-path=NONE", "--read-only-path=NONE"}) == {}
```

Verification:

- Unit test on `container run` argument construction.
- Integration test that checks `container inspect` output for a live sandbox.

### INV-05: Path translation soundness

`toGuestPath(inputPath)` always returns a normalized absolute POSIX path with zero `..` segments. Host paths match mount roots on path-segment boundaries with longest-prefix precedence. Relative paths resolve under `/workspace`. Unmounted absolute host paths stay literal POSIX paths so the guest reports `ENOENT`.

Formal predicate:

```text
for all p in Paths:
  g = toGuestPath(p)
  g.startsWith("/") and ".." not in segments(g)

for all hostPath h, mount m:
  h matches m iff rel = path.relative(m.hostPath, path.resolve(h))
                  and rel != ".." and not rel.startsWith("../") and not path.isAbsolute(rel)

if m2.hostPath is a strict subdirectory of m1.hostPath and h matches both:
  toGuestPath(h) starts with m2.guestPath

for all guestPath g under /workspace or /mnt/* (not colliding with a host mount root):
  toGuestPath(toGuestPath(g)) == toGuestPath(g)
```

Verification:

- Property-based tests (`fast-check`) over generated nested mounts, sibling prefix collisions (`/a/app` vs `/a/app-secrets`), `..` traversals, and idempotence checks.

### INV-06: Injection-free file transport

File operations (`readFile`, `writeFile`, `access`, `mkdir`, `detectImageMimeType`) never interpolate file paths or file content into a shell command string. Paths pass as discrete positional argv parameters. `writeFile` streams file content over `stdin` so payloads avoid `ARG_MAX` limits, quote issues, and binary corruption.

Formal predicate:

```text
for all path p in ValidPosixPaths, content c in ByteStrings:
  writeFile(p, c) followed by readFile(p) returns bytes equal to c
  and no substring of p or c executes as shell syntax in the guest
```

Verification:

- Property-based round-trip tests with adversarial filenames (`-rf`, `$(touch /tmp/pwn)`, quotes, spaces, backticks) and payloads over 1 MiB.

### INV-07: Complete guest process-group cancellation

Each `bash` and `user_bash` invocation records the guest process group ID (`$$`) in a per-command file under `/tmp` before `exec` of the guest shell. On `AbortSignal` or `timeout`, the extension sends `SIGTERM` and then `SIGKILL` to `-<pgid>` via `container exec` and deletes the `/tmp` pgid file. The extension runs the cleanup kill as UID 0 when possible so `sudo` children terminate too.

Formal predicate:

```text
after bash.exec() rejects with "aborted" or "timeout:<N>":
  for all proc in guestProcesses: proc.pgid != execPgid
  and not existsInGuest("/tmp/.pi-exec-<id>.pgid")
```

Verification:

- Live Apple Container test that spawns child processes (`sleep 60 & sleep 61 & wait`), triggers abort or timeout, and verifies zero surviving guest processes in `ps`.

### INV-08: Lifecycle state machine and single-flight start

`SandboxManager` follows one finite state machine: `IDLE -> STARTING -> RUNNING -> STOPPING -> IDLE`. Each Pi session allocates a unique container name (`pi-sandbox-<id>`). Concurrent `ensureRunning()` calls coalesce onto one startup promise so one session never creates two VMs. `shutdown()` is idempotent and deletes the container.

Formal predicate:

```text
at all times: activeContainerCount(manager) <= 1

for N concurrent ensureRunning() calls from IDLE:
  containerRunCallCount <= 1

after shutdown() resolves:
  state == IDLE
  and containerExists(sessionContainerId) == false
  and a second shutdown() call succeeds with zero CLI calls
```

Verification:

- Model-based state-machine tests (`fast-check` `fc.asyncModelRun`) with randomized concurrent `ensureRunning`, `exec`, `mount`, `unmount`, `reset`, `shutdown`, and injected faults.
- Live Apple Container test that verifies `container inspect <id>` fails after `shutdown()`.

### INV-09: Symlink boundary safety

Symlink resolution obeys two strict rules across the host-guest boundary:

1. Mount roots (`cwd` and every extra mount source) resolve once through host `realpath` at validation time. The extension rejects broken symlinks and symlinks to non-directories and displays canonical host paths in `/sandbox status`.
2. `toGuestPath()` and all `read`, `write`, `edit`, `bash`, and `user_bash` handlers perform purely lexical path translation. They never call host `fs.realpath`, `fs.stat`, or `fs.lstat` on tool arguments. All symlink resolution inside `/workspace` or `/mnt/*` happens inside the Linux VM.

Formal predicate:

```text
for all mount m:
  m.hostPath == hostRealpath(m.rawHostPath) and isDirectory(m.hostPath)

for all tool calls op in {read, write, edit, bash, user_bash}:
  hostFsCallsInOperationsModule(op) == 0
```

Verification:

- Lint rule that forbids `node:fs` and `node:fs/promises` imports inside `operations.ts` and `toGuestPath()`.
- Unit tests for host symlink mounts (directory target, file target, broken link).
- Live Apple Container test that creates a symlink inside `/workspace` to host `~/.ssh` or `/etc/hosts` and verifies host data stays unreachable.

## Module and interface contracts

### CON-01: File tool error parity

`access(path)` rejects with an `Error` whose `code` property equals `"ENOENT"` when the path does not exist and `"EACCES"` when permissions deny access. This contract preserves Pi built-in path-spelling fallback and error messages. `mkdir(dir)` creates parent directories recursively and succeeds if `dir` already exists.

### CON-02: Shell execution contract

`bash` and `user_bash` stream combined `stdout` and `stderr` chunks through `onData` as bytes arrive. Both run inside `toGuestPath(cwd)` via `container exec -w`. Both resolve `{ exitCode }` with the exact guest status (`128 + signal` on signal termination) and reject with `Error("aborted")` on `AbortSignal` or `Error("timeout:<N>")` on timeout.

### CON-03: Mount specification and validation atomicity

Extra mount specs use `<host-path>[:ro|:rw]`, expand leading `~`, resolve relative paths against `localCwd`, and default mode to `ro`. Validation rejects missing paths, non-directories, invalid modes, and duplicate canonical host paths before any state change or container stop. A failed `/sandbox mount` leaves the active sandbox untouched.

### CON-04: Mount recreation consistency

`/sandbox mount`, `/sandbox unmount`, and `/sandbox reset` delete the old container and start a new container with the updated mount list. Each command updates the footer status and notifies the user that container-local state outside mounted directories resets. If the new container fails to start, manager state returns to `IDLE` so later tool calls fail closed under `INV-01`.

### CON-05: System prompt accuracy

In `before_agent_start`, the extension rewrites the working directory line to `/workspace`. It also lists every active extra mount with its guest path, mode (`ro` or `rw`), and canonical host path. The prompt stays accurate after mid-session `/sandbox mount` and `/sandbox unmount` calls.

### CON-06: Custom image portability

For any user-supplied `--sandbox-image`, the extension never assumes a `dev` user, `sudo`, `bash`, or `setsid`. It runs as the image default user, probes `bash` with fallback to `/bin/sh`, and uses POSIX utilities (`sh`, `cat`, `mkdir`, `test`, `kill`, `rm`).

## Verification stack

| Layer | Tool | Targets | Runs in |
| --- | --- | --- | --- |
| Compile-time types | TypeScript `strict` + branded types (`CanonicalHostDir`, `GuestPath`, `ValidatedMount`) | `INV-02`, `INV-05`, `INV-09` | CI and local |
| Static import rules | Linter restricted-import rules (`node:fs` banned in `operations.ts`, `createLocalBashOperations` banned in `src/`) | `INV-01`, `INV-09` | CI and local |
| Property-based and model-based tests | `fast-check` (pure properties + `fc.asyncModelRun`) | `INV-02`, `INV-05`, `INV-06`, `INV-08`, `CON-03`, `CON-04` | CI and local |
| Live VM integration tests | Real Apple `container` CLI against `ubuntu:26.04` and minimal custom images | `INV-01`, `INV-03`, `INV-04`, `INV-07`, `INV-09`, `CON-01`, `CON-02`, `CON-06` | Local macOS Apple silicon |
| Selective mutation audit (post-Milestone 1) | `StrykerJS` scoped to `mounts.ts` and `container.ts` | Boundary logic regression audit | Local / periodic |
