import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelTurnRequest } from "../../agent/src/model-turn.js";
import { chatGptAgentModel, createAgentSubscriptionProvider, type SubscriptionModelProviderName } from "../src/agent-subscription-provider.js";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });

const claudeFake = `
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(process.argv[1] + ".json", "utf8"));
if (args[0] === "--help") {
  console.log(config.missingSafeMode ? "--tools" : "--safe-mode --tools --strict-mcp-config --mcp-config --settings --no-session-persistence --setting-sources");
} else if (args[0] === "auth") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: config.authMethod ?? "claude.ai", apiProvider: "firstParty",
    subscriptionType: config.plan ?? "pro", configDirectory: process.env.CLAUDE_CONFIG_DIR }));
} else {
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk.toString();
  appendFileSync(config.log, JSON.stringify({ args, prompt, home: process.env.HOME, env: Object.keys(process.env) }) + "\\n");
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1,
    usage: { input_tokens: 20, output_tokens: 10 }, modelUsage: { "claude-example": {} },
    structured_output: { content: "", toolCalls: [{ name: "ontology_lookup", argumentsJson: "{}" }] } }));
}
`;

async function fixture(provider: SubscriptionModelProviderName, scenario: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "cestus-agent-subscription-test-")); directories.push(directory);
  const binary = join(directory, provider);
  const log = join(directory, "calls.jsonl");
  const model = provider === "chatgpt" ? chatGptAgentModel : "claude-example";
  const env: NodeJS.ProcessEnv = {
    HOME: directory, PATH: process.env.PATH, ANTHROPIC_API_KEY: "IGNORE_ME", OPENAI_API_KEY: "IGNORE_ME",
    CLAUDE_CONFIG_DIR: "/unrelated", NODE_OPTIONS: "IGNORE_ME"
  };
  if (provider === "chatgpt") {
    const source = await readFile(new URL("./fixtures/codex-document-fake.mjs", import.meta.url), "utf8");
    await writeFile(binary, `#!${process.execPath}\n${source}`, { mode: 0o700 });
    await copyFile(new URL("./fixtures/codex-document-tools.json", import.meta.url), binary + ".tools.json");
    await writeFile(binary + ".json", JSON.stringify({ log, output: '{"content":"","toolCalls":[{"name":"ontology_lookup","argumentsJson":"{}"}]}', ...scenario }));
    await writeFile(join(directory, "auth.json"), '{"opaque":"fixture"}', { mode: 0o600 });
    env.CESTUS_AGENT_CHATGPT_BIN = binary;
    env.CESTUS_AGENT_CHATGPT_AUTH_HOME = directory;
  } else {
    await writeFile(binary, `#!${process.execPath}\n${claudeFake}`, { mode: 0o700 });
    await writeFile(binary + ".json", JSON.stringify({ log, ...scenario }));
    await mkdir(join(directory, ".claude"));
    await writeFile(join(directory, ".claude", ".credentials.json"), '{"opaque":"fixture"}', { mode: 0o600 });
    env.CESTUS_AGENT_CLAUDE_BIN = binary;
  }
  const request: ModelTurnRequest = {
    invocationId: "inv_ontology", runId: "run_ontology", modelFamily: model,
    inputArtifactHash: `sha256:${"a".repeat(64)}`,
    credentialRef: { providerId: `provider_${provider}`, credentialRefId: `agent_credref_${provider}`, kind: "subscription-oauth" },
    messages: [{ role: "user", content: "Read approved ontology entries." }],
    tools: [{ name: "ontology_lookup", description: "Read ontology entries.", parametersJson: '{"type":"object"}' }],
    beforeTransfer: vi.fn(async () => undefined)
  };
  return { provider: createAgentSubscriptionProvider({ provider, model, env }), request, log };
}

describe("agent subscription providers", () => {
  it("maps a qualified ChatGPT app-server turn into a proposed Cestus tool call", async () => {
    const { provider, request, log } = await fixture("chatgpt");
    const reply = await provider.invokeTurn(request);
    expect(reply).toMatchObject({ message: { toolCalls: [{ name: "ontology_lookup" }] }, usage: { inputUnits: 20, outputUnits: 10 } });
    expect(request.beforeTransfer).toHaveBeenCalledOnce();
    const calls = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(calls.filter(call => !call.fixture && call.method === "turn/start")).toHaveLength(1);
    expect(calls.find(call => !call.fixture && call.method === "thread/start").params.dynamicTools).toEqual([]);
  });

  it.runIf(process.platform === "linux")("uses only a verified Claude subscription in an isolated child process", async () => {
    const { provider, request, log } = await fixture("claude");
    const reply = await provider.invokeTurn(request);
    expect(reply).toMatchObject({ message: { toolCalls: [{ name: "ontology_lookup" }] }, usage: { inputUnits: 20, outputUnits: 10 } });
    expect(request.beforeTransfer).toHaveBeenCalledOnce();
    const call = JSON.parse((await readFile(log, "utf8")).trim());
    expect(call.args).toEqual(expect.arrayContaining(["--safe-mode", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--max-turns", "1"]));
    expect(call.env).not.toEqual(expect.arrayContaining(["ANTHROPIC_API_KEY"]));
    expect(call.env).not.toEqual(expect.arrayContaining(["NODE_OPTIONS"]));
    expect(JSON.parse(call.prompt)).toEqual({ messages: request.messages, tools: request.tools });
    await expect(access(call.home)).rejects.toThrow();
  });

  it.runIf(process.platform === "linux")("does not send a prompt on API auth, a managed plan, or a stale approval", async () => {
    for (const scenario of [{ authMethod: "api_key" }, { plan: "team" }, { missingSafeMode: true }, {}]) {
      const { provider, request, log } = await fixture("claude", scenario);
      await expect(provider.invokeTurn({ ...request, beforeTransfer: async () => { throw new Error("stale approval"); } })).rejects.toThrow();
      await expect(access(log)).rejects.toThrow();
    }
  });
});
