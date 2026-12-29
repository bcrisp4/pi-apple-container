# pi-apple-container

A Pi extension that routes `read`, `write`, `edit`, `bash`, and `user_bash` (`!`) into an ephemeral Apple Container Linux VM. Read [DESIGN.md](DESIGN.md) and [CONTRIBUTING.md](CONTRIBUTING.md) first.

## Before you change

| Change | Read first | Reason |
| --- | --- | --- |
| Mounts or path translation | [DESIGN.md](DESIGN.md#path-translation), [SECURITY.md](SECURITY.md) | Path translation and directory validation enforce the host filesystem boundary. |
| Container lifecycle or `exec` | [DESIGN.md](DESIGN.md#closed-issues-and-alternatives-considered) | Every tool call must fail closed and cancel the entire guest process group on abort or timeout. |
| Default `Dockerfile` or user setup | [DESIGN.md](DESIGN.md#architecture-and-technology-choices) | Custom images must keep their default user and shell without extra guest binaries. |
| Workflows or rulesets | `scripts/setup-github.sh` | Required check names in `scripts/setup-github.sh` must match job `name:` fields in `.github/workflows/`. |
| New TypeScript source files (`src/*.ts`) | `.github/workflows/codeql.yml`, `scripts/setup-github.sh`, `.github/dependabot.yml` | Milestone 1 must enable `javascript-typescript` in CodeQL and the `main` ruleset, plus `npm` in Dependabot. |

## After you change

| Change | Run |
| --- | --- |
| Shell scripts (`scripts/*.sh`) | `shellcheck scripts/*.sh` |
| GitHub Actions workflows | `uvx zizmor .github/workflows && uvx --from actionlint-py actionlint` |
| Repository settings (`scripts/setup-github.sh`) | `scripts/setup-github.sh bcrisp4/pi-apple-container` |
| Extension code (`src/`, once added) | `just check` and a live session via `pi -e <worktree-path>` |

## Invariants

- Never fall back to local host tool execution when the sandbox fails, because silent fallback breaks the security boundary.
- Never forward host environment variables, `SSH_AUTH_SOCK`, or `PI_SESSION_*` paths into the sandbox, because provider and SSH credentials must stay on the host.
- Always use `container run` with `--init`, never `container machine`, because `container machine` mounts `$HOME` read-write and grants all Linux capabilities.
- Pin every GitHub Action to a full commit SHA with `persist-credentials: false` and workflow-level `permissions: {}`, because `zizmor` enforces least-privilege workflows.
- Work in `.agents/worktrees/<task>/` on a feature branch, because the `main` ruleset blocks direct pushes.
