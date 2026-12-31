#!/usr/bin/env bash
# Run only portable tests against mutated code. Keep Stryker out of the project dependency tree.
set -euo pipefail

cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R src test package.json package-lock.json tsconfig.json "$work/"
cd "$work"
npm ci --ignore-scripts --no-fund --no-audit
npm install --ignore-scripts --no-save --no-fund --no-audit \
  @stryker-mutator/core@10.3.0 @stryker-mutator/vitest-runner@10.3.0

cat > vitest.config.ts <<'EOF'
export default { test: { include: ["test/{mounts,container,sandbox-command}.test.ts"] } };
EOF
cat > stryker.config.json <<'EOF'
{
  "mutate": ["src/mounts.ts", "src/container.ts"],
  "testRunner": "vitest",
  "coverageAnalysis": "perTest",
  "concurrency": 4,
  "timeoutMS": 3000,
  "reporters": ["clear-text"]
}
EOF
node_modules/.bin/stryker run
