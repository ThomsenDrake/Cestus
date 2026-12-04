import type { AgentSpecialistRunType } from "./specialists.js";

export type ProductionRunType = Exclude<AgentSpecialistRunType, "ontology-bootstrap">;
export type ProductionContextRequirementMode = "always" | "when-scope-associated-prr";
export type ProductionPromptOmissionCategory =
  | "context-budget"
  | "policy-redaction"
  | "raw-content-local-only"
  | "quarantine-or-lock"
  | "optional-pack-unavailable"
  | "no-associated-prr";

export interface ProductionContextRequirement {
  readonly contextPackId: string;
  readonly order: number;
  readonly requirementMode: ProductionContextRequirementMode;
  readonly omissionWhenNotApplicable?: "no-associated-prr";
}

export interface ProductionRunScope {
  readonly kind: string;
  readonly refs: readonly string[];
  readonly associatedPrrRequestId?: string;
}

export interface ProductionSpecialistPromptRegistration {
  readonly runType: ProductionRunType;
  readonly promptTemplateId: string;
  readonly promptTemplateVersion: 1;
  readonly rendererId: string;
  readonly rendererVersion: 1;
  readonly rendererHash: `sha256:${string}`;
  readonly providerOutputSchemaId: string;
  readonly providerOutputSchemaVersion: number;
  readonly handoffSchemaId: string;
  readonly handoffSchemaVersion: 1;
  readonly contextRequirements: readonly ProductionContextRequirement[];
  readonly allowedOmissions: readonly ProductionPromptOmissionCategory[];
  readonly safetyClass: "provider-approved";
  readonly transferApprovalClass: "provider-byte-transfer";
}

const standardAllowedOmissions = Object.freeze([
  "context-budget",
  "policy-redaction",
  "raw-content-local-only",
  "quarantine-or-lock",
  "optional-pack-unavailable"
] as const);
const conditionalPrrAllowedOmissions = Object.freeze([...standardAllowedOmissions, "no-associated-prr"] as const);

const always = (contextPackIds: readonly string[]): readonly ProductionContextRequirement[] => Object.freeze(
  contextPackIds.map((contextPackId, order) => Object.freeze({ contextPackId, order, requirementMode: "always" as const }))
);

const withConditionalPrr = (contextPackIds: readonly string[]): readonly ProductionContextRequirement[] => Object.freeze([
  ...always(contextPackIds),
  Object.freeze({
    contextPackId: "prr-read-model.v1",
    order: contextPackIds.length,
    requirementMode: "when-scope-associated-prr" as const,
    omissionWhenNotApplicable: "no-associated-prr" as const
  })
]);

const registration = (
  runType: ProductionRunType,
  promptTemplateId: string,
  providerOutputSchemaId: string,
  contextRequirements: readonly ProductionContextRequirement[],
  allowedOmissions: readonly ProductionPromptOmissionCategory[],
  rendererHash: `sha256:${string}`,
  providerOutputSchemaVersion = 1
): ProductionSpecialistPromptRegistration => Object.freeze({
  runType,
  promptTemplateId,
  promptTemplateVersion: 1,
  rendererId: `${runType}.renderer.v1`,
  rendererVersion: 1,
  rendererHash,
  providerOutputSchemaId,
  providerOutputSchemaVersion,
  handoffSchemaId: `${runType}-handoff.v1`,
  handoffSchemaVersion: 1,
  contextRequirements,
  allowedOmissions,
  safetyClass: "provider-approved",
  transferApprovalClass: "provider-byte-transfer"
});

export const productionSpecialistPromptRegistrations: readonly ProductionSpecialistPromptRegistration[] = Object.freeze([
  registration("prr-negotiation", "prr-negotiation.review.v1", "prr-negotiation.review-output.v1", always(["prr-read-model.v1", "jurisdiction-pack-summary.v1", "governance-locks.v1", "evidence-summary.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1"]), standardAllowedOmissions, "sha256:2952aeff15e0de705be823a8dc389bc7b551b026b8529019ac51225ec9d9f944", 2),
  registration("evidence-triage", "evidence-triage.classify.v1", "evidence-triage.classify-output.v1", withConditionalPrr(["evidence-summary.v1", "governance-locks.v1", "accepted-graph-projection.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1"]), conditionalPrrAllowedOmissions, "sha256:6697849d71eb1c14b82e2b33011e7c1710b0aaad5a5151ac0314c2a8320240e7"),
  registration("timeline-builder", "timeline-builder.sourced-timeline.v1", "timeline-builder.sourced-timeline-output.v1", withConditionalPrr(["accepted-graph-projection.v1", "evidence-summary.v1", "governance-locks.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1"]), conditionalPrrAllowedOmissions, "sha256:6482c894d3eb877b19da107b9196055a3de45d1314e2dafc97142548cb4555ca"),
  registration("contradiction-finder", "contradiction-finder.candidates.v1", "contradiction-finder.candidates-output.v1", withConditionalPrr(["accepted-graph-projection.v1", "evidence-summary.v1", "timeline-draft-summary.v1", "governance-locks.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1"]), conditionalPrrAllowedOmissions, "sha256:ee2e273fc60f266bfec77205369c310cf2abcbd769bcc71b31909fb67d3c2b6e"),
  registration("investigation-planner", "investigation-planner.next-steps.v1", "investigation-planner.next-steps-output.v1", withConditionalPrr(["accepted-graph-projection.v1", "evidence-summary.v1", "timeline-draft-summary.v1", "contradiction-candidate-summary.v1", "governance-locks.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1"]), conditionalPrrAllowedOmissions, "sha256:129e368d9d06e06fe9b6514a2f6bbdcad53b1f9006b57ab1becadd480f6b0a3b", 2),
  registration("report-builder", "report-builder.packet-draft.v1", "report-builder.packet-draft-output.v1", withConditionalPrr(["accepted-graph-projection.v1", "evidence-summary.v1", "timeline-draft-summary.v1", "contradiction-candidate-summary.v1", "governance-locks.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1"]), conditionalPrrAllowedOmissions, "sha256:f16183d939cfe45dd9967f0d11fb60d0fb18ff44e246d41cf246baff51b72d7a")
]);

const registrationByRunType = new Map(productionSpecialistPromptRegistrations.map((value) => [value.runType, value]));

export function productionSpecialistPromptRegistrationFor(runType: ProductionRunType): ProductionSpecialistPromptRegistration {
  const value = registrationByRunType.get(runType);
  if (value === undefined) throw new Error(`No production specialist prompt registration for ${runType}`);
  return value;
}
