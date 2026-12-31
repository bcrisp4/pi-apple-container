import {
  createBashToolDefinition,
  createReadToolDefinition,
  defineTool,
  type BashOperations,
  type EditOperations,
  type EditToolDetails,
  type ReadOperations,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import path from "node:path";
import {
  applyExactEdits,
  applyReplacementsToOriginal,
  makeEditDetails,
  readCandidates,
  withLexicalMutationQueues,
  type EditReplacementInput,
} from "./edit.ts";
import { toGuestPath, type Mount } from "./mounts.ts";

const writeSchema = Type.Object({
  path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
  content: Type.String({ description: "Content to write to the file" }),
});

const editSchema = Type.Object(
  {
    path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
    edits: Type.Array(
      Type.Object({
        oldText: Type.String({ description: "Exact text for one targeted replacement" }),
        newText: Type.String({ description: "Replacement text for this targeted edit" }),
      }),
      { description: "One or more targeted replacements applied to the original file" },
    ),
  },
  {},
);

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Operation aborted");
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createSandboxReadDefinition(operations: ReadOperations) {
  return createReadToolDefinition("/workspace", { operations });
}

export function createSandboxBashDefinition(operations: BashOperations) {
  return createBashToolDefinition("/workspace", { operations, exposeSessionEnvironment: false });
}

export function createSandboxWriteDefinition(
  operations: WriteOperations,
  getMounts: () => readonly Mount[],
  ready: () => Promise<unknown>,
  inStep: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
) {
  return defineTool({
    name: "write",
    label: "write",
    description:
      "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
    promptSnippet: "Create or overwrite files",
    promptGuidelines: ["Use write only for new files or complete rewrites."],
    parameters: writeSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    async execute(_toolCallId, { path: inputPath, content }, signal) {
      await ready();
      // Pin one container generation and mount table for the whole call, including queue waits.
      return inStep(async () => {
        const guestPath = toGuestPath(inputPath, getMounts());
        return withLexicalMutationQueues([guestPath], async () => {
          throwIfAborted(signal);
          await operations.mkdir(path.posix.dirname(guestPath));
          throwIfAborted(signal);
          await operations.writeFile(guestPath, content);
          throwIfAborted(signal);
          return {
            content: [{ type: "text" as const, text: `Successfully wrote to ${inputPath}` }],
            details: undefined,
          };
        });
      });
    },
  });
}

function isSingleEdit(value: unknown): value is EditReplacementInput {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as EditReplacementInput).oldText === "string" &&
    typeof (value as EditReplacementInput).newText === "string"
  );
}

type EditInput = Static<typeof editSchema>;

function prepareEditArguments(input: unknown): EditInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input as EditInput;
  const args = input as Record<string, unknown>;
  if (typeof args.edits === "string") {
    try {
      const parsed: unknown = JSON.parse(args.edits);
      args.edits = Array.isArray(parsed) ? parsed : isSingleEdit(parsed) ? [parsed] : parsed;
    } catch {
      // Schema validation reports the malformed value.
    }
  } else if (isSingleEdit(args.edits)) {
    args.edits = [args.edits];
  }
  if (typeof args.oldText === "string" && typeof args.newText === "string") {
    const edits = Array.isArray(args.edits) ? [...args.edits] : [];
    edits.push({ oldText: args.oldText, newText: args.newText });
    const { oldText: _oldText, newText: _newText, ...rest } = args;
    return { ...rest, edits } as EditInput;
  }
  return args as EditInput;
}

export function createSandboxEditDefinition(
  operations: EditOperations,
  getMounts: () => readonly Mount[],
  ready: () => Promise<unknown>,
  inStep: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
) {
  return defineTool<typeof editSchema, EditToolDetails | undefined>({
    name: "edit",
    label: "edit",
    description:
      "Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file.",
    promptSnippet: "Make precise file edits with exact text replacement",
    promptGuidelines: [
      "Use edit for targeted changes. Batch changes to one file in a single call.",
      "Each edits[].oldText must exactly and uniquely match the original file.",
    ],
    parameters: editSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    renderShell: "self",
    prepareArguments: prepareEditArguments,
    async execute(_toolCallId, input, signal) {
      await ready();
      if (!Array.isArray(input.edits) || input.edits.length === 0) {
        throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
      }
      // Pin one container generation and mount table for the whole call, including queue waits.
      return inStep(async () => {
        const mounts = getMounts();
        const candidates = readCandidates(input.path);
        const guestCandidates = candidates.map((candidate) => ({
          candidate,
          guestPath: toGuestPath(candidate.absolutePath, mounts),
        }));
        return withLexicalMutationQueues(
          guestCandidates.map(({ guestPath }) => guestPath),
          async () => {
            throwIfAborted(signal);
            let selected: (typeof guestCandidates)[number] | undefined;
            let absence: unknown;
            for (const candidate of guestCandidates) {
              try {
                await operations.access(candidate.guestPath);
                selected = candidate;
                break;
              } catch (error) {
                if (errorCode(error) === "ENOENT") {
                  absence ??= error;
                  continue;
                }
                throw new Error(`Could not edit file: ${candidate.candidate.spelling}. ${errorText(error)}`, {
                  cause: error,
                });
              }
            }
            throwIfAborted(signal);
            if (!selected) {
              if (absence instanceof Error) throw absence;
              throw new Error(`Could not edit file: ${input.path}. No such file.`);
            }

            const buffer = await operations.readFile(selected.guestPath);
            const rawContent = buffer.toString("utf8");
            throwIfAborted(signal);
            const bom = rawContent.startsWith("\uFEFF") ? "\uFEFF" : "";
            const content = bom ? rawContent.slice(1) : rawContent;
            const applied = applyExactEdits(content, input.edits, selected.candidate.spelling);
            const finalContent = bom + applyReplacementsToOriginal(content, applied.replacements);
            const details = makeEditDetails(selected.candidate.spelling, applied);
            throwIfAborted(signal);
            await operations.writeFile(selected.guestPath, finalContent);
            throwIfAborted(signal);
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Successfully replaced ${input.edits.length} block(s) in ${selected.candidate.spelling}.`,
                },
              ],
              details,
            };
          },
        );
      });
    },
    // Display-only: the built-in edit preview reads host files and is unsafe here.
    renderCall(args, theme) {
      return new Text(`${theme.fg("toolTitle", theme.bold("edit"))} ${theme.fg("accent", args.path)}`, 0, 0);
    },
    renderResult(result, _options, theme, context) {
      if (context.isError) {
        const output = result.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        return new Text(output ? theme.fg("error", output) : "", context.outputPad, 0);
      }
      const diff = result.details?.diff;
      return new Text(diff ?? "", context.outputPad, 0);
    },
  });
}
