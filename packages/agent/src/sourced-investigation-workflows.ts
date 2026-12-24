import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  serializeContextPackPayload,
  type ContextPackRef,
  type ContextPackRegistry,
  type VerifiedResolvedContextPack
} from "./context-packs.js";
import { lookupInvestigativeContextPackRegistrarEvidence } from "./investigative-context-packs.js";
import {
  corpusPassagesFromPacks,
  lookupCorpusPassagesContextPackRegistrarEvidence,
  verifyContradictionPassageCitations,
  verifyCorpusPassageCitations,
  type CorpusCitationAudit,
  type CorpusPassage,
  type CorpusPassagesPayload,
  type VerifiedContradictionPassageCitation,
  type VerifiedCorpusPassageCitation
} from "./investigative-specialist-tools.js";
import type { InvestigativeMultiTurnTelemetry } from "./investigative-multiturn-contracts.js";
import { lookupOperationalContextPackRegistrarEvidence } from "./operational-context-packs.js";
import { lookupPrrContextPackRegistrarEvidence } from "./prr-context-packs.js";
import { lookupSourcedInvestigationContextPackRegistrarEvidence } from "./sourced-investigation-context-packs.js";
import {
  productionSpecialistPromptRegistrationFor,
  verifyProductionSpecialistPromptArtifact
} from "./production-specialist-prompts.js";
import type { PromptArtifactEnvelope } from "./prompt-artifacts.js";
import type { ProductionRunScope } from "./production-specialist-registration-metadata.js";
import {
  buildSpecialistHandoffMaterial,
  canonicalSpecialistHandoffMaterialBytes,
  type SpecialistHandoffMaterial
} from "./specialist-handoff-manifest.js";
import {
  validateProductionSpecialistProviderOutput,
  type ContradictionFinderCandidatesOutput,
  type TimelineBuilderSourcedTimelineOutput
} from "./production-specialist-output-contracts.js";
import {
  normalizeSpecialistJsonValue,
  serializeSpecialistLocalArtifact
} from "./specialist-runner-kernel.js";

type SourcedInvestigationRunType = "timeline-builder" | "contradiction-finder";
type ContentHash = `sha256:${string}`;

export interface SourcedInvestigationArtifactStore {
  put(content: Buffer): Promise<{ readonly contentHash: ContentHash; readonly sizeBytes: number }>;
  get(contentHash: ContentHash): Promise<Buffer>;
}

export type SourcedInvestigationExecution =
  | {
      readonly mode: "local" | "fake";
      invoke(): Promise<unknown> | unknown;
    }
  | {
      readonly mode: "remote";
      invoke(): Promise<unknown> | unknown;
    };

export interface ExecuteSourcedInvestigationWorkflowInput {
  readonly runType: SourcedInvestigationRunType;
  readonly runId: string;
  readonly taskId: string;
  readonly investigationId?: string;
  readonly contextRegistry: ContextPackRegistry;
  readonly scope: ProductionRunScope;
  readonly promptRunId: string;
  readonly promptArtifact: PromptArtifactEnvelope;
  readonly artifactStore: SourcedInvestigationArtifactStore;
  readonly execution: SourcedInvestigationExecution;
}

export interface SourcedTimelineArtifact {
  readonly schemaVersion: "sourced-timeline-artifact.v1";
  readonly runId: string;
  readonly taskId: string;
  readonly investigationId?: string;
  readonly truthBoundary: {
    readonly advisoryOnly: true;
    readonly acceptedGraphMutationAllowed: false;
    readonly publicationAllowed: false;
  };
  readonly items: readonly SourcedTimelineArtifactItem[];
  readonly omittedSources: readonly {
    readonly sourceRef: string;
    readonly reason: string;
  }[];
  readonly omissionReasons: readonly string[];
  readonly unresolvedPrompts: readonly string[];
  readonly citationAudit?: CorpusCitationAudit;
  readonly contextPackRefs: readonly ContextPackRef[];
}

export interface SourcedTimelineArtifactItem {
  readonly itemId: string;
  readonly date?: string;
  readonly dateRange?: { readonly start: string; readonly end: string };
  readonly rangeEndpoints?: {
    readonly start: EvidenceCitation;
    readonly end: EvidenceCitation;
    readonly kind: "occurred" | "published";
    readonly proposalEventId: string;
    readonly acceptedEventId: string;
  };
  readonly precision: "year" | "month" | "day" | "range" | "unknown";
  readonly summary: string;
  readonly evidence: readonly EvidenceCitation[];
  readonly assertions: readonly AssertionCitation[];
  readonly prrEvents: readonly PrrEventCitation[];
  readonly contentHashRefs: readonly ContentHash[];
  readonly passageCitations?: readonly VerifiedCorpusPassageCitation[];
  readonly uncertainty: {
    readonly categories: readonly string[];
    readonly notes: readonly string[];
    readonly sourceRefs: readonly string[];
  };
}

export interface ContradictionCitationAudit {
  readonly offeredPassageCount: number;
  readonly citedPassageCount: number;
  readonly droppedCitationCount: number;
}

export interface ContradictionCandidateDossier {
  readonly schemaVersion: "contradiction-candidate-dossier.v1";
  readonly runId: string;
  readonly taskId: string;
  readonly investigationId?: string;
  readonly truthBoundary: {
    readonly advisoryOnly: true;
    readonly canRejectAssertion: false;
    readonly canContestAssertion: false;
    readonly canSupersedeAssertion: false;
    readonly canRelinkClaim: false;
    readonly acceptedGraphMutationAllowed: false;
    readonly publicationAllowed: false;
  };
  readonly candidates: readonly ContradictionCandidateArtifact[];
  readonly citationAudit?: ContradictionCitationAudit;
  readonly multiTurn?: InvestigativeMultiTurnTelemetry;
  readonly contextPackRefs: readonly ContextPackRef[];
}

export interface ContradictionCandidateArtifact {
  readonly candidateId: string;
  readonly comparedSourceRefs: readonly string[];
  readonly evidence: readonly EvidenceCitation[];
  readonly assertions: readonly AssertionCitation[];
  readonly prrEvents: readonly PrrEventCitation[];
  readonly timelineItemIds: readonly string[];
  readonly timelineItems: readonly TimelineCitation[];
  readonly evidenceContentHashes: readonly ContentHash[];
  readonly contentHashRefs: readonly ContentHash[];
  readonly passageCitations?: readonly VerifiedContradictionPassageCitation[];
  readonly category: string;
  readonly rationale: string;
  readonly confidence: number;
  readonly confidenceCaveat: string;
  readonly uncertaintyRefs: readonly string[];
  readonly alternativeExplanations: readonly string[];
  readonly requestedFollowupEvidence: readonly string[];
  readonly requiredReviewerAction: "review" | "request-evidence" | "request-claim-link-review";
}

