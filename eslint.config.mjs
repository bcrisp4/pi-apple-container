import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

const forbiddenTools = /^(createLocalBashOperations|createWriteTool|createEditTool|withFileMutationQueue)/;
const hostTools = {
  selector: `:matches(Identifier[name=${forbiddenTools}], Literal[value=${forbiddenTools}])`,
  message: "INV-01/09: use guest operations and the lexical mutation queue.",
};
const hostIO = {
  selector: String.raw`Literal[value=/^(node:)?(fs(\/promises)?|child_process)$/]`,
  message: "INV-09: keep host filesystem and process access in io.ts.",
};

export default defineConfig(
  {
    files: ["src/**/*.ts", "test/**/*.ts", "vitest.config.ts"],
    extends: [tseslint.configs.base],
    languageOptions: { parserOptions: { projectService: true } },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
  {
    files: ["src/**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
      "no-restricted-syntax": ["error", hostTools, hostIO],
    },
  },
  {
    files: ["src/io.ts"],
    rules: { "no-restricted-syntax": ["error", hostTools] },
  },
);
