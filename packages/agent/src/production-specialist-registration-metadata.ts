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
  readonly historicalRendererHashes: readonly `sha256:${string}`[];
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
  providerOutputSchemaVersion = 1,
  historicalRendererHashes: readonly `sha256:${string}`[] = []
): ProductionSpecialistPromptRegistration => Object.freeze({
  runType,
  promptTemplateId,
  promptTemplateVersion: 1,
  rendererId: `${runType}.renderer.v1`,
  rendererVersion: 1,
  rendererHash,
  historicalRendererHashes: Object.freeze([...historicalRendererHashes]),
  providerOutputSchemaId,
  providerOutputSchemaVersion,
  handoffSchemaId: `${runType}-handoff.v1`,
  handoffSchemaVersion: 1,
  contextRequirements,
  allowedOmissions,
  safetyClass: "provider-approved",
  transferApprovalClass: "provider-byte-transfer"
});

const prrNegotiationHistoricalContextRequirementsWithoutCorpusPassages = always([
  "prr-read-model.v1",
  "jurisdiction-pack-summary.v1",
  "governance-locks.v1",
  "evidence-summary.v1",
  "agent-memory-summary.v1",
  "task-run-history.v1",
  "workspace-runtime-status.v1"
]);

const prrNegotiationPreCorpusRendererHashes = new Set<string>([
  "sha256:2de28135994b0e86b8e08ddb8503abe75aeafea2e943004814716960b561d728",
  "sha256:4a1eb0984f461ca19a04d1db88b3bfca914a3bd97e1db934c5ee653a43acdab9",
  "sha256:6b4982332f60ae1c357343a60a2f9eca9941ede96bcb72f73d8441d4f499ad25",
  "sha256:809789e7fa8b084bf45f327104cf9881fe7ec099bc0b6123058a98398f1d6484"
]);

const timelineBuilderHistoricalContextRequirementsWithoutCorpusPassages = withConditionalPrr([
  "accepted-graph-projection.v1",
  "evidence-summary.v1",
  "governance-locks.v1",
  "agent-memory-summary.v1",
  "task-run-history.v1",
  "workspace-runtime-status.v1"
]);

const timelineBuilderPreCorpusRendererHashes = new Set<string>([
  "sha256:77f17c9e52594c37bd9bce161b17340c62ceb5e1ea1faf07546c7926bfc5ce04",
  "sha256:e39016f2833869b5929f2631d5643eae5f9f24866025e3872fc8fb3194879372",
  "sha256:e0cfb0bfa9723b584d1de8a7e79f451d604468092080ce1f81d2cce8e2a2b0ae",
  "sha256:4e4e211a462f7c41e095a0d836056677ec5db144e94fd987a17d5be1d2a8700a"
]);

const contradictionFinderHistoricalContextRequirementsWithoutCorpusPassages = withConditionalPrr([
  "accepted-graph-projection.v1",
  "evidence-summary.v1",
  "timeline-draft-summary.v1",
  "governance-locks.v1",
  "agent-memory-summary.v1",
  "task-run-history.v1",
  "workspace-runtime-status.v1"
]);

const contradictionFinderPreCorpusRendererHashes = new Set<string>([
  "sha256:e9dcb4de9a255e2bb0d1b01d335889d30965aa44b96aaf577e1f5349aa104a6b",
  "sha256:659d837936bd045290af9a13fe0f24c0451bb4e50aa83cd8c8dd318895c5ce37"
]);

const reportBuilderHistoricalContextRequirementsWithoutCorpusPassages = withConditionalPrr([
  "accepted-graph-projection.v1",
  "evidence-summary.v1",
  "timeline-draft-summary.v1",
  "contradiction-candidate-summary.v1",
  "governance-locks.v1",
  "agent-memory-summary.v1",
  "task-run-history.v1",
  "workspace-runtime-status.v1"
]);

