# Contributing

## Prerequisites

1. Use an Apple silicon Mac on macOS 26 or later.
2. Install [Apple Container](https://github.com/apple/container) and start the service with `container system start`.
3. Install [Pi](https://github.com/earendil-works/pi), Node.js 22 or later, and [just](https://github.com/casey/just).
4. Install [`hadolint`](https://github.com/hadolint/hadolint), `shellcheck`, and [uv](https://docs.astral.sh/uv/) to run workflow, script, and Dockerfile checks locally.
5. Build the default sandbox image with `just build-image`.

## Project layout

| Path | Contents |
| --- | --- |
| `DESIGN.md` | Approved architecture, interfaces, threat model, and milestones. |
| `docs/invariants.md` | Numbered security invariants (`INV-*`), module contracts (`CON-*`), and verification stack. |
| `SECURITY.md` | Vulnerability report process and security boundary scope. |
| `.github/` | CI, image publishing, CodeQL, dependency review, Dependabot, and PR template. |
| `scripts/setup-github.sh` | Idempotent GitHub repository settings and ruleset script. |
| `src/` | Pi TypeScript extension modules. `index.ts` registers the tools, flags, and `/sandbox` command (`status`, `mount`, `unmount`, `reset`). |
| `justfile` | Local lint, typecheck, and test tasks. |
| `Dockerfile` | Default Ubuntu 26.04 LTS sandbox image, built with `just build-image`, rebuilt daily and scanned for fixable HIGH/CRITICAL OS CVEs with Trivy, and published to `ghcr.io/bcrisp4/pi-apple-container` on `main` and `v*` tags. |

## Develop safely

Build the default sandbox image first. `pi-sandbox:latest` is a local image name: Apple Container resolves it to `docker.io/library/pi-sandbox:latest` and tries to pull it if it is absent.

```bash
just build-image
```

Then load the extension explicitly with `-e` so regular Pi sessions stay unaffected:

```bash
pi -e ~/src/pi-apple-container
```

If startup fails because the default image is missing, run `just build-image`. To use the published image instead of building locally, pass the fully qualified reference:

```bash
pi -e ~/src/pi-apple-container --sandbox-image ghcr.io/bcrisp4/pi-apple-container:latest
```

Work in a feature branch and Git worktree under `.agents/worktrees/<task>/`. Direct pushes to `main` fail under the branch ruleset.

## Local checks

Run all checks that apply before you open a pull request. CI runs the same checks.

```bash
hadolint Dockerfile
shellcheck scripts/*.sh
uvx zizmor .github/workflows
uvx --from actionlint-py actionlint
```

Run `npm ci` and `just check` for lint, typechecking and unit tests.

## Tests and verification

Run `just integration` locally with Apple Container running and `pi-sandbox:latest` built. The suite uses temporary projects and disposable VMs, including one it removes mid-session to check failure handling. It needs no provider credentials. CI runs the portable checks only.

Write a failing test first for any change to behaviour that callers rely on. Prefer real-path tests against Apple Container over mocks of the `container` CLI.

Verify changes in a live Pi session with `pi -e <worktree-path>`:

1. Confirm `read`, `write`, `edit`, `bash`, and `!` run inside the Linux VM.
2. Confirm host paths outside `/workspace` and explicit extra mounts stay unreachable.
3. Confirm tool calls fail closed when the container or `container-apiserver` stops.

## Pull requests

1. Create a feature branch from `main`.
2. Commit your changes and push the branch to `origin`.
3. Open a pull request to `main`.
4. Confirm `CI OK`, `Build image`, `Dependency review`, and CodeQL checks pass.
5. Resolve all review threads and squash merge.
