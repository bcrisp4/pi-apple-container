# Contributing

## Prerequisites

1. For development on Linux or macOS, install Node.js 22.19 or later, npm and [just](https://github.com/casey/just).
2. To run the integration tests, use an Apple silicon Mac running macOS 26 or later. Install [Apple Container](https://github.com/apple/container) and start it with `container system start`.
3. For `just check-repo`, install [hadolint](https://github.com/hadolint/hadolint), ShellCheck, [jq](https://jqlang.org/) and [uv](https://docs.astral.sh/uv/).

Run `just ci` from a fresh checkout. Use `just check` as you work and `just --list` to see all available commands.

## Project layout

| Path | Contents |
| --- | --- |
| `DESIGN.md` | Approved architecture, interfaces, threat model, and milestones. |
| `docs/invariants.md` | Numbered security invariants (`INV-*`), module contracts (`CON-*`), and verification stack. |
| `SECURITY.md` | Vulnerability report process and security boundary scope. |
| `.github/` | CI, image publishing, CodeQL, dependency review, Dependabot, and PR template. |
| `scripts/setup-github.sh` | Idempotent GitHub repository settings and ruleset script. |
| `src/` | Pi TypeScript extension modules. `index.ts` registers Pi tools, events, flags and commands. `session.ts` owns startup, shutdown and the committed mounts. |
| `justfile` | Local development, checks and release preparation. |
| `Dockerfile` | Default Ubuntu 26.04 LTS sandbox image, built with `just build-image`, rebuilt daily and scanned for fixable HIGH/CRITICAL OS CVEs with Trivy, and published to `ghcr.io/bcrisp4/pi-apple-container` on `main` and `v*` tags. |

## Develop safely

For normal installation, see the [quick start](README.md#quick-start). To try your changes, run this from the extension checkout and point it at a test project. Pi mounts that project read-write.

```sh
just dev ~/src/my-test-project
```

This uses the Pi CLI installed by `just ci` and loads this checkout for one session. It disables extension discovery so an installed copy won't load alongside it. Apple Container pulls the published image on first use.

To try a Dockerfile change, build the image locally and pass it to Pi.

```sh
just build-image
just dev ~/src/my-test-project --sandbox-image pi-sandbox:latest
```

Work in a feature branch and Git worktree under `.agents/worktrees/<task>/`. Direct pushes to `main` fail under the branch ruleset.

## Local checks

`just ci` replaces `node_modules` with the versions in `package-lock.json`, skips install scripts and runs `just check`. GitHub runs the same Node.js checks on 22.19.0, 24 and 26. Locally you use your installed Node.js version.

You don't need Apple Container installed or an inference provider configured in Pi to run these tests. They use the project's pinned Pi CLI, a local test server and temporary directories.

| Command | When to use it |
| --- | --- |
| `just install` | Reinstall locked dependencies without running checks. |
| `just check` | Check formatting, lint, types and tests with the installed dependencies. |
| `just format` | Apply Prettier's formatting changes. |
| `just lint`, `just typecheck`, `just test` | Run ESLint, TypeScript or Vitest individually. |
| `just check-repo` | Run `just check` plus the Dockerfile, script and workflow checks. |
| `just check-image`, `just check-scripts`, `just check-workflows` | Run one group of repository checks. The script checks include a simulated image push. |

## Upgrading Pi

1. Update the exact Pi development versions together and regenerate the lockfile with npm. Keep [Pi-provided packages](https://pi.dev/docs/latest/packages) in `peerDependencies` with `"*"` so Pi supplies them at runtime.
2. Check the installed SDK's tool factories and renderers against [INV-09](docs/invariants.md#inv-09-symlink-boundary-safety). The tests import two internal SDK modules for prompt and renderer checks. Review any changes to those imports.
3. Run `just check` and `just integration`. The [CLI test](test/index.test.ts) loads the package by directory, the [provider test](test/provider-prompt.test.ts) checks what the model receives and the [renderer check](test/renderer-check.ts) watches host filesystem calls.
4. Verify a live session and update the tested Pi version in the README.

## Tests and verification

Run `just integration` on your Mac with Apple Container running. The tests use the published default image and `alpine:3.23` to check the default user and `/bin/sh` fallback. They create temporary projects and disposable VMs, including one they remove mid-session to check how the extension handles a failure. You don't need a provider account. CI skips these tests.

Write a failing test first for any change to behaviour that callers rely on. Prefer real-path tests against Apple Container over mocks of the `container` CLI.

Verify changes in a live Pi session with `just dev ~/src/my-test-project`:

1. Confirm `read`, `write`, `edit`, `bash`, and `!` run inside the Linux VM.
2. Confirm host paths outside `/workspace` and explicit extra mounts stay unreachable.
3. Confirm tool calls fail closed when the container or `container-apiserver` stops.

### Mutation audit

Run `just mutation-audit` after changing mount or VM lifecycle logic. Stryker makes small changes to `src/mounts.ts` and `src/container.ts` and reruns the relevant portable tests. The script installs Stryker and writes a focused Vitest configuration in a temporary copy so your checkout and installed dependencies stay untouched.

Review surviving changes for behaviour a caller could observe. For example, would the tests catch a mount path with a comma in a parent directory? Add a regression test for each real gap. CI runs those tests on every PR.

The [advisory workflow](.github/workflows/mutation-audit.yml) also runs the audit on Node 24 for PRs that touch mount or lifecycle code, the related portable tests or the audit itself. Open the workflow summary for scores and surviving mutations. Download the `mutation-report` artifact within seven days and open `mutation.html` to inspect the changes. The audit does not block merges. A score threshold can miss a single unsafe change and penalise changes that preserve behaviour.

## Release checklist

1. In a release PR, update `package.json` and the lockfile with `just bump X.Y.Z` if the version has changed. Add a non-empty `## [X.Y.Z]` section to [CHANGELOG.md](CHANGELOG.md). Pi uses the package version to display changes.
2. Run `just ci` and `just integration`. Run `just package vX.Y.Z` and inspect the archive and notes under `dist/`.
3. After the PR merges and checks pass, fetch `origin/main`. Tag the reviewed merge commit with `git tag -a vX.Y.Z <commit> -m "Release vX.Y.Z"`. Check the target with `git show vX.Y.Z`.
4. Push only that tag with `git push origin refs/tags/vX.Y.Z`. The Image workflow checks main history, the version and changelog, scans and publishes the image, then creates a GitHub release. Only tag pushes can publish versioned images. The workflow stops before pushing any image tags if the GitHub release already exists or its absence cannot be confirmed. The package stays private on npm.
5. [Verify the signed archive and image](SECURITY.md#verify-a-release) and test a clean install with `pi -e git:github.com/bcrisp4/pi-apple-container@vX.Y.Z --sandbox-image ghcr.io/bcrisp4/pi-apple-container:vX.Y.Z`. Use a new version for corrections to published releases.

## Pull requests

1. Create a feature branch from `main`.
2. Commit your changes and push the branch to `origin`.
3. Open a pull request to `main`.
4. Confirm `CI OK`, `Build image`, `Dependency review`, and CodeQL checks pass.
5. Resolve all review threads and squash merge.
