# Pi Apple Container Sandbox Design

- Author: Ben
- Status: Approved
- Created: 2026-12-29
- Updated: 2026-12-29

## Objective

This extension runs Pi agent file operations and shell commands inside an ephemeral Apple Container Linux VM while Pi stays on the host.

## Background

Pi executes `read`, `write`, `edit`, `bash`, and `!` commands directly as the host macOS user without approval prompts. A bad command or prompt injection in repository files can read host credentials, modify files outside the project directory, or alter host state.

Whole-process containerization puts Pi inside a container, which complicates host terminal integration, session storage, and provider authentication. Tool-delegation examples such as Gondolin require QEMU and pass host environment variables into the guest. Apple Container runs on Apple silicon macOS and provides one lightweight Linux VM per container through `Virtualization.framework`.

## Guiding principle

Daily sandbox use must add minimal friction and keep a real isolation boundary. If the sandbox slows down normal work, the developer turns it off and runs unsandboxed on the host.

The extension implements one default sandbox model instead of multiple user-selectable modes. When that model trades isolation for ergonomics, the documentation states every caveat in plain language.

## Goals

- Isolate agent code execution and file operations from host files outside the project directory and explicit extra mounts.
- Keep LLM provider credentials, SSH keys, and host environment variables on the host and out of the sandbox.
- Provide one default workflow with zero manual file sync between the host editor and the sandbox.
- Fail closed on every sandbox error so the harness never falls back to host execution.
- Support Go, Rust, Python, and general Linux development in the default sandbox image.

## Non-goals

- This extension does not isolate the Pi host process, other Pi extensions, or MCP servers. Those components run on the host.
- This extension does not provide a multi-user or multi-tenant security boundary. It targets one developer on one Apple silicon MacBook.
- This extension does not attach to existing containers. Shared containers leak state across projects.
- This extension does not support Intel Macs, Linux hosts, Windows hosts, or macOS versions before macOS 26.
- This extension does not implement `ls`, `find`, or `grep` tool overrides in v1. The agent uses `bash` with `rg`, `fd`, and standard utilities.
- This extension does not expose multiple workspace sync modes such as copy-in/copy-out or OverlayFS.

## Missing features

The v1 design excludes these items on purpose:

- Fine-grained outbound network allowlists. In v1, the sandbox receives unrestricted outbound network access on the default `vmnet` network.
- Host-side credential proxy for Git and package registries. In v1, the sandbox holds no Git or SSH credentials, so the user runs `git push` and private fetches on the host.
- Persistent toolchain cache volumes. In v1, package and compiler caches inside the sandbox disappear when the session ends.
- Project-level configuration files (for example `.pi/sandbox.toml`). In v1, the user passes CLI flags or uses `/sandbox` commands.
- Automatic removal of orphaned `pi-sandbox-*` containers after a `SIGKILL` crash of Pi. In v1, the user deletes leaked containers with `container rm`.

## Interfaces

### Installation and activation

Install the extension once. Pi loads it automatically in subsequent sessions.

```bash
pi install git:github.com/bcrisp4/pi-apple-container
```

When Pi loads the extension, the extension activates sandbox mode and displays a footer status:

```text
Sandbox: pi-sandbox-a1b2c3 (/workspace, 1 extra mount)
```

### CLI flags

The extension registers four CLI flags:

- `--sandbox-image <ref>`: Container image reference. Default: `ghcr.io/bcrisp4/pi-apple-container:latest`.
- `--sandbox-mount <spec>`: Comma-separated extra host directories in `<host-path>[:ro|:rw]` format. Mode defaults to `ro`.
- `--sandbox-cpus <count>`: CPU count for the sandbox VM. Default: `4`.
- `--sandbox-memory <size>`: RAM limit for the sandbox VM. Default: `4g`.

Example launch:

```bash
pi \
  --sandbox-mount "$HOME/vendor/apple-container,$HOME/tmp/scratch:rw" \
  --sandbox-cpus 4 \
  --sandbox-memory 4g
```

