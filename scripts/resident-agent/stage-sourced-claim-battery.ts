import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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

async function stage() {
  const [output, count = "3", caseNumber = "001", ...extra] = process.argv.slice(2);
  const samplesPerModel = Number(count);
  if (!output || extra.length || !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(samplesPerModel) ||
    (caseNumber !== "001" && caseNumber !== "002")) {
    throw new Error("Usage: tsx scripts/resident-agent/stage-sourced-claim-battery.ts NEW_OUTPUT_DIRECTORY [SAMPLES_PER_MODEL=3] [001|002]");
  }
  const suffix = caseNumber === "001" ? "" : `-${caseNumber}`;
  const fixture = JSON.parse(await readFile(new URL(`./sourced-claim-held-out${suffix}.json`, import.meta.url), "utf8"));
  const rubric = await readFile(new URL(`./sourced-claim-rubric${suffix}.md`, import.meta.url), "utf8");
  if (typeof fixture.passage !== "string" || fixture.passage.length > 2048 || hash(fixture.passage) !== fixture.passageSha256) {
    throw new Error("The frozen passage does not match its recorded hash or the runtime passage limit.");
  }
  const evidenceId = `ev_heldout_${fixture.passageSha256.slice(0, 32)}`;
  const choices = [{ id: `choice_${hash(evidenceId).slice(0, 32)}`, evidenceId, action: "propose" }];
  const turn = sourcedClaimTurnPacket(choices, [sourcedClaimPassage(evidenceId, fixture.passage)]);
  const packet = assertSourcedTurnReviewable(turn);
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: new URL(".", import.meta.url), encoding: "utf8"
  }).trim();
  const directory = resolve(output);
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, "turn-packet.json"), packet, { flag: "wx", mode: 0o600 });
  const requests = [];
  const modelSettings = [];
  for (const model of models) {
    const config = Object.hasOwn(modelConfigs, model) ? modelConfigs[model] : undefined;
    if (config === undefined) {
      modelSettings.push({ model, status: "undeclared" });
      continue;
    }
    modelSettings.push({ model, status: "declared", ...config });
    const chat = chatBody("mistral", { ...turn, modelFamily: model });
    if (typeof chat !== "object" || chat === null || Array.isArray(chat)) {
      throw new Error("Expected a Mistral chat request object.");
    }
    const body = JSON.stringify({
      ...chat,
      max_tokens: config.maxTokens,
      reasoning_effort: config.reasoningEffort
    });
    for (let sample = 1; sample <= samplesPerModel; sample++) {
      const file = `${model}.sample-${sample}.wire-body.json`;
      await writeFile(join(directory, file), body, { flag: "wx", mode: 0o600 });
      requests.push({ model, sample, file, ...fingerprint(body) });
    }
  }
  const manifest = {
    sourceCommit,
    caseId: fixture.caseId, source: fixture.source,
    passage: fingerprint(fixture.passage), rubric: fingerprint(rubric),
    packet: { file: "turn-packet.json", ...fingerprint(packet) },
    destination: byokModelProviders.mistral.endpoint, method: "POST", contentType: "application/json",
    catalog: { endpoint: "https://api.mistral.ai/v1/models", checkedOn: "2026-12-02", outputLimitListed: false },
    samplesPerModel, requestCount: requests.length, status: "staged-only", models: modelSettings, requests
  };
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(`Staged ${requests.length} requests without sending: ${directory}`);
}

await stage();
