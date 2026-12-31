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

- [Portable tests](../test/sandbox-command.test.ts) simulate a missing CLI, an unavailable service and a missing image. [Pi CLI coverage](../test/index.test.ts) checks that an invalid flag blocks a user command even when the real package loader handles startup.
- The [live suite](../test/sandbox.integration.ts) removes the VM during a session and exercises all five routes.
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

- [Mount tests](../test/mounts.test.ts) check sensitive roots and symlink aliases. [Command tests](../test/sandbox-command.test.ts) check missing paths, files, duplicate targets and changed symlink destinations.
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
- The live suite checks the guest OS and working directory. The argument test covers resource and init flags.

### INV-05: Path translation soundness

`toGuestPath(inputPath)` always returns a normalized absolute POSIX path with zero `..` segments. Host paths match mount roots on path-segment boundaries, and the single deepest matching mount wins. Relative paths resolve under `/workspace`. Unmounted absolute paths pass through as normalized POSIX paths. The guest VM resolves each unchanged absolute path inside its own rootfs and determines whether it exists (for example, `/etc/os-release` exists in the guest, while `/Users/ben/.ssh/id_ed25519` does not).

Formal predicate:

```text
for all p in Paths:
  g = toGuestPath(p)
  g.startsWith("/") and ".." not in segments(g)

for all hostPath h, mount m:
  h matches m iff rel = path.relative(m.hostPath, path.resolve(h))
                  and rel != ".." and not rel.startsWith("../") and not path.isAbsolute(rel)

matching(h) = { m in mounts : h matches m }
if matching(h) is non-empty:
  m* = argmax_{m in matching(h)} segmentCount(m.hostPath)
  rel = posixRelative(m*.hostPath, path.resolve(h))
  toGuestPath(h) == posixJoin(m*.guestPath, rel)

for all guestPath g under /workspace or /mnt/* (not colliding with a host mount root):
  toGuestPath(toGuestPath(g)) == toGuestPath(g)
```

Verification:

- [Path tests](../test/mounts.test.ts) cover nested mounts, sibling prefixes, relative paths, `..` segments and guest paths. A seeded fast-check property compares nested paths, file URLs and guest paths in both mount orders.

### INV-06: Injection-free file transport

File operations (`readFile`, `writeFile`, `access`, `mkdir`, `detectImageMimeType`) never interpolate file paths or file content into a shell command string. Paths pass as discrete positional argv parameters. `writeFile` streams UTF-8 content over `stdin` so payloads avoid `ARG_MAX` limits and quote issues. The underlying stdin and stdout byte transport also preserves arbitrary binary bytes (for example, image reads via `readFile`).

Formal predicate:

```text
# Tool-level text round trip (WriteOperations.writeFile / EditOperations.writeFile accept string):
for all readable, writable regular file path p in ValidPosixPaths, text s in Utf8Strings:
  with no intervening modification to p:
    writeFile(p, s) followed by readFile(p) returns bytes equal to Buffer.from(s, "utf-8")
    and no substring of p or s executes as shell syntax in the guest

# Transport-level binary round trip:
for all readable, writable regular file path p in ValidPosixPaths, payload b in ByteBuffers:
  with no intervening modification to p:
    writeBytes(p, b) followed by readFile(p) returns bytes equal to b
    and no substring of p or b executes as shell syntax in the guest
```

Verification:

- [Operation tests](../test/operations.test.ts) check argv boundaries and bytes sent to the executor. The live suite writes over 1 MiB of UTF-8 to a filename containing shell punctuation, compares the mounted file and reads its last line through Pi.

### INV-07: Complete guest process-group cancellation

Each `bash` and `user_bash` invocation records the guest process group ID (`$$`) in a per-command file under `/tmp` before `exec` of the guest shell. On `AbortSignal` or `timeout`, the extension sends `SIGTERM` and then `SIGKILL` to `-<pgid>` via `container exec` and deletes the `/tmp` pgid file. The extension runs the cleanup kill as UID 0 when possible so `sudo` children terminate too.

