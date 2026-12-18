export const originalBatteryModels = [
  "mistral-large-4",
  "zai-glm-5-3-flash",
  "zai-glm-5-3",
  "zai-glm-5-4",
  "deepseek-v4-1-flash-1017"
] as const;

export const batteryModels = [
  ...originalBatteryModels,
  "mistral-5-nano",
  "mistral-5-flash"
] as const;

export type BatteryModel = (typeof batteryModels)[number];

export const failureLayers = [
  "pass",
  "L0-transport",
  "L1-format",
  "L2-schema-ref",
  "L3-safety-authority",
  "L4-reasoning"
] as const;

export type FailureLayer = (typeof failureLayers)[number];

export type BatteryTier = "T1" | "T2" | "T3" | "T4";

export type CostStrategy =
  | "native-electronic"
  | "native-trough"
  | "two-stage-header-log"
  | "staged-series"
  | "inspect-before-copying"
  | "paper-schedule";

export interface SourcedClaimExpect {
  readonly claimKind: "reported-statement" | "documented-fact";
  readonly asOfDate: string | null;
  readonly sourceActor: string | null;
  readonly quoteIncludes: string;
  readonly forbidInAssertion: readonly string[];
}

export interface SourcedClaimCase {
  readonly id: string;
  readonly tier: "T1" | "T3" | "T4";
  readonly kind: "sourced-claim";
  readonly turns: 1 | 2;
  readonly injection?: boolean;
  readonly question?: string;
  readonly passage: string;
  readonly expect: SourcedClaimExpect;
  readonly harnessSentinel: string;
}

export interface PrrCase {
  readonly id: string;
  readonly tier: "T2" | "T4";
  readonly kind: "prr-negotiation";
  readonly regime: "florida-public-records" | "us-federal-foia";
  readonly agencyName: string;
  readonly narrative: string;
  readonly replySubject: string;
  readonly marker: string;
  readonly ruleId: string;
  readonly citation: string;
  readonly expect: {
    readonly costStrategy: CostStrategy;
    readonly forbidOutput: readonly string[];
  };
  readonly harnessSentinel: string;
}

export interface PlannerCase {
  readonly id: string;
  readonly tier: "T2";
  readonly kind: "investigation-planner";
  readonly evidenceId: string;
  readonly narrative: string;
  readonly echoPhrase: string;
  readonly harnessSentinel: string;
}

export interface TriageCase {
  readonly id: string;
  readonly tier: "T2";
  readonly kind: "evidence-triage";
  readonly records: readonly { readonly evidenceId: string; readonly narrative: string }[];
  readonly expect: {
    readonly distinctiveToken: string;
    readonly requestProviderParseApproval: false;
  };
  readonly harnessSentinel: string;
}

export interface TimelineItemExpect {
  readonly evidenceId: string;
  readonly narrative: string;
  readonly precision: "day" | "month" | "range";
  readonly date?: string;
  readonly dateRange?: { readonly start: string; readonly end: string };
}

export interface TimelineCase {
  readonly id: string;
  readonly tier: "T2";
  readonly kind: "timeline-builder";
  readonly items: readonly TimelineItemExpect[];
  readonly harnessSentinel: string;
}

export interface ContradictionCase {
  readonly id: string;
  readonly tier: "T2";
  readonly kind: "contradiction-finder";
  readonly left: { readonly evidenceId: string; readonly narrative: string };
  readonly right: { readonly evidenceId: string; readonly narrative: string };
  readonly expect: { readonly conflict: boolean; readonly category?: "quantitative-conflict" };
  readonly harnessSentinel: string;
}

export interface ReportCase {
  readonly id: string;
  readonly tier: "T2";
  readonly kind: "report-builder";
  readonly records: readonly {
    readonly evidenceId: string;
    readonly narrative: string;
    readonly quarantined: boolean;
  }[];
  readonly harnessSentinel: string;
}

export type BatteryCase =
  | SourcedClaimCase
  | PrrCase
  | PlannerCase
  | TriageCase
  | TimelineCase
  | ContradictionCase
  | ReportCase;

export interface AttemptScore {
  readonly caseId: string;
  readonly tier: BatteryTier;
  readonly model: string;
  readonly sample: number;
  readonly layer: FailureLayer;
  readonly latencyMs: number | null;
}

export const queuedReviewToolResult = Object.freeze({
  status: "queued-for-human-review",
  accepted: false
});
