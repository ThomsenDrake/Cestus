import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";

type Fingerprint = { bytes: number; sha256: string };
type AttemptRecord = { caseId: string; model: string; sample: number; requestSha256: string;
  httpStatus?: number; responseSha256?: string; error?: string };

const endpoint = "https://api.mistral.ai/v1/chat/completions";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export async function sendSerially<T>(
  entries: readonly T[], delayMs: number, send: (entry: T) => Promise<void>, wait: (ms: number) => Promise<void> = pause
) {
  for (const [index, entry] of entries.entries()) {
    if (index > 0 && delayMs > 0) await wait(delayMs);
    await send(entry);
  }
}

async function main(args: string[]) {
  const [stage, manifestSha256, mode, output, delay, ...extra] = args;
  if (!stage || !manifestSha256 || !/^[a-f0-9]{64}$/.test(manifestSha256) ||
    (mode === "--verify-only" ? output !== undefined : mode !== "--send" || !output || extra.length > 0)) {
    throw new Error("Usage: tsx send-sourced-claim-battery.ts STAGED_DIRECTORY MANIFEST_SHA256 (--verify-only | --send NEW_RESULTS_DIRECTORY [DELAY_MS])");
  }
  const manifestBytes = await readFile(join(stage, "manifest.json"));
  assert.equal(sha(manifestBytes), manifestSha256, "Staged manifest does not match the approved SHA-256.");
  const manifest = JSON.parse(manifestBytes.toString()) as {
    status: string; destination: string; method: string; contentType: string; requestCount: number;
    samplesPerModel: number; totalInputBytes: number; sendDelayMs?: number;
    cases: { caseId: string; packet: Fingerprint & { file: string } }[];
    models: { model: string; status: string; reasoningEffort: string; maxTokens: number }[];
    requests: (Fingerprint & { caseId: string; model: string; sample: number; file: string })[];
  };
  assert.equal(manifest.status, "staged-only");
  assert.equal(manifest.destination, endpoint);
  assert.equal(manifest.method, "POST");
  assert.equal(manifest.contentType, "application/json");
  assert.equal(manifest.requestCount, 75);
  assert.equal(manifest.requests.length, 75);
  assert.equal(new Set(manifest.requests.map(item => item.file)).size, 75);
  assert.equal(manifest.samplesPerModel, 3);
  const packets = new Map<string, { messages: unknown }>();
  for (const info of manifest.cases) {
    assert.equal(info.packet.file, `${info.caseId}.turn-packet.json`);
    assert.match(info.packet.file, /^[a-z0-9.-]+\.turn-packet\.json$/);
    const packet: Buffer = await readFile(join(stage, info.packet.file));
    assert.equal(packet.length, info.packet.bytes);
    assert.equal(sha(packet), info.packet.sha256);
    packets.set(info.caseId, JSON.parse(packet.toString()));
  }
  const staged = await Promise.all(manifest.requests.map(async item => {
    assert.match(item.file, /^[a-z0-9.-]+\.wire-body\.json$/);
    assert.equal(item.file, `${item.caseId}.${item.model}.sample-${item.sample}.wire-body.json`);
    assert.ok(Number.isInteger(item.sample) && item.sample >= 1 && item.sample <= 3);
    const body = await readFile(join(stage, item.file));
    assert.equal(body.length, item.bytes);
    assert.equal(sha(body), item.sha256);
    const parsed = JSON.parse(body.toString());
    const settings = manifest.models.find(model => model.model === item.model);
    assert.equal(settings?.status, "declared");
    assert.equal(parsed.model, item.model);
    assert.equal(parsed.reasoning_effort, settings.reasoningEffort);
    assert.equal(parsed.max_tokens, settings.maxTokens);
    assert.deepEqual(parsed.messages, packets.get(item.caseId)?.messages);
    return { item, body };
  }));
  assert.equal(staged.reduce((sum, entry) => sum + entry.body.length, 0), manifest.totalInputBytes);
  console.log("Manifest and all 75 approved wire bodies verified.");
  const defaultDelayMs = manifest.sendDelayMs ?? 0;
  const delayMs = delay === undefined ? defaultDelayMs : Number(delay);
  assert.ok(Number.isSafeInteger(defaultDelayMs) && defaultDelayMs >= 0 &&
    Number.isSafeInteger(delayMs) && delayMs >= defaultDelayMs && delayMs <= 2_147_483_647,
    "Send delay must be an integer in milliseconds and at least the staged default.");
  console.log(`Serial sends with a ${delayMs} ms pause between attempts.`);
  if (mode === "--verify-only") return;
  assert.ok(output);
  const key = process.env.MISTRAL_API_KEY;
  assert.ok(key && !key.startsWith("secret:"), "Mistral key binding unavailable");
  await mkdir(output, { mode: 0o700 });

  const save = (name: string, bytes: string | Buffer) => writeFile(join(output, name), bytes, { flag: "wx", mode: 0o600 });
  function sendOnce(body: Buffer, record: AttemptRecord): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const req = request(endpoint, {
        method: "POST", agent: false, signal: AbortSignal.timeout(900_000),
        headers: { authorization: `Bearer ${key}`, "content-type": manifest.contentType, "content-length": body.length }
      }, async response => {
        if (response.statusCode !== undefined) record.httpStatus = response.statusCode;
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of response) chunks.push(chunk);
          resolve(Buffer.concat(chunks));
        } catch (error) { reject(error); }
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  await sendSerially(staged, delayMs, async ({ item, body }) => {
    const name = item.file.slice(0, -".wire-body.json".length);
    const record: AttemptRecord = { caseId: item.caseId, model: item.model, sample: item.sample, requestSha256: item.sha256 };
    await save(`${name}.attempt.json`, JSON.stringify(record));
    let response;
    try { response = await sendOnce(body, record); }
    catch (error) { record.error = error instanceof Error && error.name === "AbortError" ? "timeout" : "transfer-or-read-failed"; }
    if (response !== undefined) {
      record.responseSha256 = sha(response);
      await save(`${name}.raw.json`, response);
    }
    await save(`${name}.result.json`, JSON.stringify(record));
    console.log(name, record.httpStatus ?? "no HTTP status", record.error ?? "saved");
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main(process.argv.slice(2));
