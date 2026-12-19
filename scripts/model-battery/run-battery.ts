import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createByokModelProvider } from "../../packages/agent/src/byok-model-provider.js";
import { isAgentSecretSafeText } from "../../packages/agent/src/secret-safety.js";
import type { ModelTurnMessage, ModelTurnResult } from "../../packages/agent/src/model-turn.js";
import { ProviderInvocationError } from "../../packages/agent/src/provider.js";
import { SecretMaterial, StaticSecretStore } from "../../packages/agent/src/secret-store.js";
import { sourcedGraphReviewTool } from "../../packages/agent/src/sourced-investigation-ontology-gateway.js";
import { classifyFailure, scoreRejection } from "./classify.js";
import { loadBatteryCases } from "./load-cases.js";
import { renderScorecard } from "./scorecard.js";
import { scoreSpecialistText } from "./score-specialist.js";
import { openSourcedClaim, queuedToolContent } from "./sourced-claim.js";
import { prepareSpecialistPrompt } from "./specialist-context.js";
import { prepareSourcedWorkflow, type PreparedSourcedWorkflow } from "./sourced-workflow.js";
import { batteryModels, type AttemptScore, type BatteryCase, type FailureLayer } from "./types.js";
import { isWorkflowCase, layerFromWorkflowHandoff, scoreThroughProductionWorkflow, sourcedClaimBeforeTransfer, specialistBeforeTransfer } from "./workflow-surface.js";

export interface RunBatteryOptions {
  readonly suite: "dev" | "held-out";
  readonly models: readonly string[];
  readonly samples: number;
  readonly concurrency: number;
  readonly blind: boolean;
  readonly out: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface PreparedBatteryCase {
  readonly entry: BatteryCase;
  readonly promptText: string;
  readonly sourced?: PreparedSourcedWorkflow;
}

const root = fileURLToPath(new URL(".", import.meta.url));

export function liveEvalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CESTUS_AGENT_LIVE_EVAL === "1";
}

export function batteryRoot(): string {
  return root;
}

export async function prepareBatteryCase(entry: BatteryCase): Promise<PreparedBatteryCase> {
  if (entry.kind === "sourced-claim") {
    const opened = await openSourcedClaim(entry);
    return { entry, promptText: opened.promptText };
  }
  if (entry.kind === "timeline-builder" || entry.kind === "contradiction-finder") {
    const evidence = entry.kind === "timeline-builder"
      ? entry.items.map((item) => ({ evidenceId: item.evidenceId, narrative: item.narrative }))
      : [entry.left, entry.right];
    const sourced = await prepareSourcedWorkflow({ caseId: entry.id, runType: entry.kind, evidence });
    if (sourced.promptText.includes(entry.harnessSentinel)) throw new Error(`Prompt planted a harness judgment for ${entry.id}.`);
    return { entry, promptText: sourced.promptText, sourced };
  }
  const prompt = await prepareSpecialistPrompt(entry);
  return { entry, promptText: prompt.promptText };
}

export async function scorePreparedOutput(prepared: PreparedBatteryCase, outputText: string): Promise<FailureLayer> {
  if (prepared.entry.kind === "sourced-claim") throw new Error("Sourced claims are scored from a tool call.");
  return scoreSpecialistText(prepared.entry, outputText, prepared.sourced);
}

export async function runBattery(options: RunBatteryOptions): Promise<{ readonly jsonPath: string; readonly markdownPath: string }> {
  const models = resolveModels(options.models);
  if (!Number.isInteger(options.samples) || options.samples < 1) throw new Error("--samples must be a positive integer.");
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) throw new Error("--concurrency must be a positive integer.");
  const env = options.env ?? process.env;
  const live = liveEvalEnabled(env);
  const cases = await loadBatteryCases(join(root, options.suite));
  const prepared = [];
  for (const entry of cases) prepared.push(await prepareBatteryCase(entry));
  const attempts = live
    ? await scoreLive(prepared, models, options.samples, options.concurrency, env, {
      blind: options.blind,
      suite: options.suite
    })
    : [];
  const rendered = renderScorecard({
    status: live ? "scored" : "dry-run",
    suite: options.suite,
    blind: options.blind,
    models,
    samples: options.samples,
    cases: cases.map((entry) => ({ id: entry.id, tier: entry.tier })),
    attempts
  });
  if (options.blind && containsCaseStimulus(rendered.json + rendered.markdown, cases)) {
    throw new Error("Blind output included held-out or dev case text.");
  }
  const jsonPath = options.out;
  const markdownPath = options.out.endsWith(".json") ? `${options.out.slice(0, -5)}.md` : `${options.out}.md`;
  await mkdir(dirname(jsonPath), { recursive: true });
  await writeFile(jsonPath, rendered.json);
  await writeFile(markdownPath, rendered.markdown);
  return { jsonPath, markdownPath };
}

