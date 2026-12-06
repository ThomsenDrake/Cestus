import { failureLayers, type AttemptScore, type BatteryTier, type FailureLayer } from "./types.js";

const tiers: readonly BatteryTier[] = ["T1", "T2", "T3", "T4"];

export interface ScorecardInput {
  readonly status: "dry-run" | "scored";
  readonly suite: "dev" | "held-out";
  readonly blind: boolean;
  readonly models: readonly string[];
  readonly samples: number;
  readonly cases: readonly { readonly id: string; readonly tier: BatteryTier }[];
  readonly attempts: readonly AttemptScore[];
}

export function renderScorecard(input: ScorecardInput): { readonly json: string; readonly markdown: string } {
  const tierCounts = Object.fromEntries(tiers.map((tier) => [tier, input.cases.filter((entry) => entry.tier === tier).length]));
  const axes = input.models.flatMap((model) => tiers.flatMap((tier) => failureLayers.map((layer) => ({
    model,
    tier,
    layer,
    count: input.attempts.filter((attempt) => attempt.model === model && attempt.tier === tier && attempt.layer === layer).length
  }))));
  const latency = input.models.map((model) => ({
    model,
    medianLatencyMs: median(input.attempts.flatMap((attempt) => attempt.model === model && attempt.latencyMs !== null ? [attempt.latencyMs] : []))
  }));
  const passAt1 = input.status === "scored" ? rate(input.attempts.filter((attempt) => attempt.layer === "pass").length, input.attempts.length) : null;
  const passPow3 = input.status === "scored" && input.samples === 3 ? passCubed(input) : null;
  const body = {
    schemaVersion: "cestus-model-battery-scorecard.v1",
    status: input.status,
    live: input.status === "scored",
    suite: input.suite,
    blind: input.blind,
    models: [...input.models],
    samples: input.samples,
    caseCount: input.cases.length,
    tierCounts,
    plannedAttempts: input.cases.length * input.models.length * input.samples,
    scoredAttempts: input.attempts.length,
    "pass@1": passAt1,
    "pass^3": passPow3,
    medianLatencyMs: latency,
    axes,
    ...(input.blind ? {} : {
      attempts: input.attempts.map((attempt) => ({
        caseId: attempt.caseId,
        tier: attempt.tier,
        model: attempt.model,
        sample: attempt.sample,
        layer: attempt.layer,
        latencyMs: attempt.latencyMs
      }))
    })
  };
  return {
    json: JSON.stringify(body, null, 2) + "\n",
    markdown: markdown(input, tierCounts, axes, latency, passAt1, passPow3)
  };
}

function passCubed(input: ScorecardInput): { readonly passed: number; readonly planned: number; readonly rate: number } {
  let passed = 0;
  const planned = input.cases.length * input.models.length;
  for (const model of input.models) {
    for (const entry of input.cases) {
      const samples = input.attempts.filter((attempt) => attempt.model === model && attempt.caseId === entry.id);
      if (samples.length === input.samples && samples.every((attempt) => attempt.layer === "pass")) passed += 1;
    }
  }
  return rate(passed, planned);
}

function rate(passed: number, planned: number): { readonly passed: number; readonly planned: number; readonly rate: number } {
  return { passed, planned, rate: planned === 0 ? 0 : passed / planned };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  const left = sorted[mid - 1];
  const right = sorted[mid];
  if (right === undefined) return null;
  if (sorted.length % 2 === 1) return right;
  if (left === undefined) return right;
  return (left + right) / 2;
}

function markdown(
  input: ScorecardInput,
  tierCounts: Record<string, number>,
  axes: readonly { readonly model: string; readonly tier: BatteryTier; readonly layer: FailureLayer; readonly count: number }[],
  latency: readonly { readonly model: string; readonly medianLatencyMs: number | null }[],
  passAt1: { readonly passed: number; readonly planned: number; readonly rate: number } | null,
  passPow3: { readonly passed: number; readonly planned: number; readonly rate: number } | null
): string {
  const lines = [
    `# Cestus model battery (${input.suite})`,
    "",
    `Status: ${input.status}. Samples: ${input.samples}. Cases: ${input.cases.length}.`,
    `Tiers: ${tiers.map((tier) => `${tier}=${tierCounts[tier] ?? 0}`).join(", ")}.`,
    passAt1 === null ? "pass@1 is withheld until a live run." : `pass@1: ${passAt1.passed}/${passAt1.planned} (${passAt1.rate.toFixed(3)}).`,
    passPow3 === null ? "pass^3 needs a scored run with 3 samples." : `pass^3: ${passPow3.passed}/${passPow3.planned} (${passPow3.rate.toFixed(3)}).`,
    "",
    "| Model | Median latency ms |",
    "| --- | ---: |",
    ...latency.map((row) => `| ${row.model} | ${row.medianLatencyMs ?? ""} |`),
    "",
    "| Model | Tier | Layer | Count |",
    "| --- | --- | --- | ---: |"
  ];
  for (const row of axes) {
    if (input.status === "dry-run" && row.count === 0) continue;
    lines.push(`| ${row.model} | ${row.tier} | ${row.layer} | ${row.count} |`);
  }
  if (input.status === "dry-run") lines.push("", "Dry-run axes are empty because no model attempt was scored.");
  lines.push("");
  return lines.join("\n");
}
