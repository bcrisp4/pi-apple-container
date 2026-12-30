import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const sourceRoot = path.resolve("src");
const forbidden = [
  { pattern: /from\s+["']node:fs(?:\/promises)?["']|from\s+["']fs(?:\/promises)?["']/, files: ["operations.ts", "mounts.ts"], reason: "INV-09: file tools must not use host fs" },
  { pattern: /createLocalBashOperations|createWriteTool|createEditTool|withFileMutationQueue/, reason: "INV-01/INV-09: host execution and host mutation queues are forbidden" },
];

async function filesUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(target));
    else if (entry.name.endsWith(".ts")) files.push(target);
  }
  return files;
}

let failed = false;
for (const file of await filesUnder(sourceRoot)) {
  const source = await readFile(file, "utf8");
  const relative = path.relative(sourceRoot, file);
  for (const rule of forbidden) {
    if (rule.files && !rule.files.includes(relative)) continue;
    if (rule.pattern.test(source)) {
      console.error(`${relative}: ${rule.reason}`);
      failed = true;
    }
  }
}

if (failed) process.exitCode = 1;
