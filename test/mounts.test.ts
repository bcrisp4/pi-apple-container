import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalMountDirectory } from "../src/io.ts";
import {
  createMountTable,
  guestPath,
  parseMountSpec,
  parseMountSpecs,
  toGuestPath,
  type CanonicalHostDir,
} from "../src/mounts.ts";

const host = (value: string) => value as CanonicalHostDir;

describe("mounts", () => {
  it("refuses sensitive mount roots even through a symlink", async ({ onTestFinished }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-home-"));
    onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
    for (const dir of [".ssh", ".pi"]) fs.mkdirSync(path.join(home, dir));
    const alias = path.join(home, "alias");
    fs.symlinkSync(path.join(home, ".ssh"), alias);
    for (const source of ["/", home, path.join(home, ".pi"), alias]) {
      await expect(canonicalMountDirectory(source, home)).rejects.toThrow(/sensitive host path/);
    }
  });

  it("uses the deepest mount and respects path segment boundaries", () => {
    const table = createMountTable(host("/a"), [
      { hostPath: host("/a/b"), guestPath: guestPath("/mnt/b"), mode: "ro" },
      { hostPath: host("/a/b/c"), guestPath: guestPath("/mnt/c"), mode: "rw" },
    ]);

    expect(toGuestPath("/a/b/c/file.txt", table.all)).toBe("/mnt/c/file.txt");
    expect(toGuestPath("/a/app/file.txt", table.all)).toBe("/workspace/app/file.txt");
    expect(toGuestPath("/a/b-secrets/file.txt", table.all)).toBe("/workspace/b-secrets/file.txt");
  });

  it("resolves relative paths in the guest and is idempotent", () => {
    const table = createMountTable(host("/Users/ben/src/demo"), []);
    expect(toGuestPath("src/main.rs", table.all)).toBe("/workspace/src/main.rs");
    expect(toGuestPath("/workspace/src/main.rs", table.all)).toBe("/workspace/src/main.rs");
    expect(toGuestPath("/etc/os-release", table.all)).toBe("/etc/os-release");
    expect(toGuestPath("../outside", table.all)).toBe("/outside");
  });

  it("parses mount modes and expands paths without touching the filesystem", () => {
    expect(parseMountSpec("~/vendor:rw", "/work", "/Users/ben")).toEqual({
      hostPath: "/Users/ben/vendor",
      mode: "rw",
    });
    expect(parseMountSpecs("relative, /tmp:ro", "/work", "/Users/ben")).toEqual([
      { hostPath: "/work/relative", mode: "ro" },
      { hostPath: "/tmp", mode: "ro" },
    ]);
    expect(() => parseMountSpec("/tmp:invalid", "/work", "/Users/ben")).toThrow(/mode/);
  });

  it("assigns unique guest names for duplicate basenames", () => {
    const table = createMountTable(host("/work"), [
      { hostPath: host("/one/shared"), guestPath: undefined, mode: "ro" },
      { hostPath: host("/two/shared"), guestPath: undefined, mode: "rw" },
    ]);
    expect(table.extras.map((mount) => mount.guestPath)).toEqual(["/mnt/shared", "/mnt/shared-2"]);
  });
});
