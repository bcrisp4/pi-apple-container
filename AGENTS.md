# pi-apple-container

A Pi extension that routes `read`, `write`, `edit`, `bash`, and `user_bash` (`!`) into an ephemeral Apple Container Linux VM. Read [DESIGN.md](DESIGN.md) and [CONTRIBUTING.md](CONTRIBUTING.md) first.

## Before you change

| Change | Read first | Reason |
| --- | --- | --- |
| Pi integration or SDK upgrades | [Provider test](test/provider-prompt.test.ts), [renderer check](test/renderer-check.ts) | Exercise the installed SDK and assert what the model or user receives. Handwritten Pi fixtures can hide API changes. |
| Mounts or path translation | [docs/invariants.md](docs/invariants.md) (`INV-02`, `INV-05`, `INV-09`, `CON-03`), [SECURITY.md](SECURITY.md) | Path translation, directory validation, and lexical symlink rules enforce the host filesystem boundary. |
| File tool operations (`read`, `write`, `edit`) | [docs/invariants.md](docs/invariants.md) (`INV-01`, `INV-06`, `INV-09`, `CON-01`) | File transport must avoid shell injection, host `node:fs` calls, and silent fallback. |
| Container lifecycle or `exec` | [docs/invariants.md](docs/invariants.md) (`INV-01`, `INV-03`, `INV-04`, `INV-07`, `INV-08`, `CON-02`, `CON-04`) | Every tool call must fail closed, forward zero host credentials, and kill the full guest process group on abort or timeout. |
| Default `Dockerfile` or user setup | [DESIGN.md](DESIGN.md#architecture-and-technology-choices), [docs/invariants.md](docs/invariants.md) (`CON-06`) | Custom images must keep their default user and shell without extra guest binaries. |
| Workflows or rulesets | `scripts/setup-github.sh` | Required check names in `scripts/setup-github.sh` must match job `name:` fields in `.github/workflows/`. |
| New TypeScript source files (`src/*.ts`) | `.github/workflows/codeql.yml`, `scripts/setup-github.sh`, `.github/dependabot.yml` | Milestone 1 must enable `javascript-typescript` in CodeQL and the `main` ruleset, plus `npm` in Dependabot. |

## After you change

| Change | Run |
| --- | --- |
| Shell scripts (`scripts/*.sh`) | `shellcheck scripts/*.sh` |
| GitHub Actions workflows | `uvx zizmor .github/workflows && uvx --from actionlint-py actionlint` |
| Repository settings (`scripts/setup-github.sh`) | `scripts/setup-github.sh bcrisp4/pi-apple-container` |
| Extension code (`src/`, once added) | `just check` and a live session via `pi -e <worktree-path>` |
| Default `Dockerfile` or image build task (`justfile`) | `hadolint Dockerfile`, `just build-image`, and a live session via `pi -e <worktree-path>` |

## Invariants

See [docs/invariants.md](docs/invariants.md) for the full numbered invariant (`INV-01`..`INV-09`) and contract (`CON-01`..`CON-06`) specification.

- Never fall back to local host tool execution when the sandbox fails (`INV-01`), because silent fallback breaks the security boundary.
- Never forward host environment variables, `SSH_AUTH_SOCK`, or `PI_SESSION_*` paths into the sandbox (`INV-03`), because provider and SSH credentials must stay on the host.
- Always use `container run` with `--init`, never `container machine` (`INV-04`), because `container machine` mounts `$HOME` read-write and grants all Linux capabilities.
- Never call host `fs.realpath`, `fs.stat`, `fs.access`, or `fs.readFile` on tool path arguments (`INV-09`), never use Pi `createWriteTool*`, `createEditTool*`, or `withFileMutationQueue*`, and always override `edit.renderCall` with a display-only header, because Pi 1.12.0 `file-mutation-queue.js` calls host `realpath()` and `editRenderers.renderCall` reads host files via `computeEditsDiff`.
- Pin every GitHub Action to a full commit SHA with `persist-credentials: false` and workflow-level `permissions: {}`, because `zizmor` enforces least-privilege workflows.
- Work in `.agents/worktrees/<task>/` on a feature branch, because the `main` ruleset blocks direct pushes.
