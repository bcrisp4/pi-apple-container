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
  @stryker-mutator/core@10.3.0 @stryker-mutator/vitest-runner@10.3.0 mutation-testing-metrics@3.8.4

cat > vitest.config.ts <<'EOF'
export default {
  test: {
    include: ["test/{mounts,container,sandbox-command}.test.ts"],
    // Vitest's automatic GitHub reporter would publish every intentional failure.
    reporters: ["default"],
  },
};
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

if [[ -z "${GITHUB_STEP_SUMMARY:-}" ]]; then
  node_modules/.bin/stryker run
  exit 0
fi

node_modules/.bin/stryker run --reporters clear-text,html,json
cp reports/mutation/mutation.html "$RUNNER_TEMP/mutation.html"

node --input-type=module >> "$GITHUB_STEP_SUMMARY" <<'EOF'
import { readFileSync } from "node:fs";
import { calculateMutationTestMetrics } from "mutation-testing-metrics";

const report = JSON.parse(readFileSync("reports/mutation/mutation.json", "utf8"));
const { systemUnderTestMetrics: total } = calculateMutationTestMetrics(report);
console.log("## Mutation audit (advisory)\n");
console.log("| File | Score | Killed | Survived | No coverage | Timed out |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: |");
for (const { name, metrics: m } of [...total.childResults, total]) {
  console.log(`| ${name || "All files"} | ${m.mutationScore.toFixed(2)}% | ${m.killed} | ${m.survived} | ${m.noCoverage} | ${m.timeout} |`);
}
console.log("\nDownload the mutation-report artifact to inspect each change.");
for (const [file, { mutants }] of Object.entries(report.files)) {
  const survivors = mutants.filter(m => m.status === "Survived");
  if (!survivors.length) continue;
  console.log(`\n<details><summary>${file} · ${survivors.length} surviving mutations</summary>\n`);
  for (const m of survivors) {
    console.log(`- Line ${m.location.start.line}, column ${m.location.start.column} (${m.mutatorName})`);
  }
  console.log("\n</details>");
}
EOF
