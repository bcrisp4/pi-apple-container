set positional-arguments

image := "pi-sandbox:latest"

# Check formatting, lint, types and tests using installed dependencies.
check:
    npm run check

# Reinstall locked dependencies and run the same Node.js checks as CI.
ci: install && check

# Replace node_modules from the lockfile without running install scripts.
install:
    npm ci --ignore-scripts

# Apply Prettier to sources, tests and configuration.
format:
    npm run format

# Run ESLint.
lint:
    npm run lint

# Run the TypeScript compiler without emitting files.
typecheck:
    npm run typecheck

# Run tests that don't need Apple Container.
test:
    npm test

# Start the pinned Pi CLI in a test project with this checkout loaded.
dev project *args:
    root="$PWD"; cd -- "$1" && shift && exec "$root/node_modules/.bin/pi" --no-extensions -e "$root" "$@"

# Run the live VM tests on an Apple silicon Mac.
integration:
    npm test -- --mode integration

# Build the local sandbox image with Apple Container.
build-image:
    container build -t {{quote(image)}} .

# Run all local checks that don't need a VM, including repository tooling.
check-repo: check check-image check-scripts check-workflows

# Lint the Dockerfile.
check-image:
    hadolint Dockerfile

# Lint shell scripts and test image publication without pushing anything.
check-scripts:
    shellcheck scripts/*.sh test/push-image.sh
    bash test/push-image.sh

# Check GitHub Actions workflows.
check-workflows:
    uvx zizmor .github/workflows
    uvx --from actionlint-py actionlint

# Audit mount and lifecycle tests in a temporary checkout.
mutation-audit:
    scripts/mutation-audit.sh

# Update the package and lockfile versions without creating a commit or tag.
bump version:
    npm version --no-git-tag-version --ignore-scripts -- "$1"

# Build the archive and release notes in dist/ for a tag such as v0.1.0.
package tag:
    scripts/package-release.sh "$1"
