import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { byokModelProviders, chatBody } from "../../packages/agent/src/byok-model-provider.js";
import { sourcedClaimPassage, sourcedClaimTurnPacket } from "../../packages/agent/src/sourced-investigation-ontology-gateway.js";
import { assertSourcedTurnReviewable } from "../../packages/agent/src/sourced-investigation-turn-transfer.js";

const models = [
  "mistral-large-4",
  "deepseek-v4-1-flash-1017",
  "zai-glm-5-3",
  "zai-glm-5-3-flash",
  "zai-glm-5-4"
];
type ModelConfig = {
  readonly reasoningEffort: "high" | "max";
  readonly maxTokens: number;
  readonly maxTokensSource: { readonly kind: "hosted-output-cap" | "fallback"; readonly detail: string };
  readonly maxContextLength: number;
};
const unlistedOutputCap = { kind: "fallback", detail: "Mistral /v1/models lists context only; no verified hosted output cap." } as const;
const modelConfigs: Readonly<Partial<Record<string, ModelConfig>>> = {
  "mistral-large-4": { reasoningEffort: "high", maxTokens: 32768, maxTokensSource: unlistedOutputCap, maxContextLength: 1048576 },
  "deepseek-v4-1-flash-1017": { reasoningEffort: "max", maxTokens: 32768, maxTokensSource: unlistedOutputCap, maxContextLength: 1048576 },
  "zai-glm-5-3": { reasoningEffort: "max", maxTokens: 32768, maxTokensSource: unlistedOutputCap, maxContextLength: 1048576 },
  "zai-glm-5-3-flash": { reasoningEffort: "max", maxTokens: 32768, maxTokensSource: unlistedOutputCap, maxContextLength: 1048576 },
  "zai-glm-5-4": {
    reasoningEffort: "max",
    maxTokens: 131072,
    maxTokensSource: { kind: "hosted-output-cap", detail: "Mistral Cloud documents 128K output: https://mistral.ai/news/glm-5-4/" },
    maxContextLength: 1048576
  }
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const fingerprint = (value: string) => ({ bytes: Buffer.byteLength(value), sha256: hash(value) });

const heldOutSet = ["003", "004", "005", "007", "008"];
const questionSet = ["009", "010", "011", "012", "013"];
const whitespaceSet = ["014", "015", "016", "017", "018"];
const whitespaceSetSendDelayMs = 30_000;
const frozenSamplesPerModel = 3;
const withdrawnCase = {
  caseId: "i4-conditional-plan-006",
  status: "withdrawn",
  reason: 'The unchanged credential gate falsely flags "authorization for staff".',
  requestsSent: 0
} as const;

export function sourcedClaimCaseNumbers(selector: string): readonly string[] {
  if (selector === "set") return heldOutSet;
  if (selector === "question-set") return questionSet;
  if (selector === "whitespace-set") return whitespaceSet;
  if (selector === "006") throw new Error(`Case 006 is withdrawn. ${withdrawnCase.reason} No requests were sent.`);
  if (["001", "002", ...heldOutSet, ...questionSet, ...whitespaceSet].includes(selector)) return [selector];
  throw new Error(`Unknown sourced-claim case selector: ${selector}`);
}

type FrozenCase = {
  caseId: string;
  source: string;
  passage: string;
  passageSha256: string;
  question?: string;
  rubric: string;
};

async function loadCase(caseNumber: string): Promise<FrozenCase> {
  const suffix = caseNumber === "001" ? "" : `-${caseNumber}`;
  const fixture = JSON.parse(await readFile(new URL(`./sourced-claim-held-out${suffix}.json`, import.meta.url), "utf8"));
  const rubric = await readFile(new URL(`./sourced-claim-rubric${suffix}.md`, import.meta.url), "utf8");
  return { ...fixture, rubric };
}

function prepareCase(fixture: FrozenCase) {
  if (typeof fixture.passage !== "string" || fixture.passage.length > 2048 || hash(fixture.passage) !== fixture.passageSha256) {
    throw new Error("The frozen passage does not match its recorded hash or the runtime passage limit.");
  }
  const evidenceId = `ev_heldout_${fixture.passageSha256.slice(0, 32)}`;
  const choices = [{ id: `choice_${hash(evidenceId).slice(0, 32)}`, evidenceId, action: "propose" }];
  const turn = sourcedClaimTurnPacket(choices, [sourcedClaimPassage(evidenceId, fixture.passage)], fixture.question);
  const packet = assertSourcedTurnReviewable(turn);
  return { fixture, turn, packet };
}

export async function stageSourcedClaimBattery(
  output: string, samplesPerModel: number, fixtures: readonly FrozenCase[], sourceCommit: string, asSet: boolean,
  withdrawals: readonly (typeof withdrawnCase)[] = [], sendDelayMs?: number
) {
  if (!Number.isSafeInteger(samplesPerModel) || samplesPerModel < 1 || !fixtures.length ||
    (!asSet && fixtures.length !== 1) || fixtures.some(({ caseId }) => !/^[a-z0-9-]+$/.test(caseId)) ||
    new Set(fixtures.map(({ caseId }) => caseId)).size !== fixtures.length) {
    throw new Error("Expected unique case IDs and a positive sample count.");
  }
  const prepared = fixtures.map(prepareCase);
  const directory = resolve(output);
  await mkdir(directory, { mode: 0o700 });
  const modelSettings = models.map(model => {
    const config = Object.hasOwn(modelConfigs, model) ? modelConfigs[model] : undefined;
    return config === undefined ? { model, status: "undeclared" } as const : { model, status: "declared", ...config } as const;
  });
  const requests = [];
  const cases = [];
  for (const { fixture, turn, packet } of prepared) {
    const { caseId, source, passage, question, rubric } = fixture;
    const prefix = asSet ? `${caseId}.` : "";
    const packetFile = `${prefix}turn-packet.json`;
    await writeFile(join(directory, packetFile), packet, { flag: "wx", mode: 0o600 });
    cases.push({ caseId, source, ...(question === undefined ? {} : { question }), passage: fingerprint(passage), rubric: fingerprint(rubric),
      packet: { file: packetFile, ...fingerprint(packet) } });
    for (const config of modelSettings) {
      if (config.status === "undeclared") continue;
      const { model } = config;
      const chat = chatBody("mistral", { ...turn, modelFamily: model });
      if (typeof chat !== "object" || chat === null || Array.isArray(chat)) {
        throw new Error("Expected a Mistral chat request object.");
      }
      const body = JSON.stringify({ ...chat, max_tokens: config.maxTokens, reasoning_effort: config.reasoningEffort });
      for (let sample = 1; sample <= samplesPerModel; sample++) {
        const file = `${prefix}${model}.sample-${sample}.wire-body.json`;
        await writeFile(join(directory, file), body, { flag: "wx", mode: 0o600 });
        requests.push({ caseId, model, sample, file, ...fingerprint(body) });
      }
    }
  }
  const metadata = {
    destination: byokModelProviders.mistral.endpoint, method: "POST", contentType: "application/json",
    catalog: { endpoint: "https://api.mistral.ai/v1/models", checkedOn: "2026-12-02", outputLimitListed: false },
    samplesPerModel, requestCount: requests.length, status: "staged-only", models: modelSettings
  };
  const manifest = asSet
    ? { sourceCommit, cases, withdrawnCases: withdrawals, ...metadata,
      ...(sendDelayMs === undefined ? {} : { sendDelayMs }),
      totalInputBytes: requests.reduce((sum, request) => sum + request.bytes, 0), requests }
    : { sourceCommit, ...cases[0]!, ...metadata, requests: requests.map(({ caseId, ...request }) => request) };
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return manifest;
}

export function parseSourcedClaimStageArgs(args: readonly string[]) {
  const [output, count = String(frozenSamplesPerModel), selector = "001", ...extra] = args;
  if (!output || extra.length) {
    throw new Error("Usage: tsx scripts/resident-agent/stage-sourced-claim-battery.ts NEW_OUTPUT_DIRECTORY [3] [001..005|007..018|set|question-set|whitespace-set]");
  }
  const caseNumbers = sourcedClaimCaseNumbers(selector);
  if (count !== String(frozenSamplesPerModel)) {
    throw new Error(`The frozen rubric requires exactly ${frozenSamplesPerModel} samples per model.`);
  }
  return { output, samplesPerModel: frozenSamplesPerModel, asSet: caseNumbers.length > 1,
    caseNumbers, withdrawals: selector === "set" ? [withdrawnCase] : [],
    sendDelayMs: selector === "whitespace-set" ? whitespaceSetSendDelayMs : undefined };
}

async function main() {
  const { output, samplesPerModel, asSet, caseNumbers, withdrawals, sendDelayMs } = parseSourcedClaimStageArgs(process.argv.slice(2));
  const fixtures = await Promise.all(caseNumbers.map(loadCase));
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: new URL(".", import.meta.url), encoding: "utf8"
  }).trim();
  const manifest = await stageSourcedClaimBattery(
    output, samplesPerModel, fixtures, sourceCommit, asSet, withdrawals, sendDelayMs
  );
  console.log(`Staged ${manifest.requestCount} requests without sending: ${resolve(output)}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
