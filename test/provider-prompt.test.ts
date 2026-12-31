import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { json } from "node:stream/consumers";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, type TestContext, vi } from "vitest";
import extension from "../src/index.ts";
import { ContainerCliPort } from "../src/io.ts";

interface ChatRequest {
  messages: { role: string; content: string }[];
}

async function startProvider(agentDir: string, onTestFinished: TestContext["onTestFinished"]) {
  const requests: ChatRequest[] = [];
  const provider = createServer((request, response) => {
    json(request)
      .then((body) => {
        requests.push(body as ChatRequest);
        const chunk = { choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] };
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      })
      .catch((error) => response.destroy(error));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  onTestFinished(() => provider[Symbol.asyncDispose]());
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("Missing provider address");

  const modelsPath = path.join(agentDir, "models.json");
  fs.writeFileSync(
    modelsPath,
    JSON.stringify({
      providers: {
        localtest: {
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          api: "openai-completions",
          apiKey: "dummy",
          models: [{ id: "test" }],
        },
      },
    }),
  );
  const modelRuntime = await ModelRuntime.create({ modelsPath, authPath: path.join(agentDir, "auth.json") });
  onTestFinished(() => modelRuntime.dispose());
  const model = modelRuntime.getModel("localtest", "test");
  if (!model) throw new Error("Local test model unavailable");
  return { requests, modelRuntime, model };
}

it("sends only the guest cwd and current sandbox mounts to the model", async ({ onTestFinished }) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-")));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  const reference = path.join(root, "reference");
  for (const dir of [cwd, agentDir, reference]) fs.mkdirSync(dir);

  vi.stubEnv("PI_OFFLINE", "1");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  vi.spyOn(ContainerCliPort.prototype, "run").mockResolvedValue({
    exitCode: 0,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const { requests, modelRuntime, model } = await startProvider(agentDir, onTestFinished);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    extensionFactories: [extension],
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    resourceLoader,
    modelRuntime,
    model,
    sessionManager: SessionManager.inMemory(cwd),
  });
  onTestFinished(() => session.dispose());
  await session.bindExtensions({});

  await session.prompt(`/sandbox mount ${reference}`);
  await session.prompt("Where can you read files?");
  await session.prompt("Which directories are read-only?");
  await session.prompt("/sandbox unmount /mnt/reference");
  await session.prompt("What changed?");

  expect(requests).toHaveLength(3);
  const bodies = requests.map((request) => JSON.stringify(request));
  for (const body of bodies) {
    expect(body).not.toContain(cwd);
    expect(body).not.toContain(reference);
  }
  expect(bodies[2]).not.toContain("/mnt/reference");

  const prompts = requests.map(({ messages }) =>
    messages
      .filter(({ role }) => role === "system" || role === "developer")
      .map(({ content }) => content)
      .join("\n"),
  );

  for (const prompt of prompts) {
    const directories = Array.from(prompt.matchAll(/<cwd>(.*?)<\/cwd>/gs), (match) => match[1]!.trim());
    expect(directories).toEqual(["/workspace"]);
    expect(prompt).toContain("macOS");
    expect(prompt).toContain("Linux VM");
  }
  expect(prompts[0]).toContain("/mnt/reference (ro)");
  expect(prompts[1]).toBe(prompts[0]);
  expect(prompts[0]!.startsWith(prompts[2]!)).toBe(true);
});