### Slash commands

The extension registers `/sandbox` with four subcommands:

- `/sandbox status`: Print container ID, state, image, CPU and RAM limits, and all mounts.
- `/sandbox mount <host-path>[:ro|:rw]`: Validate the host directory, add it to the mount list, and recreate the sandbox.
- `/sandbox unmount <host-or-guest-path>`: Remove an extra mount and recreate the sandbox.
- `/sandbox reset`: Delete and recreate the sandbox with the current image and mounts.

Apple Container fixes mounts at container creation time. Therefore `/sandbox mount` and `/sandbox unmount` recreate the sandbox and notify the user that container-local state outside mounted directories resets.

### Path translation

The extension mounts the project directory read-write at `/workspace`. It mounts each extra mount at `/mnt/<basename>` and appends `-2`, `-3`, and so on on basename collisions.

For every tool call, the extension translates paths with longest-prefix match:

| Input path | Guest path |
|---|---|
| `src/main.rs` | `/workspace/src/main.rs` |
| `/Users/ben/src/demo/src/main.rs` | `/workspace/src/main.rs` |
| `/Users/ben/vendor/apple-container/README.md` | `/mnt/apple-container/README.md` |
| `/Users/ben/.ssh/id_ed25519` | `/Users/ben/.ssh/id_ed25519` (absent in guest) |
| `/etc/os-release` | `/etc/os-release` |

## Architecture and technology choices

```mermaid
flowchart LR
    User["User (macOS TUI)"] --> Pi["Pi Host Process"]
    Pi --> Ext["pi-apple-container Extension"]
    Ext -->|"read / write / edit / bash / ! "| CLI["container CLI"]
    CLI --> API["container-apiserver (XPC)"]
    API --> VM["Ephemeral Linux VM (Virtualization.framework)"]
    HostFS["Host Project Dir + Extra Mounts"] <-->|"virtiofs"| VM
```

The extension overrides the built-in `read` and `bash` tools through `createReadToolDefinition` and `createBashToolDefinition` with custom `operations` and guest `cwd` (`/workspace`). For `write` and `edit`, the extension implements custom tool definitions with a purely lexical guest-path mutation queue. The `write` tool omits custom renderers so Pi applies its built-in renderer. The `edit` tool overrides `renderCall` with a display-only header and renders the diff from the sandboxed `execute()` result. Pi 1.12.0 `createWriteToolDefinition` and `createEditToolDefinition` call host `realpath()` inside `file-mutation-queue.js`. Pi 1.12.0 `editRenderers.renderCall` also reads host files via `computeEditsDiff`. Both violate `INV-09` in [docs/invariants.md](docs/invariants.md). All four tools delegate work to `container exec` against one session container (`sleep infinity`). The extension also intercepts `user_bash` (`!` and `!!`) through the same `BashOperations` object. In `before_agent_start`, the extension sets the prompt's working directory to `/workspace`, explains the macOS host and Linux VM boundary, and lists the active mounts and persistence rules.