Formal predicate:

```text
after bash.exec() rejects with "aborted" or "timeout:<N>":
  for all proc in guestProcesses: proc.pgid != execPgid
  and not existsInGuest("/tmp/.pi-exec-<id>.pgid")
```

Verification:

- Live Apple Container test that spawns child processes (`sleep 60 & sleep 61 & wait`), triggers abort or timeout, and checks that the recorded PIDs are absent from `/proc` and the tracking files are gone.

### INV-08: Lifecycle state machine and single-flight start

Each Pi session allocates a unique container name (`pi-sandbox-<id>`). Concurrent `ensureRunning()` calls share one startup promise. A failed start returns to `IDLE` only after confirmed removal or absence. If cleanup is uncertain, the manager stays in `STOPPING`, blocks tool execution and lets `shutdown()` retry removal.

Formal predicate:

```text
allowedTransitions = {
  (IDLE, STARTING),
  (STARTING, RUNNING),
  (STARTING, IDLE),
  (STARTING, STOPPING),
  (RUNNING, STOPPING),
  (STOPPING, IDLE)
}

at all times: activeContainerCount(manager) <= 1

for N concurrent ensureRunning() calls from IDLE:
  containerRunCallCount <= 1

after a failed start or replacement startup:
  (state == IDLE and containerExists(failedContainerId) == false)
  or (state == STOPPING and toolExecutionBlocked)

after shutdown() resolves:
  state == IDLE
  and containerExists(sessionContainerId) == false
  and a second shutdown() call succeeds with zero CLI calls
```

Verification:

- [Lifecycle tests](../test/container.test.ts) control the completion of concurrent starts, removals, replacements and shutdowns, including cleanup failures.
- The live suite checks that `container list --all` contains the VM before shutdown and omits it afterwards.

### INV-09: Symlink boundary safety

Symlink resolution obeys two strict rules across the host-guest boundary:

1. Mount roots (`cwd` and every extra mount source) resolve once through host `realpath` at validation time. The extension rejects broken symlinks and symlinks to non-directories and displays canonical host paths in `/sandbox status`.
2. Every `read`, `write`, `edit`, `bash`, and `user_bash` tool invocation and UI render (`execute`, `renderCall`, and `renderResult`) performs purely lexical path translation across the full execution and render call stack. Neither extension code nor Pi helper code calls host `fs.realpath`, `fs.stat`, `fs.lstat`, `fs.access`, or `fs.readFile` on tool path arguments. All symlink resolution and file reads inside `/workspace` or `/mnt/*` happen inside the Linux VM.

Pi 1.12.0 `createWriteToolDefinition` and `createEditToolDefinition` call host `realpath()` in `dist/core/tools/file-mutation-queue.js` before any custom operation runs. Pi 1.12.0 `editRenderers.renderCall` also calls `computeEditsDiff` (`dist/core/tools/renderers/edit.js`) with completed arguments, which runs asynchronous host `access` and `readFile` lookups before `execute()` starts. To uphold `INV-09`, the extension implements custom `write` and `edit` tool definitions with a purely lexical guest-path mutation queue. The custom `edit` definition overrides `renderCall` with a display-only header and renders the diff from the sandboxed `execute()` result. The `write`, `read`, and `bash` definitions keep Pi built-in renderers, which make zero host filesystem lookups. When the extension calls `createReadToolDefinition` and `createBashToolDefinition` with custom `operations` and guest `cwd` (`/workspace`), neither factory makes host filesystem lookups on tool path arguments.

Formal predicate:

```text
for all mount m:
  m.hostPath == hostRealpath(m.rawHostPath) and isDirectory(m.hostPath)

for all tool invocations and renders op in {read, write, edit, bash, user_bash}:
  hostFsPathLookupsAcrossExecuteAndRender(op) == 0
  # Only the Pi bash OutputAccumulator temp file under os.tmpdir() is exempt
  # when output exceeds either the byte limit (50 KiB) or line limit (2,000 lines).
```

Verification:

