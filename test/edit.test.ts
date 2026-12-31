import { describe, expect, it } from "vitest";
import {
  applyExactEdits,
  applyReplacementsToOriginal,
  readCandidates,
  withLexicalMutationQueues,
} from "../src/edit.ts";

describe("edit logic", () => {
  it("applies disjoint edits against the original content", () => {
    const applied = applyExactEdits(
      "one\ntwo\nthree\n",
      [
        { oldText: "one", newText: "ONE" },
        { oldText: "three", newText: "THREE" },
      ],
      "file.txt",
    );
    expect(applied.newContent).toBe("ONE\ntwo\nTHREE\n");
    expect(applyReplacementsToOriginal("one\ntwo\nthree\n", applied.replacements)).toBe(applied.newContent);
  });

  it("preserves CRLF outside the edited range", () => {
    const applied = applyExactEdits("one\r\ntwo\r\n", [{ oldText: "two", newText: "TWO" }], "file.txt");
    expect(applyReplacementsToOriginal("one\r\ntwo\r\n", applied.replacements)).toBe("one\r\nTWO\r\n");
  });

  it("rejects duplicate and overlapping edits", () => {
    expect(() => applyExactEdits("same same", [{ oldText: "same", newText: "x" }], "file.txt")).toThrow(/unique/);
    expect(() => applyExactEdits("ababa", [{ oldText: "aba", newText: "X" }], "test.txt")).toThrow(/unique/);
    expect(() =>
      applyExactEdits(
        "abcdef",
        [
          { oldText: "abc", newText: "x" },
          { oldText: "bcd", newText: "y" },
        ],
        "file.txt",
      ),
    ).toThrow(/overlap/);
  });

  it("provides lexical Unicode path fallbacks", () => {
    expect(readCandidates("report\u202ffinal.txt")[0]?.absolutePath).toBe("/workspace/report\u202ffinal.txt");
    expect(
      readCandidates("report\u202ffinal.txt").some(
        (candidate) => candidate.absolutePath === "/workspace/report final.txt",
      ),
    ).toBe(true);
  });

  it("serializes mutations for the same lexical path", async () => {
    const events: string[] = [];
    let release: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const first = withLexicalMutationQueues(["/workspace/a"], async () => {
      events.push("first-start");
      markStarted?.();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      events.push("first-end");
    });
    const second = withLexicalMutationQueues(["/workspace/a"], async () => {
      events.push("second");
    });
    await started;
    release?.();
    await Promise.all([first, second]);
    expect(events).toEqual(["first-start", "first-end", "second"]);
  });
});