export type SourcedInvestigationArtifact = SourcedTimelineArtifact | ContradictionCandidateDossier;

export interface ExecuteSourcedInvestigationWorkflowResult {
  readonly artifact: SourcedInvestigationArtifact;
  readonly artifactHash: ContentHash;
  readonly artifactBytes: Buffer;
  readonly handoffMaterial: SpecialistHandoffMaterial;
  readonly handoffMaterialBytes: Buffer;
}

interface EvidenceCitation {
  readonly evidenceId: string;
  readonly contentHash: ContentHash;
  readonly ingestionEventId: string;
}

interface AssertionCitation {
  readonly assertionId: string;
  readonly evidenceId: string;
  readonly evidenceContentHash: ContentHash;
  readonly proposedByEventId: string;
  readonly acceptedByEventId: string;
  readonly sourceEventIds: readonly string[];
  readonly rowHash?: ContentHash;
}

interface PrrEventCitation {
  readonly eventId: string;
  readonly type?: string;
  readonly occurredAt?: string;
  readonly contentHashes: readonly ContentHash[];
}

interface TimelineCitation {
  readonly itemId: string;
  readonly artifactHashes: readonly ContentHash[];
}

interface SourceCatalog {
  readonly evidence: ReadonlyMap<string, EvidenceCitation>;
  readonly assertions: ReadonlyMap<string, AssertionCitation>;
  readonly prrEvents: ReadonlyMap<string, PrrEventCitation>;
  readonly prrEventEvidence: ReadonlyMap<string, ReadonlyMap<string, ContentHash>>;
  readonly timelineItems: ReadonlyMap<string, TimelineCitation>;
  readonly sourceEventIds: readonly string[];
  readonly allRefs: ReadonlySet<string>;
}

type ExactSourceResolution =
  | { readonly kind: "evidence"; readonly citation: EvidenceCitation }
  | { readonly kind: "assertion"; readonly citation: AssertionCitation }
  | { readonly kind: "prr-event"; readonly citation: PrrEventCitation }
  | { readonly kind: "timeline-item"; readonly citation: TimelineCitation };

