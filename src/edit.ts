import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateDiffString, generateUnifiedPatch, type EditToolDetails } from "@earendil-works/pi-coding-agent";

export interface EditReplacementInput {
  readonly oldText: string;
  readonly newText: string;
}

export interface TextReplacement {
  readonly matchIndex: number;
  readonly matchLength: number;
  readonly newText: string;
}

export interface AppliedEdits {
  readonly baseContent: string;
  readonly newContent: string;
  readonly replacements: readonly TextReplacement[];
}

export interface PathCandidate {
  readonly spelling: string;
  readonly absolutePath: string;
}

export function normalizeToLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** Apply normalized replacements while retaining untouched original line endings. */
export function applyReplacementsToOriginal(originalContent: string, replacements: readonly TextReplacement[]): string {
  let crlfBefore = 0;
  let nextCrlf = originalContent.indexOf("\r\n");
  const toOriginal = (offset: number): number => {
    while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
      crlfBefore++;
      nextCrlf = originalContent.indexOf("\r\n", nextCrlf + 2);
    }
    return offset + crlfBefore;
  };
  const parts: string[] = [];
  let endsWithCr = false;
  const push = (part: string) => {
    if (part.length === 0) return;
    if (endsWithCr && part[0] === "\n") parts.push("\n");
    parts.push(part);
    endsWithCr = part[part.length - 1] === "\r";
  };
  let position = 0;
  for (const replacement of replacements) {
    const start = toOriginal(replacement.matchIndex);
    push(originalContent.slice(position, start));
    const ending = lineEndingAt(originalContent, start);
    push(ending === "\n" ? replacement.newText : replacement.newText.replaceAll("\n", ending));
    position = toOriginal(replacement.matchIndex + replacement.matchLength);
  }
  push(originalContent.slice(position));
  return parts.join("");
}

function lineEndingAt(content: string, offset: number): string {
  const lineFeed = content.indexOf("\n", offset);
  if (lineFeed === -1) {
    const previous = content.lastIndexOf("\n", offset);
    if (previous === -1) return content.includes("\r") ? "\r" : "\n";
    return content[previous - 1] === "\r" ? "\r\n" : "\n";
  }
  return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}

function countOccurrences(content: string, oldText: string): number {
  let count = 0;
  let fromIndex = 0;
  while (fromIndex <= content.length) {
    const index = content.indexOf(oldText, fromIndex);
    if (index === -1) break;
    count++;
    // Advance one character so overlapping occurrences are not hidden.
    fromIndex = index + 1;
  }
  return count;
}

export function applyExactEdits(
  content: string,
  edits: readonly EditReplacementInput[],
  displayPath: string,
): AppliedEdits {
  const normalizedContent = normalizeToLF(content);
  const normalizedEdits = edits.map((edit) => ({
    oldText: normalizeToLF(edit.oldText),
    newText: normalizeToLF(edit.newText),
  }));
  for (let index = 0; index < normalizedEdits.length; index++) {
    if (!normalizedEdits[index]?.oldText) {
      throw new Error(
        normalizedEdits.length === 1
          ? `oldText must not be empty in ${displayPath}.`
          : `edits[${index}].oldText must not be empty in ${displayPath}.`,
      );
    }
  }

  const matches = normalizedEdits.map((edit, editIndex) => {
    const matchIndex = normalizedContent.indexOf(edit.oldText);
    if (matchIndex === -1) {
      throw new Error(
        normalizedEdits.length === 1
          ? `Could not find the exact text in ${displayPath}. The old text must match exactly including all whitespace and newlines.`
          : `Could not find edits[${editIndex}] in ${displayPath}. The oldText must match exactly including all whitespace and newlines.`,
      );
    }
    const occurrences = countOccurrences(normalizedContent, edit.oldText);
    if (occurrences > 1) {
      throw new Error(
        normalizedEdits.length === 1
          ? `Found ${occurrences} occurrences of the text in ${displayPath}. The text must be unique. Please provide more context to make it unique.`
          : `Found ${occurrences} occurrences of edits[${editIndex}] in ${displayPath}. Each oldText must be unique.`,
      );
    }
    return { matchIndex, matchLength: edit.oldText.length, newText: edit.newText, editIndex };
  });
  matches.sort((left, right) => left.matchIndex - right.matchIndex);
  for (let index = 1; index < matches.length; index++) {
    const previous = matches[index - 1];
    const current = matches[index];
    if (previous && current && previous.matchIndex + previous.matchLength > current.matchIndex) {
      throw new Error(
        `edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${displayPath}. Merge them into one edit or target disjoint regions.`,
      );
    }
  }

  const replacements = matches.map(({ matchIndex, matchLength, newText }) => ({ matchIndex, matchLength, newText }));
  let newContent = normalizedContent;
  for (let index = replacements.length - 1; index >= 0; index--) {
    const replacement = replacements[index];
    if (!replacement) continue;
    newContent =
      newContent.slice(0, replacement.matchIndex) +
      replacement.newText +
      newContent.slice(replacement.matchIndex + replacement.matchLength);
  }
  if (newContent === normalizedContent) {
    throw new Error(
      normalizedEdits.length === 1
        ? `No changes made to ${displayPath}. The replacement produced identical content.`
        : `No changes made to ${displayPath}. The replacements produced identical content.`,
    );
  }
  return { baseContent: normalizedContent, newContent, replacements };
}

