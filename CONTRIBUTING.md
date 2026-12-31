# Contributing

## First check

With Node.js 22.19 or later and npm, run these commands from a clean checkout on Linux or macOS. The portable suite uses the pinned Pi CLI, a loopback provider and temporary directories. It needs no Apple Container service or provider account.

```sh
npm ci --ignore-scripts
npm run check
```

CI runs these commands on Node 22.19.0, 24 and 26. The install skips dependency lifecycle scripts. `npm run check` runs ESLint, TypeScript and Vitest. With [just](https://github.com/casey/just) installed, `just check` runs the same checks.

For live testing use an Apple silicon Mac running macOS 26 or later. Install [Pi](https://github.com/earendil-works/pi) and [Apple Container](https://github.com/apple/container), then start the service with `container system start`.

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

For normal installation, see the [quick start](README.md#quick-start). To test a checkout without changing your installed packages, load it for one session from a test project. `--no-extensions` disables automatic discovery so an installed copy won't load alongside it.

```bash
pi --no-extensions -e ~/src/pi-apple-container
```

Apple Container pulls the published image on first use. To test Dockerfile changes, build and select the local image explicitly.

```bash
(cd ~/src/pi-apple-container && just build-image)
pi --no-extensions -e ~/src/pi-apple-container --sandbox-image pi-sandbox:latest
```

Work in a feature branch and Git worktree under `.agents/worktrees/<task>/`. Direct pushes to `main` fail under the branch ruleset.

## Local checks

For changes to the image, shell scripts or workflows, run the relevant checks with [hadolint](https://github.com/hadolint/hadolint), ShellCheck and [uv](https://docs.astral.sh/uv/).

```bash
hadolint Dockerfile
shellcheck scripts/*.sh
uvx zizmor .github/workflows
uvx --from actionlint-py actionlint
```

## Upgrading Pi

1. Update the exact Pi development versions together and regenerate the lockfile with npm. Keep [Pi-provided packages](https://pi.dev/docs/latest/packages) in `peerDependencies` with `"*"` so Pi supplies them at runtime.
2. Check the installed SDK's tool factories and renderers against [INV-09](docs/invariants.md#inv-09-symlink-boundary-safety). The tests import two internal SDK modules for prompt and renderer checks. Review any changes to those imports.
3. Run `npm run check` and `just integration`. The [CLI test](test/index.test.ts) loads the package by directory, the [provider test](test/provider-prompt.test.ts) checks what the model receives and the [renderer check](test/renderer-check.ts) watches host filesystem calls.
4. Verify a live session and update the tested Pi version in the README.

## Tests and verification

Run `just integration` locally with Apple Container running. The tests use the published default image. The suite uses temporary projects and disposable VMs, including one it removes mid-session to check failure handling. It needs no provider credentials. CI runs the portable checks only.

Write a failing test first for any change to behaviour that callers rely on. Prefer real-path tests against Apple Container over mocks of the `container` CLI.

Verify changes in a live Pi session with `pi --no-extensions -e <worktree-path>`:

1. Confirm `read`, `write`, `edit`, `bash`, and `!` run inside the Linux VM.
2. Confirm host paths outside `/workspace` and explicit extra mounts stay unreachable.
3. Confirm tool calls fail closed when the container or `container-apiserver` stops.

## Pull requests

1. Create a feature branch from `main`.
2. Commit your changes and push the branch to `origin`.
3. Open a pull request to `main`.
4. Confirm `CI OK`, `Build image`, `Dependency review`, and CodeQL checks pass.
5. Resolve all review threads and squash merge.