export async function executeSourcedInvestigationWorkflow(
  rawInput: ExecuteSourcedInvestigationWorkflowInput
): Promise<ExecuteSourcedInvestigationWorkflowResult> {
  const input = normalizeInput(rawInput);
  if (input.execution.mode === "remote") {
    throw new Error(
      "Remote context transfer is blocked until exact provider byte-transfer approval is validated by the authority-bound specialist runner."
    );
  }

  const contextPacks = await resolveAuthorityBoundContextPacks(input);
  const contextPackRefs = Object.freeze(contextPacks.map((pack) => pack.ref));
  const promptArtifact = verifyProductionSpecialistPromptArtifact({
    runType: input.runType,
    runId: input.promptRunId,
    taskId: input.taskId,
    generatedAt: input.promptArtifact.manifest.generatedAt,
    scope: input.scope,
    resolvedContextPacks: contextPacks,
    artifact: input.promptArtifact
  });
  const promptArtifactHash = promptArtifact.manifest.inputArtifactHash as ContentHash;
  const catalog = buildSourceCatalog(contextPacks);
  if (catalog.sourceEventIds.length === 0) {
    throw new Error("Sourced investigation context requires exact source-event provenance.");
  }

  const rawOutput = await input.execution.invoke();
  const artifact = input.runType === "timeline-builder"
    ? buildTimelineArtifactFromContext({
        runId: input.runId,
        taskId: input.taskId,
        ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
        contextPacks,
        rawOutput,
        executionMode: input.execution.mode
      })
    : buildContradictionDossierFromContext({
        runId: input.runId,
        taskId: input.taskId,
        ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
        contextPacks,
        rawOutput,
        requirePassageCitations: false
      });
  const artifactBytes = serializeSpecialistLocalArtifact(artifact);
  const artifactHash = hashBytes(artifactBytes);
  for (const pack of contextPacks) {
    await putAndReadExact(
      input.artifactStore,
      pack.ref.contentHash as ContentHash,
      Buffer.from(serializeContextPackPayload(pack.payload))
    );
  }
  await putAndReadExact(input.artifactStore, promptArtifactHash, promptArtifactReferenceBytes(promptArtifact));
  await putAndReadExact(input.artifactStore, artifactHash, artifactBytes);

  const outputArtifact = input.runType === "timeline-builder"
    ? Object.freeze({
        artifactId: `artifact_${input.runId}_timeline`,
        artifactKind: "timeline-artifact",
        schemaId: "timeline-builder-handoff.v1",
        artifactHash,
        safeSummary: "Local sourced timeline artifact is ready for human review."
      })
    : Object.freeze({
        artifactId: `artifact_${input.runId}_contradictions`,
        artifactKind: "contradiction-candidate-dossier",
        schemaId: "contradiction-finder-handoff.v1",
        artifactHash,
        safeSummary: "Local contradiction candidates are advisory and ready for human review."
      });
  const timelineCitationAudit = artifact.schemaVersion === "sourced-timeline-artifact.v1"
    ? artifact.citationAudit
    : undefined;
  const timelineSummary = timelineCitationAudit === undefined
    ? "A sourced local timeline is ready for human review."
    : `A sourced local timeline is ready for human review. Passage citations: ${timelineCitationAudit.citedPassageCount} cited, ${timelineCitationAudit.droppedCitationCount} dropped because the quote or passage did not match.`;
  const contradictionCitationAudit = artifact.schemaVersion === "contradiction-candidate-dossier.v1"
    ? artifact.citationAudit
    : undefined;
  const contradictionSummary = contradictionCitationAudit === undefined
    ? "A local contradiction-candidate dossier is ready for human review."
    : `A local contradiction-candidate dossier is ready for human review. Passage citations: ${contradictionCitationAudit.citedPassageCount} cited, ${contradictionCitationAudit.droppedCitationCount} dropped because the quote or passage did not match.`;
  const handoffMaterial = buildSpecialistHandoffMaterial({
    status: "ready-for-review",
    safeSummary: input.runType === "timeline-builder"
      ? timelineSummary
      : contradictionSummary,
    ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
    contextPackRefs,
    promptArtifactHash,
    outputArtifacts: [outputArtifact],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_review`,
      label: "Human review required",
      kind: "review",
      effect: "none",
      artifactId: outputArtifact.artifactId
    }],
    sourceEventIds: catalog.sourceEventIds,
    relatedEventIds: catalog.sourceEventIds
  });
  const handoffMaterialBytes = canonicalSpecialistHandoffMaterialBytes(handoffMaterial);

  return Object.freeze({
    artifact,
    artifactHash,
    artifactBytes: Buffer.from(artifactBytes),
    handoffMaterial,
    handoffMaterialBytes: Buffer.from(handoffMaterialBytes)
  });
}

function normalizeInput(input: ExecuteSourcedInvestigationWorkflowInput): ExecuteSourcedInvestigationWorkflowInput {
  const normalized = normalizeSpecialistJsonValue({
    runType: input.runType,
    runId: input.runId,
    taskId: input.taskId,
    ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
    promptRunId: input.promptRunId,
    scope: input.scope
  }, "Sourced investigation identity") as Record<string, unknown>;
  if (
    (normalized.runType !== "timeline-builder" && normalized.runType !== "contradiction-finder") ||
    typeof normalized.runId !== "string" || normalized.runId.length === 0 ||
    typeof normalized.taskId !== "string" || normalized.taskId.length === 0 ||
    (normalized.investigationId !== undefined &&
      (typeof normalized.investigationId !== "string" ||
        !/^[a-zA-Z][a-zA-Z0-9._:-]+$/.test(normalized.investigationId))) ||
    typeof normalized.promptRunId !== "string" || normalized.promptRunId.length === 0
  ) {
    throw new Error("Sourced investigation workflow identity is invalid.");
  }
  if (
    input.contextRegistry === null ||
    typeof input.contextRegistry !== "object" ||
    typeof input.contextRegistry.buildResolved !== "function" ||
    typeof input.contextRegistry.getDescriptor !== "function"
  ) {
    throw new Error("Sourced investigation workflow requires an authority-bearing context registry.");
  }
  if (input.promptArtifact === null || typeof input.promptArtifact !== "object") {
    throw new Error("Sourced investigation workflow requires a canonical production prompt artifact.");
  }
  if (typeof input.artifactStore?.put !== "function" || typeof input.artifactStore?.get !== "function") {
    throw new Error("Sourced investigation workflow requires exact content-addressed artifact storage.");
  }
  if (
    input.execution === undefined ||
    !["local", "fake", "remote"].includes(input.execution.mode) ||
    typeof input.execution.invoke !== "function"
  ) {
    throw new Error("Sourced investigation workflow execution mode is invalid.");
  }
  return Object.freeze({
    runType: normalized.runType,
    runId: normalized.runId,
    taskId: normalized.taskId,
    ...(normalized.investigationId === undefined ? {} : { investigationId: normalized.investigationId as string }),
    contextRegistry: input.contextRegistry,
    scope: normalized.scope as ProductionRunScope,
    promptRunId: normalized.promptRunId,
    promptArtifact: input.promptArtifact,
    artifactStore: input.artifactStore,
    execution: input.execution
  }) as ExecuteSourcedInvestigationWorkflowInput;
}

async function resolveAuthorityBoundContextPacks(
  input: ExecuteSourcedInvestigationWorkflowInput
): Promise<readonly VerifiedResolvedContextPack[]> {
  const registration = productionSpecialistPromptRegistrationFor(input.runType);
  const associatedPrr = input.scope.associatedPrrRequestId !== undefined;
  const requiredIds = registration.contextRequirements
    .filter((requirement) => requirement.requirementMode === "always" || associatedPrr)
    .map((requirement) => requirement.contextPackId);
  const resolved: VerifiedResolvedContextPack[] = [];
  for (const contextPackId of requiredIds) {
    const evidence = [
      lookupInvestigativeContextPackRegistrarEvidence(input.contextRegistry, contextPackId),
      lookupOperationalContextPackRegistrarEvidence(input.contextRegistry, contextPackId),
      lookupPrrContextPackRegistrarEvidence(input.contextRegistry, contextPackId),
      lookupSourcedInvestigationContextPackRegistrarEvidence(input.contextRegistry, contextPackId),
      lookupCorpusPassagesContextPackRegistrarEvidence(input.contextRegistry, contextPackId)
    ].filter((candidate) => candidate !== undefined);
    if (evidence.length !== 1) {
      throw new Error(`Sourced investigation context ${contextPackId} has no unique package-owned registrar authority.`);
    }
    resolved.push(await input.contextRegistry.buildResolved(contextPackId));
  }
  return Object.freeze(resolved);
}

function buildSourceCatalog(contextPacks: readonly VerifiedResolvedContextPack[]): SourceCatalog {
  const evidence = new Map<string, EvidenceCitation>();
  const assertions = new Map<string, AssertionCitation>();
  const prrEvents = new Map<string, PrrEventCitation>();
  const prrEventEvidence = new Map<string, Map<string, ContentHash>>();
  const timelineItems = new Map<string, TimelineCitation>();
  const sourceEventIds = new Set<string>();

  for (const pack of contextPacks) {
    for (const eventId of pack.ref.sourceEventIds ?? []) addEventId(sourceEventIds, eventId);
    const payload = record(pack.payload, `${pack.ref.contextPackId} payload`);
    if (pack.ref.contextPackId === "evidence-summary.v1") {
      for (const value of array(payload.items, "evidence-summary items")) {
        const item = record(value, "evidence-summary item");
        const citation = Object.freeze({
          evidenceId: text(item.evidenceId, "evidenceId"),
          contentHash: contentHash(item.contentHash, "evidence contentHash"),
          ingestionEventId: eventId(item.ingestionEventId, "evidence ingestionEventId")
        });
        addUnique(evidence, citation.evidenceId, citation, "evidence");
        sourceEventIds.add(citation.ingestionEventId);
      }
    }
    if (pack.ref.contextPackId === "accepted-graph-projection.v1") {
      const items = record(payload.items, "accepted graph items");
      for (const value of array(items.assertions, "accepted graph assertions")) {
        const item = record(value, "accepted graph assertion");
        const citation = Object.freeze({
          assertionId: text(item.assertionId, "assertionId"),
          evidenceId: text(item.evidenceId, "assertion evidenceId"),
          evidenceContentHash: contentHash(item.evidenceContentHash, "assertion evidenceContentHash"),
          proposedByEventId: eventId(item.proposedByEventId, "assertion proposedByEventId"),
          acceptedByEventId: eventId(item.acceptedByEventId, "assertion acceptedByEventId"),
          sourceEventIds: Object.freeze(array(item.sourceEventIds, "assertion sourceEventIds").map((id) => eventId(id, "assertion sourceEventId"))),
          ...(item.rowHash === undefined ? {} : { rowHash: contentHash(item.rowHash, "assertion rowHash") })
        });
        addUnique(assertions, citation.assertionId, citation, "assertion");
        sourceEventIds.add(citation.proposedByEventId);
        sourceEventIds.add(citation.acceptedByEventId);
        for (const id of citation.sourceEventIds) sourceEventIds.add(id);
      }
    }
    if (pack.ref.contextPackId === "prr-read-model.v1") {
      for (const value of optionalArray(payload.diagnostics, "PRR diagnostics")) {
        const item = record(value, "PRR diagnostic");
        mergePrrEvent(prrEvents, {
          eventId: eventId(item.eventId, "PRR eventId"),
          ...(item.type === undefined ? {} : { type: text(item.type, "PRR event type") }),
          ...(item.occurredAt === undefined ? {} : { occurredAt: text(item.occurredAt, "PRR event occurredAt") }),
          contentHashes: Object.freeze([])
        });
      }
      const requestStream = payload.requestStream === undefined ? undefined : record(payload.requestStream, "PRR requestStream");
      for (const value of optionalArray(requestStream?.sourceEventIds, "PRR sourceEventIds")) {
        mergePrrEvent(prrEvents, { eventId: eventId(value, "PRR sourceEventId"), contentHashes: Object.freeze([]) });
      }
      if (payload.sourceRefs !== undefined) {
        const refs = record(payload.sourceRefs, "PRR sourceRefs");
        for (const value of optionalArray(refs.evidence, "PRR evidence refs")) {
          const item = record(value, "PRR hash ref");
          const sourceEventId = eventId(item.sourceEventId, "PRR hash sourceEventId");
          const hash = contentHash(item.contentHash, "PRR contentHash");
          mergePrrEvent(prrEvents, {
            eventId: sourceEventId,
            contentHashes: Object.freeze([hash])
          });
          if (typeof item.id === "string" && item.id.length > 0) {
            const bound = prrEventEvidence.get(sourceEventId) ?? new Map<string, ContentHash>();
            const existingHash = bound.get(item.id);
            if (existingHash !== undefined && existingHash !== hash) {
              throw new Error("PRR source event evidence hash conflicts across context rows.");
            }
            bound.set(item.id, hash);
            prrEventEvidence.set(sourceEventId, bound);
          }
        }
        for (const value of optionalArray(refs.correspondence, "PRR correspondence refs")) {
          const item = record(value, "PRR hash ref");
          mergePrrEvent(prrEvents, {
            eventId: eventId(item.sourceEventId, "PRR hash sourceEventId"),
            contentHashes: Object.freeze([contentHash(item.contentHash, "PRR contentHash")])
          });
        }
      }
      for (const id of prrEvents.keys()) sourceEventIds.add(id);
    }
    if (pack.ref.contextPackId === "timeline-draft-summary.v1") {
      for (const value of optionalArray(payload.items, "timeline summary items")) {
        const item = record(value, "timeline summary item");
        const hashes = item.artifactHash === undefined
          ? []
          : [contentHash(item.artifactHash, "timeline artifactHash")];
        const citation = Object.freeze({
          itemId: text(item.itemId, "timeline itemId"),
          artifactHashes: uniqueSorted(hashes)
        });
        addUnique(timelineItems, citation.itemId, citation, "timeline item");
      }
    }
  }

  const allRefs = new Set<string>([
    ...evidence.keys(),
    ...assertions.keys(),
    ...prrEvents.keys(),
    ...timelineItems.keys()
  ]);
  const catalogEntryCount = evidence.size + assertions.size + prrEvents.size + timelineItems.size;
  if (allRefs.size !== catalogEntryCount) {
    throw new Error("Sourced investigation context contains an ambiguous cross-catalog source identity.");
  }
  return Object.freeze({
    evidence,
    assertions,
    prrEvents,
    prrEventEvidence,
    timelineItems,
    sourceEventIds: Object.freeze([...sourceEventIds].sort()),
    allRefs
  });
}

const timelineSchemaChunkLimit = 24;
const maxTimelineChunkedEntries = 1_000;

export function validateTimelineBuilderOutputChunked(
  rawOutput: unknown
): TimelineBuilderSourcedTimelineOutput {
  if (
    rawOutput !== null &&
    typeof rawOutput === "object" &&
    !Array.isArray(rawOutput)
  ) {
    const recordValue = rawOutput as Record<string, unknown>;
    const rawOmitted = Array.isArray(recordValue.omittedSources) ? recordValue.omittedSources : undefined;
    const rawUnresolved = Array.isArray(recordValue.unresolvedPrompts) ? recordValue.unresolvedPrompts : undefined;
    const needsChunking =
      (rawOmitted !== undefined && rawOmitted.length > timelineSchemaChunkLimit) ||
      (rawUnresolved !== undefined && rawUnresolved.length > timelineSchemaChunkLimit);
    if (needsChunking) {
      if (
        (rawOmitted !== undefined && rawOmitted.length > maxTimelineChunkedEntries) ||
        (rawUnresolved !== undefined && rawUnresolved.length > maxTimelineChunkedEntries)
      ) {
        throw new Error("Timeline omitted-source or unresolved-prompt count exceeds bounded validation limits.");
      }
      const head = validateProductionSpecialistProviderOutput({
        runType: "timeline-builder",
        value: {
          ...recordValue,
          ...(rawOmitted === undefined ? {} : { omittedSources: rawOmitted.slice(0, timelineSchemaChunkLimit) }),
          ...(rawUnresolved === undefined ? {} : { unresolvedPrompts: rawUnresolved.slice(0, timelineSchemaChunkLimit) })
        }
      });
      if (head.runType !== "timeline-builder") throw new Error("Timeline output type is invalid.");
      const omittedSources = [...head.value.omittedSources];
      const unresolvedPrompts = [...head.value.unresolvedPrompts];
      const maxLength = Math.max(rawOmitted?.length ?? 0, rawUnresolved?.length ?? 0);
      for (let offset = timelineSchemaChunkLimit; offset < maxLength; offset += timelineSchemaChunkLimit) {
        const chunk = validateProductionSpecialistProviderOutput({
          runType: "timeline-builder",
          value: {
            timelineItems: [],
            omissionReasons: [],
            omittedSources: rawOmitted === undefined ? [] : rawOmitted.slice(offset, offset + timelineSchemaChunkLimit),
            unresolvedPrompts: rawUnresolved === undefined ? [] : rawUnresolved.slice(offset, offset + timelineSchemaChunkLimit)
          }
        });
        if (chunk.runType !== "timeline-builder") throw new Error("Timeline output type is invalid.");
        omittedSources.push(...chunk.value.omittedSources);
        unresolvedPrompts.push(...chunk.value.unresolvedPrompts);
      }
      return deepFreeze({
        timelineItems: head.value.timelineItems,
        omissionReasons: head.value.omissionReasons,
        omittedSources,
        unresolvedPrompts
      }) as TimelineBuilderSourcedTimelineOutput;
    }
  }
  const envelope = validateProductionSpecialistProviderOutput({ runType: "timeline-builder", value: rawOutput });
  if (envelope.runType !== "timeline-builder") throw new Error("Timeline output type is invalid.");
  return envelope.value;
}

export interface BuildTimelineArtifactFromContextInput {
  readonly runId: string;
  readonly taskId: string;
  readonly investigationId?: string;
  readonly contextPacks: readonly VerifiedResolvedContextPack[];
  readonly rawOutput: unknown;
  readonly executionMode?: "local" | "fake" | "remote";
  readonly withheldEvidenceIds?: ReadonlySet<string>;
  readonly allowMultipleCitationsPerEvidence?: boolean;
  readonly fillUncitedEvidenceAsOmitted?: boolean;
}

export function buildTimelineArtifactFromContext(
  input: BuildTimelineArtifactFromContextInput
): SourcedTimelineArtifact {
  const contextPackRefs = Object.freeze(input.contextPacks.map((pack) => pack.ref));
  const catalog = buildSourceCatalog(input.contextPacks);
  const corpus = corpusPassagesFromPacks(input.contextPacks);
  const executionMode = input.executionMode ?? "local";
  const offeredPassageCount = corpus?.status === "bound" ? corpus.passages.length : 0;
  let citedPassageCount = 0;
  let droppedCitationCount = 0;
  const output: TimelineBuilderSourcedTimelineOutput = validateTimelineBuilderOutputChunked(input.rawOutput);
  const itemIds = new Set<string>();
  const items = output.timelineItems.map((item): SourcedTimelineArtifactItem => {
    if (itemIds.has(item.itemId)) throw new Error("Timeline item IDs must be stable and unique.");
    itemIds.add(item.itemId);
    const evidence = item.evidenceRefs.map((ref) => requiredCatalogRef(catalog.evidence, ref, "timeline evidence"));
    const assertions = item.assertionRefs.map((ref) => requiredCatalogRef(catalog.assertions, ref, "timeline assertion"));
    const prrEvents = item.prrEventRefs.map((ref) => requiredCatalogRef(catalog.prrEvents, ref, "timeline PRR event"));
    const endpoints = item.rangeEndpointRefs;
    if (endpoints && (executionMode !== "local" ||
        !catalog.sourceEventIds.includes(endpoints.proposalEventId) || !catalog.sourceEventIds.includes(endpoints.acceptedEventId))) {
      throw new Error("Timeline range endpoints require exact local graph provenance.");
    }
    const rangeEndpoints = endpoints && {
      ...endpoints,
      start: requiredCatalogRef(catalog.evidence, endpoints.start, "timeline range start evidence"),
      end: requiredCatalogRef(catalog.evidence, endpoints.end, "timeline range end evidence")
    };
    if (
      input.withheldEvidenceIds !== undefined &&
      (
        evidence.some((citation) => input.withheldEvidenceIds!.has(citation.evidenceId)) ||
        assertions.some((citation) => input.withheldEvidenceIds!.has(citation.evidenceId)) ||
        (rangeEndpoints !== undefined && (
          input.withheldEvidenceIds.has(rangeEndpoints.start.evidenceId) ||
          input.withheldEvidenceIds.has(rangeEndpoints.end.evidenceId)
        ))
      )
    ) {
      throw new Error("Timeline item cannot cite governance-withheld evidence.");
    }
    const citedRefs = new Set([...item.evidenceRefs, ...item.assertionRefs, ...item.prrEventRefs,
      ...(endpoints ? [endpoints.start, endpoints.end] : [])]);
    if (citedRefs.size === 0) throw new Error("Timeline item requires at least one exact source ref; unsourced items are rejected.");
    const expectedHashes = uniqueSorted([
      ...evidence.map((citation) => citation.contentHash),
      ...(rangeEndpoints ? [rangeEndpoints.start.contentHash, rangeEndpoints.end.contentHash] : []),
      ...assertions.map((citation) => citation.evidenceContentHash),
      ...prrEvents.flatMap((citation) => citation.contentHashes)
    ]);
    if (expectedHashes.length === 0 || !sameStringSet(item.contentHashRefs, expectedHashes)) {
      throw new Error("Timeline content-hash refs must exactly match cited source provenance.");
    }
    if (
      item.uncertaintyCategories.length > 0 &&
      (item.uncertaintyNotes.length === 0 || item.uncertaintySourceRefs.length === 0)
    ) {
      throw new Error("Timeline uncertainty requires exact notes and source refs.");
    }
    for (const ref of item.uncertaintySourceRefs) {
      if (!citedRefs.has(ref)) throw new Error("Timeline uncertainty source ref is not an exact item citation.");
    }
    const allowedEvidence = new Map<string, ContentHash>([
      ...evidence.map((citation) => [citation.evidenceId, citation.contentHash] as const),
      ...(rangeEndpoints
        ? [
            [rangeEndpoints.start.evidenceId, rangeEndpoints.start.contentHash] as const,
            [rangeEndpoints.end.evidenceId, rangeEndpoints.end.contentHash] as const
          ]
        : []),
      ...assertions.map((citation) => [citation.evidenceId, citation.evidenceContentHash] as const),
      ...prrEvents.flatMap((citation) =>
        [...(catalog.prrEventEvidence.get(citation.eventId)?.entries() ?? [])].filter(
          ([evidenceId, evidenceHash]) => catalog.evidence.get(evidenceId)?.contentHash === evidenceHash
        )
      )
    ]);
    const verifiedCitations = verifyCorpusPassageCitations(item.passageCitations, corpus, allowedEvidence);
    citedPassageCount += verifiedCitations.citations.length;
    droppedCitationCount += verifiedCitations.droppedCitationCount;
    return deepFreeze({
      itemId: item.itemId,
      ...(item.date === undefined ? {} : { date: item.date }),
      ...(item.dateRange === undefined ? {} : { dateRange: { ...item.dateRange } }),
      ...(rangeEndpoints === undefined ? {} : { rangeEndpoints }),
      precision: item.precision,
      summary: item.summary,
      evidence,
      assertions,
      prrEvents,
      contentHashRefs: expectedHashes,
      ...(verifiedCitations.citations.length === 0 ? {} : { passageCitations: verifiedCitations.citations }),
      uncertainty: {
        categories: [...item.uncertaintyCategories],
        notes: [...item.uncertaintyNotes],
        sourceRefs: [...item.uncertaintySourceRefs]
      }
    }) as SourcedTimelineArtifactItem;
  });
  const omittedSources = output.omittedSources.map((omission) => {
    if (!catalog.evidence.has(omission.sourceRef)) {
      throw new Error("Timeline omitted-source reason references unknown selected evidence.");
    }
    return Object.freeze({ ...omission });
  });
  const selectedEvidenceIds = [...catalog.evidence.keys()];
  const directEvidenceCitations = output.timelineItems.flatMap((item) => item.evidenceRefs);
  const omittedEvidenceIds = output.omittedSources.map((omission) => omission.sourceRef);
  const endpointEvidenceIds = items.flatMap(item => item.rangeEndpoints
    ? [item.rangeEndpoints.start.evidenceId, item.rangeEndpoints.end.evidenceId] : []);
  const assertionEvidenceIds = items.flatMap((item) => item.assertions.map((assertion) => assertion.evidenceId));
  const citedCounts = new Map<string, number>();
  for (const evidenceId of directEvidenceCitations) {
    citedCounts.set(evidenceId, (citedCounts.get(evidenceId) ?? 0) + 1);
  }
  const omittedCounts = new Map<string, number>();
  for (const evidenceId of omittedEvidenceIds) {
    omittedCounts.set(evidenceId, (omittedCounts.get(evidenceId) ?? 0) + 1);
  }
  const allOmittedSources = [...omittedSources];
  const omissionReasons = [...output.omissionReasons];
  if (input.fillUncitedEvidenceAsOmitted === true) {
    const citedSet = new Set<string>([...citedCounts.keys(), ...endpointEvidenceIds, ...assertionEvidenceIds]);
    const missing = selectedEvidenceIds
      .filter((evidenceId) => !citedSet.has(evidenceId) && !omittedCounts.has(evidenceId))
      .sort((left, right) => left.localeCompare(right));
    for (const evidenceId of missing) {
      allOmittedSources.push(Object.freeze({
        sourceRef: evidenceId,
        reason: input.withheldEvidenceIds?.has(evidenceId) === true
          ? "Selected evidence was withheld from model input by governance."
          : "No grounded timeline item cited this selected evidence."
      }));
      omittedCounts.set(evidenceId, 1);
    }
    if (missing.length > 0 && omissionReasons.length === 0) {
      omissionReasons.push("Selected evidence without a grounded timeline item was omitted.");
    }
  }
  if (
    (input.allowMultipleCitationsPerEvidence !== true && [...citedCounts.values()].some((count) => count !== 1)) ||
    [...omittedCounts.values()].some((count) => count !== 1) ||
    [...citedCounts.keys(), ...endpointEvidenceIds, ...assertionEvidenceIds].some((evidenceId) => omittedCounts.has(evidenceId)) ||
    !sameStringSet([...new Set([...citedCounts.keys(), ...endpointEvidenceIds, ...assertionEvidenceIds, ...omittedCounts.keys()])], selectedEvidenceIds)
  ) {
    throw new Error(
      "Timeline selected evidence coverage must cite or explicitly omit every selected evidence ID exactly once."
    );
  }
  const citationAudit = corpus?.status !== "bound" && offeredPassageCount === 0 && droppedCitationCount === 0
    ? undefined
    : Object.freeze({
        offeredPassageCount,
        citedPassageCount,
        droppedCitationCount
      });
  return deepFreeze({
    schemaVersion: "sourced-timeline-artifact.v1",
    runId: input.runId,
    taskId: input.taskId,
    ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
    truthBoundary: {
      advisoryOnly: true,
      acceptedGraphMutationAllowed: false,
      publicationAllowed: false
    },
    items,
    omittedSources: allOmittedSources,
    omissionReasons,
    unresolvedPrompts: [...output.unresolvedPrompts],
    ...(citationAudit === undefined ? {} : { citationAudit }),
    contextPackRefs
  }) as SourcedTimelineArtifact;
}

export interface BuildContradictionDossierFromContextInput {
  readonly runId: string;
  readonly taskId: string;
  readonly investigationId?: string;
  readonly contextPacks: readonly VerifiedResolvedContextPack[];
  readonly rawOutput: unknown;
  readonly requirePassageCitations?: boolean;
  readonly withheldEvidenceIds?: ReadonlySet<string>;
  readonly additionalPassages?: readonly CorpusPassage[];
  readonly additionalEvidence?: ReadonlyMap<string, {
    readonly evidenceId: string;
    readonly contentHash: ContentHash;
    readonly ingestionEventId: string;
  }>;
  readonly multiTurn?: InvestigativeMultiTurnTelemetry;
}

export function buildContradictionDossierFromContext(
  input: BuildContradictionDossierFromContextInput
): ContradictionCandidateDossier {
  const contextPackRefs = Object.freeze(input.contextPacks.map((pack) => pack.ref));
  const baseCatalog = buildSourceCatalog(input.contextPacks);
  const catalog: SourceCatalog = input.additionalEvidence === undefined || input.additionalEvidence.size === 0
    ? baseCatalog
    : (() => {
        const evidence = new Map(baseCatalog.evidence);
        const allRefs = new Set(baseCatalog.allRefs);
        for (const [evidenceId, citation] of input.additionalEvidence) {
          if (input.withheldEvidenceIds?.has(evidenceId)) continue;
          if (!evidence.has(evidenceId)) {
            evidence.set(evidenceId, Object.freeze({ ...citation }));
            allRefs.add(evidenceId);
          }
        }
        return Object.freeze({
          ...baseCatalog,
          evidence,
          allRefs
        });
      })();
  const baseCorpus = corpusPassagesFromPacks(input.contextPacks);
  const corpus: CorpusPassagesPayload | undefined =
    input.additionalPassages === undefined || input.additionalPassages.length === 0
      ? baseCorpus
      : (() => {
          const existingPassages = baseCorpus?.passages ?? [];
          const seenPassageIds = new Set(existingPassages.map((passage) => passage.passageId));
          const mergedPassages: CorpusPassage[] = [...existingPassages];
          for (const extra of input.additionalPassages) {
            if (seenPassageIds.has(extra.passageId)) continue;
            seenPassageIds.add(extra.passageId);
            mergedPassages.push(extra);
          }
          return {
            schemaVersion: "corpus-passages.v1" as const,
            status: "bound" as const,
            trust: "untrusted-source-text" as const,
            queryPlan: baseCorpus?.queryPlan ?? { exact: [], bm25: [] },
            bm25: baseCorpus?.bm25 ?? "ranked",
            passages: mergedPassages,
            omitted: baseCorpus?.omitted ?? { outOfScope: 0, governance: 0, secretRisk: 0, overLength: 0, budget: 0 }
          };
        })();
  const envelope = validateProductionSpecialistProviderOutput({ runType: "contradiction-finder", value: input.rawOutput });
  if (envelope.runType !== "contradiction-finder") throw new Error("Contradiction output type is invalid.");
  const output: ContradictionFinderCandidatesOutput = envelope.value;
  const candidateIds = new Set<string>();
  const offeredPassageCount = corpus?.status === "bound" ? corpus.passages.length : 0;
  let citedPassageCount = 0;
  let droppedCitationCount = 0;
  const candidates = output.candidates.map((candidate): ContradictionCandidateArtifact => {
    if (candidateIds.has(candidate.candidateId)) throw new Error("Contradiction candidate IDs must be stable and unique.");
    candidateIds.add(candidate.candidateId);
    const comparedSourceRefs = [...candidate.comparedSourceRefs];
    if (new Set(comparedSourceRefs).size < 2) {
      throw new Error("Contradiction comparison requires at least two distinct exact source refs.");
    }
    for (const ref of comparedSourceRefs) {
      if (!catalog.allRefs.has(ref)) throw new Error("Contradiction comparison references an unknown exact source.");
    }
    const resolutions = comparedSourceRefs.map((ref) => resolveExactSource(catalog, ref));
    const evidence = resolutions
      .filter((resolution): resolution is Extract<ExactSourceResolution, { readonly kind: "evidence" }> => resolution.kind === "evidence")
      .map((resolution) => resolution.citation);
    const assertions = resolutions
      .filter((resolution): resolution is Extract<ExactSourceResolution, { readonly kind: "assertion" }> => resolution.kind === "assertion")
      .map((resolution) => resolution.citation);
    const prrEvents = resolutions
      .filter((resolution): resolution is Extract<ExactSourceResolution, { readonly kind: "prr-event" }> => resolution.kind === "prr-event")
      .map((resolution) => resolution.citation);
    const timelineItems = resolutions
      .filter((resolution): resolution is Extract<ExactSourceResolution, { readonly kind: "timeline-item" }> => resolution.kind === "timeline-item")
      .map((resolution) => resolution.citation);
    if (
      !sameStringSet(candidate.evidenceIds, evidence.map((citation) => citation.evidenceId)) ||
      !sameStringSet(candidate.assertionIds, assertions.map((citation) => citation.assertionId)) ||
      !sameStringSet(candidate.prrEventRefs, prrEvents.map((citation) => citation.eventId)) ||
      !sameStringSet(candidate.timelineItemIds, timelineItems.map((citation) => citation.itemId))
    ) {
      throw new Error("Every contradiction compared source requires exactly one matching typed citation binding.");
    }
    if (
      input.withheldEvidenceIds !== undefined &&
      (
        evidence.some((citation) => input.withheldEvidenceIds!.has(citation.evidenceId)) ||
        assertions.some((citation) => input.withheldEvidenceIds!.has(citation.evidenceId))
      )
    ) {
      throw new Error("Contradiction candidate cannot cite governance-withheld evidence.");
    }
    const expectedEvidenceHashes = uniqueSorted(evidence.map((citation) => citation.contentHash));
    if (!sameStringSet(candidate.evidenceContentHashes, expectedEvidenceHashes)) {
      throw new Error("Contradiction evidence content hashes must exactly match cited evidence.");
    }
    for (const ref of candidate.uncertaintyRefs) {
      if (!comparedSourceRefs.includes(ref)) throw new Error("Contradiction uncertainty ref is not one of the exact compared sources.");
    }
    if (candidate.alternativeExplanations.length === 0 || candidate.requestedFollowupEvidence.length === 0) {
      throw new Error("Contradiction candidates require alternative explanations and requested follow-up evidence.");
    }
    const allowedEvidence = new Map(evidence.map((citation) => [citation.evidenceId, citation.contentHash]));
    const verifiedCitations = verifyContradictionPassageCitations(candidate.passageCitations, corpus, allowedEvidence);
    citedPassageCount += verifiedCitations.citations.length;
    droppedCitationCount += verifiedCitations.droppedCitationCount;
    const enforceMultiDocQuotes = input.requirePassageCitations === true ||
      (offeredPassageCount > 0 && candidate.passageCitations.length > 0);
    if (enforceMultiDocQuotes) {
      if (evidence.length < 2 || expectedEvidenceHashes.length < 2) {
        throw new Error("Multi-document contradiction candidates require at least two distinct evidence items with distinct content hashes.");
      }
      const quotedEvidenceIds = new Set(verifiedCitations.citations.map((citation) => citation.evidenceId));
      const quotedContentHashes = new Set(verifiedCitations.citations.map((citation) => citation.contentHash));
      if (quotedEvidenceIds.size < 2 || quotedContentHashes.size < 2) {
        throw new Error("Contradiction candidates require verified verbatim passage quotes from at least two distinct documents.");
      }
    }
    return deepFreeze({
      candidateId: candidate.candidateId,
      comparedSourceRefs,
      evidence,
      assertions,
      prrEvents,
      timelineItemIds: timelineItems.map((item) => item.itemId),
      timelineItems,
      evidenceContentHashes: expectedEvidenceHashes,
      contentHashRefs: uniqueSorted([
        ...evidence.map((citation) => citation.contentHash),
        ...assertions.flatMap((citation) => [
          citation.evidenceContentHash,
          ...(citation.rowHash === undefined ? [] : [citation.rowHash])
        ]),
        ...prrEvents.flatMap((citation) => citation.contentHashes),
        ...timelineItems.flatMap((citation) => citation.artifactHashes)
      ]),
      ...(verifiedCitations.citations.length === 0 ? {} : { passageCitations: verifiedCitations.citations }),
      category: candidate.category,
      rationale: candidate.rationale,
      confidence: candidate.confidence,
      confidenceCaveat: candidate.confidenceCaveat,
      uncertaintyRefs: [...candidate.uncertaintyRefs],
      alternativeExplanations: [...candidate.alternativeExplanations],
      requestedFollowupEvidence: [...candidate.requestedFollowupEvidence],
      requiredReviewerAction: candidate.requiredReviewerAction
    }) as ContradictionCandidateArtifact;
  });
  const citationAudit = corpus?.status !== "bound" && offeredPassageCount === 0 && droppedCitationCount === 0
    ? undefined
    : Object.freeze({
        offeredPassageCount,
        citedPassageCount,
        droppedCitationCount
      });
  return deepFreeze({
    schemaVersion: "contradiction-candidate-dossier.v1",
    runId: input.runId,
    taskId: input.taskId,
    ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
    truthBoundary: {
      advisoryOnly: true,
      canRejectAssertion: false,
      canContestAssertion: false,
      canSupersedeAssertion: false,
      canRelinkClaim: false,
      acceptedGraphMutationAllowed: false,
      publicationAllowed: false
    },
    candidates,
    ...(citationAudit === undefined ? {} : { citationAudit }),
    ...(input.multiTurn === undefined ? {} : { multiTurn: input.multiTurn }),
    contextPackRefs
  }) as ContradictionCandidateDossier;
}

async function putAndReadExact(
  store: SourcedInvestigationArtifactStore,
  expectedHash: ContentHash,
  bytes: Buffer
): Promise<void> {
  const receipt = normalizeSpecialistJsonValue(
    await store.put(Buffer.from(bytes)),
    "Sourced investigation artifact receipt"
  ) as Record<string, unknown>;
  if (
    Object.keys(receipt).sort().join(",") !== "contentHash,sizeBytes" ||
    receipt.contentHash !== expectedHash ||
    receipt.sizeBytes !== bytes.byteLength
  ) {
    throw new Error("Sourced investigation artifact store returned a mismatched receipt.");
  }
  const readback = await store.get(expectedHash);
  if (!Buffer.isBuffer(readback) || !readback.equals(bytes)) {
    throw new Error("Sourced investigation artifact exact-byte readback failed.");
  }
}

function promptArtifactReferenceBytes(promptArtifact: PromptArtifactEnvelope): Buffer {
  const { inputArtifactHash: _inputArtifactHash, ...manifestWithoutHash } = promptArtifact.manifest;
  return Buffer.from(serializeContextPackPayload({
    manifest: manifestWithoutHash,
    text: promptArtifact.text
  }));
}

function mergePrrEvent(map: Map<string, PrrEventCitation>, value: PrrEventCitation): void {
  const existing = map.get(value.eventId);
  if (existing === undefined) {
    map.set(value.eventId, Object.freeze({
      ...value,
      contentHashes: uniqueSorted(value.contentHashes)
    }));
    return;
  }
  if (
    existing.type !== undefined && value.type !== undefined && existing.type !== value.type ||
    existing.occurredAt !== undefined && value.occurredAt !== undefined && existing.occurredAt !== value.occurredAt
  ) {
    throw new Error("PRR source event provenance conflicts across context rows.");
  }
  map.set(value.eventId, Object.freeze({
    eventId: value.eventId,
    ...((existing.type ?? value.type) === undefined ? {} : { type: existing.type ?? value.type }),
    ...((existing.occurredAt ?? value.occurredAt) === undefined
      ? {}
      : { occurredAt: existing.occurredAt ?? value.occurredAt }),
    contentHashes: uniqueSorted([...existing.contentHashes, ...value.contentHashes])
  }));
}

function addUnique<T>(map: Map<string, T>, id: string, value: T, label: string): void {
  if (map.has(id)) throw new Error(`Duplicate ${label} source identity.`);
  map.set(id, value);
}

function requiredCatalogRef<T>(map: ReadonlyMap<string, T>, ref: string, label: string): T {
  const value = map.get(ref);
  if (value === undefined) throw new Error(`${label} ref is not grounded in verified context.`);
  return value;
}

function resolveExactSource(catalog: SourceCatalog, ref: string): ExactSourceResolution {
  const matches: ExactSourceResolution[] = [];
  const evidence = catalog.evidence.get(ref);
  if (evidence !== undefined) matches.push({ kind: "evidence", citation: evidence });
  const assertion = catalog.assertions.get(ref);
  if (assertion !== undefined) matches.push({ kind: "assertion", citation: assertion });
  const prrEvent = catalog.prrEvents.get(ref);
  if (prrEvent !== undefined) matches.push({ kind: "prr-event", citation: prrEvent });
  const timelineItem = catalog.timelineItems.get(ref);
  if (timelineItem !== undefined) matches.push({ kind: "timeline-item", citation: timelineItem });
  if (matches.length !== 1) {
    throw new Error("Contradiction compared source must resolve exactly once into citation data.");
  }
  return Object.freeze(matches[0]!);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a plain object.`);
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  return value;
}

function optionalArray(value: unknown, label: string): readonly unknown[] {
  return value === undefined ? Object.freeze([]) : array(value, label);
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be non-empty text.`);
  return value;
}

function eventId(value: unknown, label: string): string {
  const id = text(value, label);
  if (!/^evt_[a-zA-Z0-9_-]+$/.test(id)) throw new Error(`${label} must be an event ID.`);
  return id;
}

function addEventId(target: Set<string>, value: unknown): void {
  target.add(eventId(value, "context sourceEventId"));
}

function contentHash(value: unknown, label: string): ContentHash {
  if (typeof value !== "string" || !isHash(value)) throw new Error(`${label} must be a SHA-256 hash.`);
  return value;
}

function isHash(value: string): value is ContentHash {
  return /^sha256:[a-f0-9]{64}$/.test(value);
}

function hashBytes(bytes: Buffer): ContentHash {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function uniqueSorted<T extends string>(values: readonly T[]): readonly T[] {
  return Object.freeze([...new Set(values)].sort()) as readonly T[];
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === left.length && rightSet.size === right.length &&
    leftSet.size === rightSet.size && [...leftSet].every((value) => rightSet.has(value));
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