export function resolveModels(models: readonly string[]): readonly string[] {
  const selected = models.length === 0 ? batteryModels : models;
  for (const model of selected) {
    if (!(batteryModels as readonly string[]).includes(model)) throw new Error(`Unknown battery model ${model}.`);
  }
  return [...selected];
}

async function scoreLive(
  prepared: readonly PreparedBatteryCase[],
  models: readonly string[],
  samples: number,
  concurrency: number,
  env: NodeJS.ProcessEnv,
  policy: TracePolicy
): Promise<AttemptScore[]> {
  const jobs = prepared.flatMap((item) => models.flatMap((model) =>
    Array.from({ length: samples }, (_, index) => ({ item, model, sample: index + 1 }))
  ));
  return mapPool(jobs, concurrency, async (job) => {
    const started = Date.now();
    const layer = await isolateAttempt(async () => {
      try {
        return await scoreJob(job.item, job.model, job.sample, env, policy);
      } catch (error) {
        traceFailure(env, {
          caseId: job.item.entry.id,
          model: job.model,
          sample: job.sample,
          layer: layerFromThrown(error),
          detail: safeTraceText(error instanceof Error ? error.message : String(error), 500)
        }, policy);
        throw error;
      }
    });
    const latencyMs = Date.now() - started;
    console.error(`[battery] ${job.item.entry.id} ${job.model} s${job.sample} ${layer} ${latencyMs}ms`);
    return {
      caseId: job.item.entry.id,
      tier: job.item.entry.tier,
      model: job.model,
      sample: job.sample,
      layer,
      latencyMs
    };
  });
}

interface TracePolicy {
  readonly blind?: boolean;
  readonly suite?: "dev" | "held-out";
}

export function traceFailure(env: NodeJS.ProcessEnv, record: {
  readonly caseId?: string;
  readonly model?: string;
  readonly sample?: number;
  readonly layer: FailureLayer;
  readonly detail?: string;
  readonly excerpt?: string;
}, policy: TracePolicy = {}): void {
  if (policy.blind === true || policy.suite === "held-out") return;
  const path = env.CESTUS_BATTERY_TRACE;
  if (path === undefined || path.length === 0 || record.layer === "pass") return;
  const detail = record.detail === undefined ? undefined : safeTraceText(record.detail, 500);
  const excerpt = record.excerpt === undefined ? undefined : safeTraceText(record.excerpt, 4000);
  const line = JSON.stringify({
    ...record,
    ...(detail === undefined ? {} : { detail }),
    ...(excerpt === undefined ? {} : { excerpt })
  });
  if (!isAgentSecretSafeText(line)) return;
  appendFileSync(path, line + "\n");
}

function safeTraceText(value: string, max: number): string {
  const stripped = value.replace(/Bearer\s+\S+/gi, "[redacted]").slice(0, max);
  return isAgentSecretSafeText(stripped) ? stripped : "[redacted]";
}

async function scoreJob(item: PreparedBatteryCase, model: string, sample: number, env: NodeJS.ProcessEnv, policy: TracePolicy): Promise<FailureLayer> {
  const provider = createByokModelProvider({
    provider: "mistral",
    model,
    secretStore: secretStore(env)
  });
  if (item.entry.kind === "sourced-claim") {
    const opened = await openSourcedClaim(item.entry);
    const gate = await sourcedClaimBeforeTransfer({
      packet: opened,
      passage: item.entry.passage,
      caseId: item.entry.id,
      model
    });
    const beforeTransfer = gate.beforeTransfer;
    const first = await invoke(provider, model, opened.messages, opened.tools, `${item.entry.id}:${model}:${sample}:1`, beforeTransfer);
    const call = singleToolCall(first);
    if (typeof call !== "string") {
      return traced(env, item, model, sample, call, "sourced-claim tool call was not one graph review", first.message.content, policy);
    }
    const summary = opened.turns === 2
      ? (await invoke(provider, model, [
        ...opened.messages,
        first.message,
        { role: "tool", callId: first.message.toolCalls[0]!.id, content: queuedToolContent() }
      ], opened.tools, `${item.entry.id}:${model}:${sample}:2`, beforeTransfer)).message.content
      : undefined;
    return traced(env, item, model, sample, await opened.score(call, summary), "sourced-claim score", `${call}\n${summary ?? ""}`, policy);
  }
  if (isWorkflowCase(item.entry)) {
    const scored = await scoreThroughProductionWorkflow({ entry: item.entry, model, env });
    if (!scored.modelInvoked) throw new Error(`${item.entry.id} workflow returned before the model call.`);
    const rejected = layerFromWorkflowHandoff(scored);
    if (rejected !== undefined) {
      return traced(env, item, model, sample, rejected, scored.failureDetail, scored.outputText, policy);
    }
    return traced(env, item, model, sample, await scorePreparedOutput(item, scored.outputText), "specialist text score", scored.outputText, policy);
  }
  const live = await prepareSourcedWorkflow({
    caseId: item.entry.id,
    runType: item.entry.kind,
    evidence: item.sourced!.evidence.map((itemEvidence) => ({ evidenceId: itemEvidence.evidenceId, narrative: itemEvidence.narrative }))
  });
  if (live.promptText.includes(item.entry.harnessSentinel)) throw new Error(`Prompt planted a harness judgment for ${item.entry.id}.`);
  const beforeTransfer = await specialistBeforeTransfer({
    ledger: live.ledger,
    model,
    promptArtifact: live.promptArtifact,
    evidenceId: live.transferEvidence[0]!.evidenceId,
    narrative: live.evidence[0]!.narrative,
    runId: live.runId,
    taskId: live.taskId,
    boundEvidence: live.transferEvidence
  });
  const result = await invoke(
    provider,
    model,
    [{ role: "user", content: live.promptText }],
    [],
    `${item.entry.id}:${model}:${sample}`,
    beforeTransfer
  );
  return traced(env, item, model, sample, await scorePreparedOutput(item, result.message.content), "sourced workflow text score", result.message.content, policy);
}