- [ESLint](../eslint.config.mjs) restricts filesystem and child process module references to `io.ts` and forbids the host tool helpers throughout `src/`.
- Full-stack instrumentation tests that spy on `node:fs` and `node:fs/promises` (`realpath`, `stat`, `lstat`, `access`, `open`, `readFile`, `writeFile`) across complete `execute()` calls and `renderCall` / `renderResult` calls with completed arguments (after async preview tasks settle) for `read`, `write`, `edit`, `bash`, and `user_bash` and assert zero host path lookups.
- Unit tests for host symlink mounts (directory target, file target, broken link).
- A live test points a workspace symlink at a temporary host file outside the mounts and checks that guest reads fail.

## Module and interface contracts

### CON-01: File tool error parity

`access(path)` rejects with an `Error` whose `code` property equals `"ENOENT"` when the path does not exist and `"EACCES"` when permissions deny access. This contract preserves Pi built-in path-spelling fallback and error messages. `mkdir(dir)` creates parent directories recursively and succeeds if `dir` already exists.

### CON-02: Shell execution contract

`bash` and `user_bash` stream combined `stdout` and `stderr` chunks through `onData` as bytes arrive. Both run inside `toGuestPath(cwd)` via `container exec -w`. Both resolve `{ exitCode }` with the exact guest status (`128 + signal` on signal termination) and reject with `Error("aborted")` on `AbortSignal` or `Error("timeout:<N>")` on timeout.

### CON-03: Mount specification and validation atomicity

Extra mount specs use `<host-path>[:ro|:rw]`, expand leading `~`, resolve relative paths against `localCwd`, and default mode to `ro`. Validation rejects missing paths, non-directories, invalid modes, and duplicate canonical host paths before any state change or container stop. A validation failure in `/sandbox mount` or `/sandbox unmount` leaves the committed mount list and active sandbox untouched.

### CON-04: Mount recreation consistency

`/sandbox mount`, `/sandbox unmount`, and `/sandbox reset` delete the old container and start a replacement container with the proposed mount list. A mount list change commits when the replacement container reaches `RUNNING`. Each successful command updates the footer status and notifies the user that container-local state outside mounted directories resets. If replacement startup fails, the manager reverts to the previous committed mount list, reports the error and follows the cleanup rules in `INV-08`. Once `IDLE`, the next `ensureRunning()` uses the previous committed mount list.

### CON-05: System prompt accuracy

In `before_agent_start`, the extension sets Pi's working directory section to `/workspace` and explains which tools run in the Linux VM, which files persist and how the macOS host shares the project. A separate section after the stable instructions lists each extra mount by guest path and mode (`ro` or `rw`). The extension keeps canonical host paths in `/sandbox status` and omits them from the prompt. Mount changes update the list on the next turn.

### CON-06: Custom image portability

For any user-supplied `--sandbox-image`, the extension never assumes a `dev` user, `sudo`, `bash`, or `setsid`. It runs as the image default user, probes `bash` with fallback to `/bin/sh`, and uses POSIX utilities (`sh`, `cat`, `mkdir`, `test`, `kill`, `rm`).

## Verification stack

| Command | Evidence | Where |
| --- | --- | --- |
| `npm run lint` | [ESLint](../eslint.config.mjs) checks promise handling, host I/O boundaries and Pi helpers. | CI and local |
| `npm run typecheck` | [Strict TypeScript](../tsconfig.json), including branded host and guest paths. | CI and local |
| `npm test` | Vitest examples, simulated CLI failures, the real Pi CLI with invalid configuration, [renderers](../test/renderer-check.ts) and [requests to a loopback provider](../test/provider-prompt.test.ts). | CI and local |
| `just integration` | [Live VM tests](../test/sandbox.integration.ts) use Apple Container with the published default image and Alpine 3.23 (`CON-06`). | Local Apple silicon Mac |

The tests exercise specific cases. They do not exhaust concurrent schedules or cover arbitrary custom images. Verify custom image compatibility separately against `CON-06`.