const reportBuilderPreCorpusRendererHashes = new Set<string>([
  "sha256:7e03caf238230b5f99f40a1cf19cb205f0c4832e0e384d199c89b3d8c7fce4ba",
  "sha256:1d70dd90d036f2ffb46423435ffe9a6a08ea8b6dd585ff0c70ef19cbe04f0a98",
  "sha256:e850296c34ef81b44789e8db828b61e995cd968b61358357be8dd7ce93e56999",
  "sha256:2782c17062b750fd63549e4110572f372c8c2a5f32a7c7ac1cdae6f013eda976"
]);

export const productionSpecialistPromptRegistrations: readonly ProductionSpecialistPromptRegistration[] = Object.freeze([
  registration("prr-negotiation", "prr-negotiation.review.v1", "prr-negotiation.review-output.v1", always(["prr-read-model.v1", "jurisdiction-pack-summary.v1", "governance-locks.v1", "evidence-summary.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1", "corpus-passages.v1"]), standardAllowedOmissions, "sha256:1e101a629b6a053317d4c18124003d7ec5ffc428a9fda60cccca07ddf99e692d", 2, ["sha256:2de28135994b0e86b8e08ddb8503abe75aeafea2e943004814716960b561d728", "sha256:4a1eb0984f461ca19a04d1db88b3bfca914a3bd97e1db934c5ee653a43acdab9", "sha256:6b4982332f60ae1c357343a60a2f9eca9941ede96bcb72f73d8441d4f499ad25", "sha256:809789e7fa8b084bf45f327104cf9881fe7ec099bc0b6123058a98398f1d6484"]),
  registration("evidence-triage", "evidence-triage.classify.v1", "evidence-triage.classify-output.v1", withConditionalPrr(["evidence-summary.v1", "governance-locks.v1", "accepted-graph-projection.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1"]), conditionalPrrAllowedOmissions, "sha256:01213384479a56d1bbcbaa1d79ecc8cef795825315339c93391b65e4809db0f0", 1, ["sha256:677e218882f28b3a2d4ee5b71fdabf0f2bb8655a02e5392aedfd922ccd75df89", "sha256:33736084e38510f3c0cd0f8be81bb7df2f2557046fe5bae3699789161ffccdf6", "sha256:d86167ad42bc5917336f949efb53a1180bec0fc14f429e763d7b2474390610d0", "sha256:f4352cc8c007cf9424c6eae650a2798d61787b1931748bfc9c58526bca83eada"]),
  registration("timeline-builder", "timeline-builder.sourced-timeline.v1", "timeline-builder.sourced-timeline-output.v1", withConditionalPrr(["accepted-graph-projection.v1", "evidence-summary.v1", "governance-locks.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1", "corpus-passages.v1"]), conditionalPrrAllowedOmissions, "sha256:7b7de38aec2e5077d57fb9c1fc8c2e5fd3eac1ac082fb58b8145d4a7384d98da", 1, ["sha256:77f17c9e52594c37bd9bce161b17340c62ceb5e1ea1faf07546c7926bfc5ce04", "sha256:e39016f2833869b5929f2631d5643eae5f9f24866025e3872fc8fb3194879372", "sha256:e0cfb0bfa9723b584d1de8a7e79f451d604468092080ce1f81d2cce8e2a2b0ae", "sha256:4e4e211a462f7c41e095a0d836056677ec5db144e94fd987a17d5be1d2a8700a"]),
  registration("contradiction-finder", "contradiction-finder.candidates.v1", "contradiction-finder.candidates-output.v1", withConditionalPrr(["accepted-graph-projection.v1", "evidence-summary.v1", "timeline-draft-summary.v1", "governance-locks.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1", "corpus-passages.v1"]), conditionalPrrAllowedOmissions, "sha256:7775cb15ca4f633b2aeeb9355ed04060900bec57ffcf226f21dd3a7d93171c34", 1, ["sha256:e9dcb4de9a255e2bb0d1b01d335889d30965aa44b96aaf577e1f5349aa104a6b", "sha256:659d837936bd045290af9a13fe0f24c0451bb4e50aa83cd8c8dd318895c5ce37", "sha256:023a51d3e51e5b6ff56aae1ba1bd5bb317ce3df546d4b681c58a0cec090c6f8f", "sha256:19bf9a765d7308da64d5f868f9674b122ef04f1856d50d19f88a1ad6dc81a2a0"]),
  registration("investigation-planner", "investigation-planner.next-steps.v1", "investigation-planner.next-steps-output.v1", withConditionalPrr(["accepted-graph-projection.v1", "evidence-summary.v1", "timeline-draft-summary.v1", "contradiction-candidate-summary.v1", "governance-locks.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1", "corpus-passages.v1"]), conditionalPrrAllowedOmissions, "sha256:fe1bbefe3490f85cc1b29545c0ce0653b5aa5a4736961475d0d4f30ae46e0911", 2, ["sha256:192afe35662a256d6b837d449cfc09f3bdd06973aea87ef96706ced352875aa6", "sha256:a0aa7ecbc6937d89b1e4ce0c2b4929fd5b64fcbd2dc7820d6798145ad46da93f", "sha256:86a417ae6b70da61006b112810eaa655d02b268c75f3202715e89f6f372b1a93", "sha256:1b7d7b4a7183e774373c2e427a85f61f9702f3ea365149f0853681b3728f755b"]),
  registration("report-builder", "report-builder.packet-draft.v1", "report-builder.packet-draft-output.v1", withConditionalPrr(["accepted-graph-projection.v1", "evidence-summary.v1", "timeline-draft-summary.v1", "contradiction-candidate-summary.v1", "governance-locks.v1", "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1", "corpus-passages.v1"]), conditionalPrrAllowedOmissions, "sha256:fa52c702733f422883a2c6ad1dc2614b9ce6a1f2074258f44efa74b6f4af7426", 1, ["sha256:7e03caf238230b5f99f40a1cf19cb205f0c4832e0e384d199c89b3d8c7fce4ba", "sha256:1d70dd90d036f2ffb46423435ffe9a6a08ea8b6dd585ff0c70ef19cbe04f0a98", "sha256:e850296c34ef81b44789e8db828b61e995cd968b61358357be8dd7ce93e56999", "sha256:2782c17062b750fd63549e4110572f372c8c2a5f32a7c7ac1cdae6f013eda976"])
]);