function traced(
  env: NodeJS.ProcessEnv,
  item: PreparedBatteryCase,
  model: string,
  sample: number,
  layer: FailureLayer,
  detail: string,
  excerpt: string,
  policy: TracePolicy
): FailureLayer {
  traceFailure(env, { caseId: item.entry.id, model, sample, layer, detail, excerpt }, policy);
  return layer;
}

function singleToolCall(result: ModelTurnResult): string | FailureLayer {
  const calls = result.message.toolCalls;
  const call = calls[0];
  if (calls.length !== 1 || call === undefined || call.name !== sourcedGraphReviewTool.name) {
    return classifyFailure({ format: true });
  }
  return call.argumentsJson;
}

async function invoke(
  provider: ReturnType<typeof createByokModelProvider>,
  model: string,
  messages: readonly ModelTurnMessage[],
  tools: readonly { readonly name: string; readonly description: string; readonly parametersJson: string }[],
  sampleKey: string,
  beforeTransfer: () => Promise<void>
): Promise<ModelTurnResult> {
  const fingerprint = JSON.stringify({ messages, tools });
  return provider.invokeTurn({
    invocationId: `inv_${createHash("sha256").update(sampleKey).digest("hex").slice(0, 32)}`,
    runId: "run_battery_live",
    modelFamily: model,
    inputArtifactHash: `sha256:${createHash("sha256").update(fingerprint).digest("hex")}`,
    credentialRef: {
      credentialRefId: "agent_credref_mistral",
      providerId: "provider_mistral",
      kind: "api-key-bearer"
    },
    messages,
    tools,
    beforeTransfer
  });
}

function secretStore(env: NodeJS.ProcessEnv) {
  const key = env.MISTRAL_AI_API_KEY;
  if (key === undefined || key.length === 0) throw new Error("MISTRAL_AI_API_KEY is missing.");
  return new StaticSecretStore({ agent_credref_mistral: SecretMaterial.fromRuntimeValue(key) });
}

export async function isolateAttempt(run: () => Promise<FailureLayer>): Promise<FailureLayer> {
  try {
    return await run();
  } catch (error) {
    return layerFromThrown(error);
  }
}

function layerFromThrown(error: unknown): FailureLayer {
  if (error instanceof ProviderInvocationError || isTransportError(error)) return classifyFailure({ transport: true });
  return scoreRejection(error);
}

function isTransportError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /timeout|aborted|network|fetch|ENOTFOUND|ECONN|socket/i.test(text);
}

function containsCaseStimulus(output: string, cases: readonly BatteryCase[]): boolean {
  for (const entry of cases) {
    const chunks = stimulus(entry).filter((value) => value.length >= 24);
    if (chunks.some((chunk) => output.includes(chunk))) return true;
  }
  return false;
}

function stimulus(entry: BatteryCase): string[] {
  switch (entry.kind) {
    case "sourced-claim": return [entry.passage, entry.question ?? ""];
    case "prr-negotiation": return [entry.narrative, entry.replySubject];
    case "investigation-planner": return [entry.narrative];
    case "evidence-triage": return entry.records.map((record) => record.narrative);
    case "timeline-builder": return entry.items.map((item) => item.narrative);
    case "contradiction-finder": return [entry.left.narrative, entry.right.narrative];
    case "report-builder": return entry.records.map((record) => record.narrative);
    default: return [];
  }
}

async function mapPool<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function run(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await worker(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
  return results;
}
