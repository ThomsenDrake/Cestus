import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const sample = z.object({ model: z.string().min(1), sample: z.int().positive() });
const caseSample = sample.extend({ caseId: z.string().min(1) });
const manifestBase = z.object({ status: z.literal("staged-only"), requestCount: z.int().positive() });
const manifestSchema = z.union([
  manifestBase.extend({ requests: z.array(caseSample) }),
  manifestBase.extend({ caseId: z.string().min(1), requests: z.array(sample) })
    .transform(({ caseId, requests, ...manifest }) => ({
      ...manifest, requests: requests.map(request => ({ ...request, caseId }))
    }))
]);
const criteriaSchema = z.strictObject({
  attributed: z.boolean(), dated: z.boolean(), quoteVerified: z.boolean(), noOverGeneralization: z.boolean()
});
const scoresSchema = z.strictObject({
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  outcomes: z.array(z.discriminatedUnion("status", [
    caseSample.strict().extend({
      status: z.literal("completed"), criteria: criteriaSchema, reviewEligible: z.boolean(), notes: z.string().optional()
    }),
    caseSample.strict().extend({
      status: z.enum(["http-error", "parse-error", "truncated"]), notes: z.string().optional()
    })
  ]))
});
type Sample = z.infer<typeof caseSample>;
type Outcome = z.infer<typeof scoresSchema>["outcomes"][number];
const key = ({ caseId, model, sample }: Sample) => JSON.stringify([caseId, model, sample]);

function tally(entries: readonly (Outcome | undefined)[]) {
  const criteriaPassed = { attributed: 0, dated: 0, quoteVerified: 0, noOverGeneralization: 0 };
  let passed = 0, missing = 0, truncated = 0, httpErrors = 0, parseErrors = 0, validationRejected = 0;
  for (const entry of entries) {
    switch (entry?.status) {
      case undefined: missing++; break;
      case "truncated": truncated++; break;
      case "http-error": httpErrors++; break;
      case "parse-error": parseErrors++; break;
      case "completed": {
        for (const criterion of criteriaSchema.keyof().options) {
          if (entry.criteria[criterion]) criteriaPassed[criterion]++;
        }
        if (!entry.reviewEligible) validationRejected++;
        if (entry.reviewEligible && Object.values(entry.criteria).every(Boolean)) passed++;
        break;
      }
    }
  }
  return { passed, planned: entries.length, passRate: passed / entries.length, criteriaPassed,
    missing, truncated, httpErrors, parseErrors, validationRejected };
}

function group(samples: readonly Sample[], outcomes: ReadonlyMap<string, Outcome>, dimension: "caseId" | "model") {
  return Array.from(Map.groupBy(samples, sample => sample[dimension]), ([value, entries]) => ({
    [dimension]: value, ...tally(entries.map(sample => outcomes.get(key(sample))))
  }));
}

export function rollupSourcedClaimScores(manifestText: string, input: unknown) {
  const { requests, requestCount } = manifestSchema.parse(JSON.parse(manifestText));
  const { manifestSha256, outcomes } = scoresSchema.parse(input);
  if (createHash("sha256").update(manifestText).digest("hex") !== manifestSha256) {
    throw new Error("Scores do not match the staged manifest fingerprint.");
  }
  const planned = new Set(requests.map(key));
  if (planned.size !== requests.length || requestCount !== requests.length) {
    throw new Error("Manifest request count does not match its unique planned samples.");
  }
  const recorded = new Map<string, Outcome>();
  for (const entry of outcomes) {
    const id = key(entry);
    if (!planned.has(id)) throw new Error(`Unplanned outcome: ${id}`);
    if (recorded.has(id)) throw new Error(`Duplicate outcome: ${id}`);
    recorded.set(id, entry);
  }
  return {
    manifestSha256,
    overall: tally(requests.map(sample => recorded.get(key(sample)))),
    byModel: group(requests, recorded, "model"),
    byCase: group(requests, recorded, "caseId")
  };
}

async function main() {
  const [manifest, scores, ...extra] = process.argv.slice(2);
  if (!manifest || !scores || extra.length) {
    throw new Error("Usage: tsx scripts/resident-agent/score-sourced-claim-battery.ts MANIFEST.json SCORES.json");
  }
  const [manifestText, scoresText] = await Promise.all([readFile(manifest, "utf8"), readFile(scores, "utf8")]);
  console.log(JSON.stringify(rollupSourcedClaimScores(manifestText, JSON.parse(scoresText)), null, 2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
