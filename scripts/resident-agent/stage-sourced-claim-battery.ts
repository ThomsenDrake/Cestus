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
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const fingerprint = (value: string) => ({ bytes: Buffer.byteLength(value), sha256: hash(value) });

async function stage() {
  const [output, count = "3", ...extra] = process.argv.slice(2);
  const samplesPerModel = Number(count);
  if (!output || extra.length || !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(samplesPerModel)) {
    throw new Error("Usage: tsx scripts/resident-agent/stage-sourced-claim-battery.ts NEW_OUTPUT_DIRECTORY [SAMPLES_PER_MODEL=3]");
  }
  const fixture = JSON.parse(await readFile(new URL("./sourced-claim-held-out.json", import.meta.url), "utf8"));
  const rubric = await readFile(new URL("./sourced-claim-rubric.md", import.meta.url), "utf8");
  if (typeof fixture.passage !== "string" || fixture.passage.length > 2048 || hash(fixture.passage) !== fixture.passageSha256) {
    throw new Error("The frozen passage does not match its recorded hash or the runtime passage limit.");
  }
  const evidenceId = `ev_heldout_${fixture.passageSha256.slice(0, 32)}`;
  const choices = [{ id: `choice_${hash(evidenceId).slice(0, 32)}`, evidenceId, action: "propose" }];
  const turn = sourcedClaimTurnPacket(choices, [sourcedClaimPassage(evidenceId, fixture.passage)]);
  const packet = assertSourcedTurnReviewable(turn);
  const directory = resolve(output);
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, "turn-packet.json"), packet, { flag: "wx", mode: 0o600 });
  const requests = [];
  for (const model of models) {
    const body = JSON.stringify(chatBody("mistral", { ...turn, modelFamily: model }));
    for (let sample = 1; sample <= samplesPerModel; sample++) {
      const file = `${model}.sample-${sample}.wire-body.json`;
      await writeFile(join(directory, file), body, { flag: "wx", mode: 0o600 });
      requests.push({ model, sample, file, ...fingerprint(body) });
    }
  }
  const manifest = {
    caseId: fixture.caseId, source: fixture.source,
    passage: fingerprint(fixture.passage), rubric: fingerprint(rubric),
    packet: { file: "turn-packet.json", ...fingerprint(packet) },
    destination: byokModelProviders.mistral.endpoint, method: "POST", contentType: "application/json",
    samplesPerModel, requestCount: requests.length, status: "staged-only", requests
  };
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(`Staged ${requests.length} requests without sending: ${directory}`);
}

await stage();
