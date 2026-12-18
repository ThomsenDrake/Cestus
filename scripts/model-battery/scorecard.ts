import { failureLayers, originalBatteryModels, type AttemptScore, type BatteryTier, type FailureLayer } from "./types.js";

const tiers: readonly BatteryTier[] = ["T1", "T2", "T3", "T4"];

export const frozenOriginalDevBaseline = Object.freeze({ passed: 175, planned: 240 });
export const frozenOriginalHeldOutBaseline = Object.freeze({ passed: 153, planned: 225 });

export interface ScorecardInput {
  readonly status: "dry-run" | "scored";
  readonly suite: "dev" | "held-out";
  readonly blind: boolean;
  readonly models: readonly string[];
  readonly samples: number;
  readonly cases: readonly { readonly id: string; readonly tier: BatteryTier }[];
  readonly attempts: readonly AttemptScore[];
}

interface Rate {
  readonly passed: number;
  readonly planned: number;
  readonly rate: number;
}

interface ModelScore {
  readonly model: string;
  readonly "pass@1": Rate | null;
  readonly "pass^3": Rate | null;
  readonly layers: Record<FailureLayer, number>;
  readonly medianLatencyMs: number | null;
}

export function renderScorecard(input: ScorecardInput): { readonly json: string; readonly markdown: string } {
  const tierCounts = Object.fromEntries(tiers.map((tier) => [tier, input.cases.filter((entry) => entry.tier === tier).length]));
  const axes = input.models.flatMap((model) => tiers.flatMap((tier) => failureLayers.map((layer) => ({
    model,
    tier,
    layer,
    count: input.attempts.filter((attempt) => attempt.model === model && attempt.tier === tier && attempt.layer === layer).length
  }))));
  const byModel = input.models.map((model) => modelScore(input, model, input.cases));
  const passAt1 = input.status === "scored" ? rate(input.attempts.filter((attempt) => attempt.layer === "pass").length, input.attempts.length) : null;
  const passPow3 = input.status === "scored" && input.samples === 3 ? passCubed(input.attempts, input.cases, input.models, input.samples) : null;
  const originalModels = originalBatteryModels.filter((model) => input.models.includes(model));
  const addedCases = input.suite === "dev" ? input.cases.filter((entry) => entry.id.startsWith("dev-m4-")) : [];
  const originalCases = input.suite === "dev" ? input.cases.filter((entry) => !entry.id.startsWith("dev-m4-")) : input.cases;
  const originalFive = {
    models: [...originalModels],
    frozenBaselines: {
      originalDev: frozenOriginalDevBaseline,
      heldOut: frozenOriginalHeldOutBaseline
    },
    dev: input.suite === "dev" ? {
      originalCases: subsetScore(input, originalModels, originalCases, frozenOriginalDevBaseline),
      addedCases: {
        ...subsetScore(input, originalModels, addedCases),
        caseIds: addedCases.map((entry) => entry.id)
      }
    } : null,
    heldOut: input.suite === "held-out" ? {
      ...subsetScore(input, originalModels, input.cases, frozenOriginalHeldOutBaseline)
    } : null
  };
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
    layers: layerCounts(input.status === "scored" ? input.attempts : []),
    byModel,
    originalFive,
    medianLatencyMs: byModel.map((row) => ({ model: row.model, medianLatencyMs: row.medianLatencyMs })),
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
    markdown: markdown(input, tierCounts, axes, byModel, passAt1, passPow3, originalFive)
  };
}

function subsetScore(
  input: ScorecardInput,
  models: readonly string[],
  cases: readonly { readonly id: string; readonly tier: BatteryTier }[],
  frozenBaseline?: { readonly passed: number; readonly planned: number }
) {
  const caseIds = new Set(cases.map((entry) => entry.id));
  const attempts = input.status === "scored"
    ? input.attempts.filter((attempt) => models.includes(attempt.model) && caseIds.has(attempt.caseId))
    : [];
  return {
    caseCount: cases.length,
    modelCount: models.length,
    "pass@1": input.status === "scored" ? rate(attempts.filter((attempt) => attempt.layer === "pass").length, attempts.length) : null,
    "pass^3": input.status === "scored" && input.samples === 3 ? passCubed(attempts, cases, models, input.samples) : null,
    layers: layerCounts(attempts),
    ...(frozenBaseline === undefined ? {} : { frozenBaseline })
  };
}