export function makeEditDetails(displayPath: string, applied: AppliedEdits): EditToolDetails {
  const diff = generateDiffString(applied.baseContent, applied.newContent);
  return {
    diff: diff.diff,
    patch: generateUnifiedPatch(displayPath, applied.baseContent, applied.newContent),
    ...(diff.firstChangedLine === undefined ? {} : { firstChangedLine: diff.firstChangedLine }),
  };
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function variants(value: string): string[] {
  const decomposed = value.normalize("NFD");
  return [
    value,
    value.replace(/ (AM|PM)\./gi, "\u202F$1."),
    decomposed,
    value.replace(/'/g, "\u2019"),
    decomposed.replace(/'/g, "\u2019"),
  ];
}

function spellings(value: string): string[] {
  if (value.startsWith("file://")) {
    try {
      const decoded = decodeURIComponent(new URL(value).pathname);
      return [value, ...variants(decoded), ...variants(decoded.replace(UNICODE_SPACES, " "))];
    } catch {
      return [value];
    }
  }
  return [...variants(value), ...variants(value.replace(UNICODE_SPACES, " "))];
}

/** Lexical path candidates, including Pi's common Unicode spelling fallbacks. */
export function readCandidates(inputPath: string, cwd = "/workspace"): PathCandidate[] {
  const candidates = new Map<string, PathCandidate>();
  for (const spelling of spellings(inputPath)) {
    let absolutePath: string;
    if (spelling.startsWith("file://")) {
      try {
        absolutePath = fileURLToPath(spelling);
      } catch {
        absolutePath = path.resolve(cwd, spelling);
      }
    } else {
      absolutePath = path.resolve(cwd, spelling);
    }
    if (!candidates.has(absolutePath)) candidates.set(absolutePath, { spelling, absolutePath });
  }
  return [...candidates.values()];
}

const mutationQueues = new Map<string, Promise<void>>();
let registrationQueue: Promise<void> = Promise.resolve();

/** Serialize mutations by lexical guest path without host realpath or fs lookups. */
export async function withLexicalMutationQueues<T>(filePaths: readonly string[], fn: () => Promise<T>): Promise<T> {
  const keys = [...new Set(filePaths)];
  let releaseNext: (() => void) | undefined;
  const registration = registrationQueue.then(() => {
    const currentQueues = keys.map((key) => mutationQueues.get(key) ?? Promise.resolve());
    const nextQueue = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    const currentQueue = Promise.all(currentQueues);
    const chainedQueue = currentQueue.then(() => nextQueue);
    for (const key of keys) mutationQueues.set(key, chainedQueue);
    return { currentQueue, chainedQueue };
  });
  registrationQueue = registration.then(
    () => undefined,
    () => undefined,
  );
  const { currentQueue, chainedQueue } = await registration;
  await currentQueue;
  try {
    return await fn();
  } finally {
    releaseNext?.();
    for (const key of keys) {
      if (mutationQueues.get(key) === chainedQueue) mutationQueues.delete(key);
    }
  }
}