| Concern | Choice | Rationale | Swap cost |
|---|---|---|---|
| Isolation engine | Apple `container` CLI | Apple Container runs one hardware VM per container via `Virtualization.framework` on Apple silicon. It runs on the host today. | Moderate. `container.ts` wraps all CLI calls behind one manager interface, so another runtime (Docker, OrbStack, Gondolin) replaces one module. |
| Pi tool integration | `createReadToolDefinition` and `createBashToolDefinition` with custom `operations`, custom `write` and `edit` definitions with a lexical guest-path mutation queue, and display-only `edit.renderCall` | This approach preserves built-in schemas, truncation, image support, and TUI presentation without the host `realpath()` in Pi 1.12.0 `file-mutation-queue.js` or the host file read in `editRenderers.renderCall` (`INV-09`). | Low. This choice follows the documented Pi extension API. |
| File transport for `read`, `write`, `edit` | `container exec` with raw stdout and stdin pipes | Raw pipes avoid shell-escape bugs and `ARG_MAX` limits on large files. Custom images need zero extra binaries. | Low. `operations.ts` contains this logic. A persistent guest agent over a Unix socket can replace per-call `exec` later. |
| Default sandbox image | `ubuntu:26.04` (Resolute Raccoon) + `bash`, `git`, `ripgrep`, `fd-find`, `curl`, `jq`, `file`, `sudo`, `python3`, `build-essential`, Go, Rust, `uv` | This image covers Go, Rust, Python, and Linux tooling on the latest Ubuntu LTS. | Low. `--sandbox-image` accepts any OCI image. |
| Guest user model | Non-root `dev` user with passwordless `sudo` in default image. Custom images keep their default user. | A non-root user avoids root-user quirks in `cargo`, `git`, and dev tools and can run `sudo apt-get install`. | Low. One Dockerfile change. |
| Container lifecycle | Ephemeral per Pi session (`session_start` to `session_shutdown`) | Deletion on exit reclaims guest RAM and sparse disk images. It also prevents cross-session drift and concurrent-session conflicts. | Moderate. Persistent containers add state reconciliation and reset commands. |
| Task runner | `just` (`justfile`) | This tool matches the user preference for local image build and test commands. | Trivial. Plain shell commands. |

## Security

See [docs/invariants.md](docs/invariants.md) for the formal invariants (`INV-01`..`INV-09`), module contracts (`CON-01`..`CON-06`), and verification stack that enforce these mitigations.

### Threat 1: Agent reads host secrets or files outside the project

An agent command or prompt injection tries to read `~/.ssh`, `~/.aws`, `~/.pi/agent/auth.json`, or other repositories.

- The extension mounts no host path except the project directory and explicit extra mounts into the sandbox VM.
- The extension sets `exposeSessionEnvironment: false` on `bash` and forwards zero host environment variables into `container run` or `container exec`.
- The extension never enables `--ssh` agent forwarding and never mounts `~/.gitconfig` or `~/.ssh`.

### Threat 2: Agent breaks out of container to host OS

Malicious code or a compromised dependency tries to escape Linux container isolation.

- Apple Container runs each sandbox in a separate Linux VM under macOS `Virtualization.framework`, not a shared kernel.
- Apple Container applies default OCI restricted Linux capabilities and masked `/proc` and `/sys` paths.
- The extension uses `container run` with `--init`, never `container machine`.

### Threat 3: Sandbox failure causes silent fallback to host

`container-apiserver` stops, the image does not exist, or the sandbox VM crashes mid-session.

- Every overridden tool and `user_bash` handler calls the sandbox manager without a local fallback path.
- Any container startup or `exec` failure returns an explicit error to the model or user.

### Threat 4: User pastes an agent-authored command into `!`

The user runs a command from agent output with `!` in Pi.

- The extension intercepts `user_bash` and routes all `!` and `!!` commands into the sandbox VM.
- Both the user and the agent see the same Linux filesystem, installed packages, and isolation boundary.

### Threat 5: Agent poisons files inside the mounted project directory (accepted caveat)

The extension mounts the project directory read-write, so the agent can edit `.git/hooks`, `justfile`, `Makefile`, or `.envrc` inside that directory. If the user later runs `git commit` or a build script on the host, that code executes on the host.

- The extension documents this boundary in `README.md`.
- Extra mounts default to read-only (`ro`) so the agent cannot modify reference directories.
- The user reviews `git diff` on the host before host hooks or build scripts run.

### Threat 6: Non-sandboxed host extensions or MCP tools

Other Pi extensions or MCP servers run inside the host Pi process and bypass these tool overrides.

- The user keeps the active toolset small and loads trusted extensions.
- Whole-process isolation stays outside the scope of this extension.

## Milestones

Milestones follow ROI order so each step delivers a demoable sandbox increment.

