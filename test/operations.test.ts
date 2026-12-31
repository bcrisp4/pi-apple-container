import { describe, expect, it } from "vitest";
import { createGuestOperations, planBashCommand, type GuestExecutor } from "../src/operations.ts";
import type { ContainerResult, ExecOptions } from "../src/container.ts";
import { createMountTable, type CanonicalHostDir } from "../src/mounts.ts";

const table = createMountTable("/work" as CanonicalHostDir, []);

function fakeExecutor(
  handler: (argv: readonly string[], options?: ExecOptions) => ContainerResult | Promise<ContainerResult>,
) {
  const calls: Array<{ argv: string[]; input?: Uint8Array }> = [];
  const executor: GuestExecutor = {
    exec: async (argv, options) => {
      calls.push({ argv: [...argv], ...(options?.input ? { input: options.input } : {}) });
      return handler(argv, options);
    },
  };
  return { executor, calls };
}

describe("guest operations", () => {
  it("passes file paths as discrete argv and streams bytes over stdin", async () => {
    const { executor, calls } = fakeExecutor((argv) => ({
      exitCode: 0,
      stdout: argv[0] === "cat" ? new Uint8Array([0, 255, 65]) : new Uint8Array(),
      stderr: new Uint8Array(),
    }));
    const operations = createGuestOperations(executor, table, { createId: () => "id" });
    await operations.write.writeBytes("/work/a file;$(touch /tmp/pwn)", new Uint8Array([0, 255, 65]));
    const read = await operations.read.readFile("/work/a file;$(touch /tmp/pwn)");
    expect([...read]).toEqual([0, 255, 65]);
    expect(calls[0]?.argv).toContain("/workspace/a file;$(touch /tmp/pwn)");
    expect(calls[0]?.input).toEqual(new Uint8Array([0, 255, 65]));
    expect(calls[0]?.argv[2]).toBe('cat > "$1"');
    expect(calls[0]?.argv.filter((argument) => argument.includes("touch /tmp/pwn"))).toEqual([
      "/workspace/a file;$(touch /tmp/pwn)",
    ]);
  });

  it("plans bash with a guest pgid file and no host environment", () => {
    const plan = planBashCommand("echo hello", "/work", "/bin/bash", "/tmp/.pi-exec-id.pgid", table.all);
    expect(plan.cwd).toBe("/workspace");
    expect(plan.args).toContain("echo hello");
    expect(plan.args).toContain("/tmp/.pi-exec-id.pgid");
    expect(plan.cancelArgs).toContain("/tmp/.pi-exec-id.pgid");
  });

  it("does not issue cleanup after an exec failure", async () => {
    const { executor, calls } = fakeExecutor((argv) => {
      if (argv[2] === "command -v bash || true") {
        return { exitCode: 0, stdout: new TextEncoder().encode("/bin/bash\n"), stderr: new Uint8Array() };
      }
      throw new Error("sandbox stopped");
    });
    const operations = createGuestOperations(executor, table, { createId: () => "id" });
    await expect(operations.bash.exec("true", "/work", { onData: () => undefined })).rejects.toThrow("sandbox stopped");
    expect(calls.some(({ argv }) => argv[0] === "rm")).toBe(false);
  });

  it("maps access failures to Pi error codes", async () => {
    const { executor } = fakeExecutor(() => ({ exitCode: 2, stdout: new Uint8Array(), stderr: new Uint8Array() }));
    const operations = createGuestOperations(executor, table, { createId: () => "id" });
    await expect(operations.read.access("/work/missing")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