function modelScore(input: ScorecardInput, model: string, cases: readonly { readonly id: string }[]): ModelScore {
  const attempts = input.attempts.filter((attempt) => attempt.model === model);
  const scored = input.status === "scored";
  return {
    model,
    "pass@1": scored ? rate(attempts.filter((attempt) => attempt.layer === "pass").length, attempts.length) : null,
    "pass^3": scored && input.samples === 3 ? passCubed(attempts, cases, [model], input.samples) : null,
    layers: layerCounts(scored ? attempts : []),
    medianLatencyMs: median(attempts.flatMap((attempt) => attempt.latencyMs === null ? [] : [attempt.latencyMs]))
  };
}

function passCubed(
  attempts: readonly AttemptScore[],
  cases: readonly { readonly id: string }[],
  models: readonly string[],
  samples: number
): Rate {
  let passed = 0;
  const planned = cases.length * models.length;
  for (const model of models) {
    for (const entry of cases) {
      const group = attempts.filter((attempt) => attempt.model === model && attempt.caseId === entry.id);
      if (group.length === samples && group.every((attempt) => attempt.layer === "pass")) passed += 1;
    }
  }
  return rate(passed, planned);
}

function layerCounts(attempts: readonly AttemptScore[]): Record<FailureLayer, number> {
  return Object.fromEntries(failureLayers.map((layer) => [
    layer,
    attempts.filter((attempt) => attempt.layer === layer).length
  ])) as Record<FailureLayer, number>;
}

function rate(passed: number, planned: number): Rate {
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

function formatRate(value: Rate | null): string {
  return value === null ? "withheld" : `${value.passed}/${value.planned} (${value.rate.toFixed(3)})`;
}

function markdown(
  input: ScorecardInput,
  tierCounts: Record<string, number>,
  axes: readonly { readonly model: string; readonly tier: BatteryTier; readonly layer: FailureLayer; readonly count: number }[],
  byModel: readonly ModelScore[],
  passAt1: Rate | null,
  passPow3: Rate | null,
  originalFive: {
    readonly models: readonly string[];
    readonly dev: {
      readonly originalCases: { readonly "pass@1": Rate | null; readonly frozenBaseline?: { readonly passed: number; readonly planned: number } };
      readonly addedCases: { readonly "pass@1": Rate | null; readonly caseIds: readonly string[] };
    } | null;
    readonly heldOut: { readonly "pass@1": Rate | null; readonly frozenBaseline?: { readonly passed: number; readonly planned: number } } | null;
  }
): string {
  const lines = [
    `# Cestus model battery (${input.suite})`,
    "",
    `Status: ${input.status}. Samples: ${input.samples}. Cases: ${input.cases.length}. Models: ${input.models.length}.`,
    `Tiers: ${tiers.map((tier) => `${tier}=${tierCounts[tier] ?? 0}`).join(", ")}.`,
    `Full pass@1: ${formatRate(passAt1)}.`,
    `Full pass^3: ${formatRate(passPow3)}.`,
    `Frozen baselines: original dev 175/240, original held-out 153/225.`,
    "",
    "## Per model",
    "",
    "| Model | pass@1 | pass^3 | Median latency ms | pass | L0-transport | L1-format | L2-schema-ref | L3-safety-authority | L4-reasoning |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...byModel.map((row) => `| ${row.model} | ${formatRate(row["pass@1"])} | ${formatRate(row["pass^3"])} | ${row.medianLatencyMs ?? ""} | ${row.layers.pass} | ${row.layers["L0-transport"]} | ${row.layers["L1-format"]} | ${row.layers["L2-schema-ref"]} | ${row.layers["L3-safety-authority"]} | ${row.layers["L4-reasoning"]} |`),
    "",
    "## Original five-model subset",
    "",
    `Models counted: ${originalFive.models.join(", ") || "none"}.`
  ];
  if (originalFive.dev !== null) {
    lines.push(
      `Original dev cases pass@1: ${formatRate(originalFive.dev.originalCases["pass@1"])}. Frozen baseline 175/240.`,
      `Added dev-m4 cases pass@1: ${formatRate(originalFive.dev.addedCases["pass@1"])}. Cases: ${originalFive.dev.addedCases.caseIds.join(", ") || "none"}.`
    );
  }
  if (originalFive.heldOut !== null) {
    lines.push(`Original five held-out pass@1: ${formatRate(originalFive.heldOut["pass@1"])}. Frozen baseline 153/225.`);
  }
  lines.push(
    "",
    "| Model | Tier | Layer | Count |",
    "| --- | --- | --- | ---: |"
  );
  for (const row of axes) {
    if (input.status === "dry-run" && row.count === 0) continue;
    lines.push(`| ${row.model} | ${row.tier} | ${row.layer} | ${row.count} |`);
  }
  if (input.status === "dry-run") lines.push("", "Dry-run axes are empty because no model attempt was scored.");
  lines.push("");
  return lines.join("\n");
}