- Milestone 1: Minimal fail-closed sandbox. Build `container.ts`, `mounts.ts`, `operations.ts`, and `index.ts` against `ubuntu:26.04` with `read`, `write`, `edit`, `bash`, `user_bash`, optional startup extra mounts, and footer status. Verify that host files outside `/workspace` and explicit extra mounts stay unreachable and that tool calls fail closed when `container-apiserver` stops.
- Milestone 2: Default dev image and image build task. Add `Dockerfile` (`ubuntu:26.04` with `dev` user, passwordless `sudo`, Go, Rust, `uv`, and core CLI tools) and extend `justfile` with `just build-image`. Verify `go test`, `cargo test`, `uv`, and `sudo apt-get` inside a Pi session.
- Milestone 3: `/sandbox` management. Add `/sandbox status`, `/sandbox mount`, `/sandbox unmount`, and `/sandbox reset`, including mid-session directory validation and system prompt mount updates.
- Milestone 4: Automated tests and documentation. Add integration tests for path translation, fail-closed errors, mount recreation, and abort or timeout cancellation. Write `README.md` with explicit security caveats.

## Closed issues and alternatives considered

### Workspace mount: read-write bind mount vs. file copy vs. OverlayFS

- Choice: Read-write bind mount of the project directory.
- Rejected file copy: File copy causes slow startup on large repositories and breaks live file edits between the macOS editor and Pi.
- Rejected OverlayFS: OverlayFS requires `CAP_SYS_ADMIN` (or a custom init image) and breaks live two-way host editor visibility. Linux also leaves behavior undefined when the host edits files under a live lowerdir.

### Container lifecycle: ephemeral per session vs. persistent per project

- Choice: Ephemeral per Pi session.
- Rejected persistent per project: Persistent containers keep mutated OS state across sessions and conflict when two Pi sessions open one repository. They also accumulate unreturned guest RAM and sparse disk images under Apple Container.

### Guest privileges: non-root with `sudo` vs. root vs. `--cap-drop ALL` + `--read-only`

- Choice: Non-root `dev` user with passwordless `sudo`, default OCI capabilities, and writable rootfs.
- Rejected root user: Root execution causes ownership and tool warnings in `cargo`, `git`, and language toolchains.
- Rejected `--read-only` rootfs and `--cap-drop ALL`: Those flags break ad-hoc `apt-get install` and toolchain cache writes to `$HOME`. `Virtualization.framework` already enforces the VM boundary.

### `user_bash` (`!` commands): sandbox vs. host

- Choice: Route `user_bash` into the sandbox.
- Rejected host execution: Host execution causes environment mismatch between user and agent. It also turns copy-pasted agent commands into a host execution risk.

### Alternative isolation tools

- Whole Pi inside Docker or Apple Container: This model gives the strongest boundary. It loses native host Pi TUI ergonomics and requires provider credentials or a credential proxy inside the container.
- Gondolin example extension: Gondolin requires QEMU and Node 23.6+ and forwards host environment variables by default. Apple Container uses native `Virtualization.framework` and runs on the host today.

### Guest process cancellation on abort or timeout

- Choice: Record the guest process group ID in a per-command file in `/tmp` before `exec` of the shell. On abort or timeout, send `SIGTERM` and then `SIGKILL` to that process group via `container exec`. Run the cleanup kill as UID 0 when possible so `sudo` children terminate too.
- Verified behavior: Apple Container starts each `container exec` command as its own process group leader (PID equals PGID and SID). A `SIGTERM` to the host `container exec` process terminates the top guest shell and orphans child processes under PID 1. A `SIGKILL` to the host `container exec` process leaves both the shell and child processes active in the VM.
- Rejected host-only signal forwarding: Host-only signals leak child processes inside the sandbox VM.

### Ubuntu 26.04 LTS and `sudo` under default capabilities

- Choice: Use `ubuntu:26.04` with a non-root `dev` user and passwordless `sudo`.
- Verified behavior: `ubuntu:26.04` (`Ubuntu 26.04.1 LTS`, Resolute Raccoon) pulls and boots on `linux/arm64`. A non-root `dev` user executes `sudo whoami` as `root` under Apple Container default capabilities without extra `--cap-add` flags.

## Open issues

None.