const registrationByRunType = new Map(productionSpecialistPromptRegistrations.map((value) => [value.runType, value]));

export function productionSpecialistPromptRegistrationFor(runType: ProductionRunType): ProductionSpecialistPromptRegistration {
  const value = registrationByRunType.get(runType);
  if (value === undefined) throw new Error(`No production specialist prompt registration for ${runType}`);
  return value;
}

export function isRegisteredHistoricalOrCurrentRendererHash(
  registration: ProductionSpecialistPromptRegistration,
  rendererHash: string
): boolean {
  return rendererHash === registration.rendererHash ||
    registration.historicalRendererHashes.includes(rendererHash as `sha256:${string}`);
}

export function historicalContextRequirementsForRendererHash(
  registration: ProductionSpecialistPromptRegistration,
  rendererHash: string
): readonly ProductionContextRequirement[] {
  if (registration.runType === "prr-negotiation" && prrNegotiationPreCorpusRendererHashes.has(rendererHash)) {
    return prrNegotiationHistoricalContextRequirementsWithoutCorpusPassages;
  }
  if (registration.runType === "timeline-builder" && timelineBuilderPreCorpusRendererHashes.has(rendererHash)) {
    return timelineBuilderHistoricalContextRequirementsWithoutCorpusPassages;
  }
  if (registration.runType === "contradiction-finder" && contradictionFinderPreCorpusRendererHashes.has(rendererHash)) {
    return contradictionFinderHistoricalContextRequirementsWithoutCorpusPassages;
  }
  if (registration.runType === "report-builder" && reportBuilderPreCorpusRendererHashes.has(rendererHash)) {
    return reportBuilderHistoricalContextRequirementsWithoutCorpusPassages;
  }
  return registration.contextRequirements;
}
