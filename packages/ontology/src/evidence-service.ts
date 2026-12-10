import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import {
  actorRefSchema,
  sourceRefSchema,
  type AppendableKnowledgeEvent,
  type KnowledgeEvent,
  type KnowledgeEventOf
} from "./contracts.js";
import type { FileBlobStore } from "./blob-store.js";
import type { EventLedger } from "./event-ledger.js";
import { buildGovernanceProjection } from "./governance-projection.js";
import { restrictedExportTags } from "./governance-policy.js";

type ActorRef = z.infer<typeof actorRefSchema>;
type SourceRef = z.infer<typeof sourceRefSchema>;

export interface EvidenceIngestionInput {
  evidenceId: string;
  content: Buffer;
  mediaType: string;
  source: SourceRef;
  actor: ActorRef;
}

interface EvidenceServiceDependencies {
  blobStore: FileBlobStore;
  ledger: EventLedger;
}

type AssertionObject = string | number | boolean | null;

export interface EvidenceAssertionCandidateInput {
  assertionId: string;
  evidenceId: string;
  subjectRef?: string;
  predicate: string;
  object: AssertionObject;
  confidence: number;
  grounding?: KnowledgeEventOf<"assertion.proposed">["payload"]["grounding"];
  actor: ActorRef;
  modelInvocation?: {
    readonly runId: string;
    readonly invocationId: string;
    readonly completedEventId: string;
  };
}

export interface EvidenceProposalEligibility {
  readonly evidence?: KnowledgeEventOf<"evidence.ingested">;
  readonly provenanceEventIds: readonly string[];
  readonly reconciledOccurrenceIds: readonly string[];
  readonly provenanceComplete: boolean;
  readonly selectable: boolean;
  readonly blockingReasons: readonly string[];
}

export interface PreparedEvidenceAssertionCandidate {
  readonly assertionId: string;
  readonly evidenceReferences: ReadonlyArray<{
    readonly evidenceId: string;
    readonly contentHash: string;
    readonly eventIds: readonly string[];
  }>;
  readonly reviewState: "proposed";
  readonly reviewRequired: true;
  readonly event: KnowledgeEventOf<"assertion.proposed">;
}

interface EvidenceReviewServiceDependencies {
  readonly ledger: EventLedger;
  readonly now?: () => string;
}

export class EvidenceService {
  constructor(private readonly dependencies: EvidenceServiceDependencies) {}

  async ingest(input: EvidenceIngestionInput): Promise<KnowledgeEventOf<"evidence.ingested">> {
    const stored = await this.dependencies.blobStore.put(input.content);
    const event: AppendableKnowledgeEvent<"evidence.ingested"> = {
      type: "evidence.ingested",
      version: 1,
      streamId: `evidence_${input.evidenceId}`,
      context: {
        actor: input.actor,
        occurredAt: new Date().toISOString(),
        correlationId: `corr_${input.evidenceId}`,
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        evidenceId: input.evidenceId,
        source: input.source,
        contentHash: stored.contentHash,
        mediaType: input.mediaType,
        sizeBytes: stored.sizeBytes
      }
    };

    const appended = await this.dependencies.ledger.append(event);

    if (appended.type !== "evidence.ingested") {
      throw new Error(`Unexpected event type appended for evidence ingestion: ${appended.type}`);
    }

    return appended;
  }
}

export class EvidenceReviewService {
  constructor(private readonly dependencies: EvidenceReviewServiceDependencies) {}

  async prepareAssertionCandidate(
    input: EvidenceAssertionCandidateInput,
    options: { readonly expectedGlobalEventCount?: number } = {}
  ): Promise<PreparedEvidenceAssertionCandidate> {
    if ([
      input.assertionId,
      input.evidenceId,
      input.subjectRef,
      input.predicate,
      input.grounding?.sourceActor ?? undefined,
      typeof input.object === "string" ? input.object : undefined,
      input.actor.id,
      input.actor.label
    ]
      .some((value) => value !== undefined && containsCredentialShapedEvidenceText(value)) ||
      (input.grounding !== undefined && containsCredentialShapedQuote(input.grounding.quote))) {
      throw new Error("Assertion candidate contains credential-shaped material.");
    }
    const actor = actorRefSchema.parse(input.actor);
    const events = await this.dependencies.ledger.readAll();
    if (options.expectedGlobalEventCount !== undefined && events.length !== options.expectedGlobalEventCount) {
      throw new Error("Evidence changed before assertion preparation.");
    }
    const eligibility = evaluateEvidenceProposalEligibility(events, input.evidenceId);
    const evidence = eligibility.evidence;

    if (!eligibility.selectable || evidence === undefined) {
      throw new Error(eligibility.blockingReasons[0] ?? "Evidence is not eligible for assertion preparation.");
    }

    const modelProvenance = input.modelInvocation === undefined
      ? undefined
      : readModelProvenance(events, actor, input.modelInvocation);
    const existing = events.find(
      (event): event is KnowledgeEventOf<"assertion.proposed"> =>
        event.type === "assertion.proposed" && event.payload.assertionId === input.assertionId
    );
    if (existing !== undefined) {
      if (!sameAssertionProposal(existing, input) ||
        (modelProvenance !== undefined && (
          existing.context.actor.id !== actor.id ||
          existing.payload.modelProvenance?.completedInvocationEventId !== modelProvenance.completedInvocationEventId
        ))) {
        throw new Error("Assertion candidate ID already exists with different proposal content.");
      }
      return preparedCandidate(existing, evidence, eligibility.provenanceEventIds);
    }

    const event: AppendableKnowledgeEvent<"assertion.proposed"> = {
      type: "assertion.proposed",
      version: 1,
      streamId: `assertion_${input.assertionId}`,
      context: {
        actor,
        occurredAt: this.dependencies.now?.() ?? new Date().toISOString(),
        causationId: evidence.id,
        correlationId: `corr_${input.assertionId}`,
        coreVersion: "0.1.0",
        packVersions: { ...evidence.context.packVersions, core: "0.1.0" }
      },
      payload: {
        assertionId: input.assertionId,
        evidenceId: input.evidenceId,
        ...(input.subjectRef === undefined ? {} : { subjectRef: input.subjectRef }),
        predicate: input.predicate,
        object: input.object,
        confidence: input.confidence,
        reviewState: "proposed",
        ...(input.grounding === undefined ? {} : { grounding: input.grounding }),
        ...(modelProvenance === undefined ? {} : { modelProvenance })
      }
    };
    const appended = await this.dependencies.ledger.append(event, {
      expectedGlobalEventCount: events.length
    });

    if (appended.type !== "assertion.proposed") {
      throw new Error("Unexpected event type appended for evidence assertion preparation.");
    }

    return preparedCandidate(appended, evidence, eligibility.provenanceEventIds);
  }
}

function readModelProvenance(
  events: readonly KnowledgeEvent[],
  actor: ActorRef,
  identity: NonNullable<EvidenceAssertionCandidateInput["modelInvocation"]>
): NonNullable<KnowledgeEventOf<"assertion.proposed">["payload"]["modelProvenance"]> {
  const stream = events.filter((event) => event.streamId === `agent_model_invocation_${identity.invocationId}`);
  const [requested, completed] = stream;
  if (
    actor.kind !== "agent" || stream.length !== 2 ||
    requested?.type !== "agent.model-invocation.requested" ||
    completed?.type !== "agent.model-invocation.completed" ||
    requested.context.actor.kind !== "agent" || completed.context.actor.kind !== "agent" ||
    requested.context.actor.id !== actor.id || completed.context.actor.id !== actor.id ||
    requested.payload.runId !== identity.runId || completed.payload.runId !== identity.runId ||
    requested.payload.invocationId !== identity.invocationId ||
    completed.payload.invocationId !== identity.invocationId ||
    completed.id !== identity.completedEventId || completed.context.causationId !== requested.id ||
    requested.payload.providerId !== completed.payload.providerId ||
    requested.payload.modelFamily !== completed.payload.modelFamily ||
    [requested.payload.providerId, requested.payload.modelFamily].some(containsCredentialShapedEvidenceText)
  ) {
    throw new Error("Model assertion proposal requires an exact completed model invocation.");
  }
  return {
    runId: identity.runId,
    invocationId: identity.invocationId,
    completedInvocationEventId: completed.id,
    providerId: completed.payload.providerId,
    modelFamily: completed.payload.modelFamily
  };
}

export function evaluateEvidenceProposalEligibility(
  events: readonly KnowledgeEvent[],
  evidenceId: string
): EvidenceProposalEligibility {
  const evidence = events.find(
    (event): event is KnowledgeEventOf<"evidence.ingested"> =>
      event.type === "evidence.ingested" && event.payload.evidenceId === evidenceId
  );
  const links = events.filter(
    (event): event is KnowledgeEventOf<"ingestion.evidence.linked"> =>
      event.type === "ingestion.evidence.linked" && event.payload.evidenceId === evidenceId
  );
  const reasons = new Set<string>();
  const provenanceEventIds = new Set<string>();
  const reconciledOccurrenceIds = new Set<string>();

  if (evidence === undefined) {
    reasons.add("Evidence ingestion provenance is missing.");
  } else {
    provenanceEventIds.add(evidence.id);
  }
  const derivation = evidence?.payload.derivation;
  if (derivation !== undefined) {
    const parent = events.find(event => event.type === "evidence.ingested" && event.payload.evidenceId === derivation.evidenceId);
    const extraction = events.find(event => event.type === "ingestion.parse.completed" &&
      event.payload.evidenceId === derivation.evidenceId && event.payload.parseJobId === derivation.extractionId &&
      event.payload.outputHash === derivation.extractionHash);
    if (evidence?.context.actor.kind !== "human" || parent?.type !== "evidence.ingested" ||
      parent.payload.derivation !== undefined || extraction === undefined || links.length !== 0) {
      reasons.add("Derived evidence provenance is missing or invalid.");
    } else {
      const original = evaluateEvidenceProposalEligibility(events, derivation.evidenceId);
      const tags = buildGovernanceProjection(events).evidenceGovernance.get(derivation.evidenceId)?.currentTags;
      if (!original.selectable || restrictedExportTags.some(tag => tags?.get(tag)?.status === "active") ||
        events.some(event => event.type === "evidence.redaction.applied" && event.payload.evidenceId === derivation.evidenceId)) {
        reasons.add("The source of derived evidence is unavailable under current governance.");
      }
      for (const id of original.provenanceEventIds) provenanceEventIds.add(id);
      provenanceEventIds.add(extraction.id);
    }
  } else if (links.length === 0) {
    reasons.add("Evidence occurrence lineage is missing.");
  }

  for (const link of links) {
    provenanceEventIds.add(link.id);
    if (evidence !== undefined && link.payload.contentHash !== evidence.payload.contentHash) {
      reasons.add("Evidence content hash does not match ingestion lineage.");
    }

    const source = events.find(
      (event): event is KnowledgeEventOf<"ingestion.source.registered"> =>
        event.type === "ingestion.source.registered" &&
        event.payload.sourceCollectionId === link.payload.sourceCollectionId
    );
    if (source === undefined) {
      reasons.add("Evidence source collection provenance is missing.");
    } else {
      provenanceEventIds.add(source.id);
    }

    const completion = events.find(
      (event): event is KnowledgeEventOf<"ingestion.import.completed"> =>
        event.type === "ingestion.import.completed" &&
        event.payload.importBatchId === link.payload.importBatchId &&
        event.payload.sourceCollectionId === link.payload.sourceCollectionId
    );
    if (completion === undefined) {
      reasons.add("Evidence import completion provenance is missing.");
    } else {
      provenanceEventIds.add(completion.id);
    }

    const approval = events.find(
      (event): event is KnowledgeEventOf<"ingestion.import.approved"> =>
        event.type === "ingestion.import.approved" &&
        event.payload.importBatchId === link.payload.importBatchId &&
        event.payload.sourceCollectionId === link.payload.sourceCollectionId &&
        completion !== undefined &&
        event.payload.scanBatchId === completion.payload.scanBatchId &&
        event.context.actor.kind === "human" &&
        event.payload.approvedBy === event.context.actor.id
    );
    if (approval === undefined) {
      reasons.add("Human import approval provenance is missing.");
    } else {
      provenanceEventIds.add(approval.id);
    }

    const batchContentHashes = new Set(events
      .filter((event): event is KnowledgeEventOf<"ingestion.evidence.linked"> =>
        event.type === "ingestion.evidence.linked" &&
        event.payload.importBatchId === link.payload.importBatchId &&
        event.payload.sourceCollectionId === link.payload.sourceCollectionId
      )
      .map((event) => event.payload.contentHash));
    const observedBatchOccurrences = completion === undefined
      ? []
      : events.filter((event): event is KnowledgeEventOf<"ingestion.occurrence.observed"> =>
        event.type === "ingestion.occurrence.observed" &&
        event.payload.sourceCollectionId === link.payload.sourceCollectionId &&
        event.payload.scanBatchId === completion.payload.scanBatchId &&
        batchContentHashes.has(event.payload.contentHash)
      );
    if (
      completion !== undefined &&
      new Set(observedBatchOccurrences.map((event) => event.payload.occurrenceId)).size !==
        completion.payload.totals.occurrencesLinked
    ) {
      reasons.add("Import completion totals do not match observed occurrence lineage.");
    }

    const matchingOccurrences = observedBatchOccurrences.filter(
      (event) => event.payload.contentHash === link.payload.contentHash
    );
    const matchingOccurrenceIds = new Set(matchingOccurrences.map((event) => event.payload.occurrenceId));
    for (const occurrence of matchingOccurrences) {
      reconciledOccurrenceIds.add(occurrence.payload.occurrenceId);
      provenanceEventIds.add(occurrence.id);
    }

    for (const occurrenceId of link.payload.occurrenceIds) {
      const occurrence = events.find(
        (event): event is KnowledgeEventOf<"ingestion.occurrence.observed"> =>
          event.type === "ingestion.occurrence.observed" && event.payload.occurrenceId === occurrenceId
      );
      if (occurrence === undefined) {
        reasons.add("A linked source occurrence is missing.");
        continue;
      }
      provenanceEventIds.add(occurrence.id);
      if (
        !matchingOccurrenceIds.has(occurrenceId) ||
        occurrence.payload.sourceCollectionId !== link.payload.sourceCollectionId ||
        occurrence.payload.contentHash !== link.payload.contentHash ||
        (completion !== undefined && occurrence.payload.scanBatchId !== completion.payload.scanBatchId)
      ) {
        reasons.add("A linked source occurrence does not match its import provenance.");
      }
    }
  }

  const governance = buildGovernanceProjection(events).evidenceGovernance.get(evidenceId);
  const provenanceComplete = reasons.size === 0;
  if (governance?.quarantined === true) {
    reasons.add("Quarantined evidence is excluded from ordinary assertion preparation.");
  }
  if (governance?.tombstoned === true) {
    reasons.add("Tombstoned evidence is excluded from ordinary assertion preparation.");
  }

  return Object.freeze({
    ...(evidence === undefined ? {} : { evidence }),
    provenanceEventIds: Object.freeze([...provenanceEventIds].sort(compareCodeUnits)),
    reconciledOccurrenceIds: Object.freeze([...reconciledOccurrenceIds].sort(compareCodeUnits)),
    provenanceComplete,
    selectable: reasons.size === 0,
    blockingReasons: Object.freeze([...reasons])
  });
}

const canonicalCredentialShapedPattern = /api[\s._-]*key|authorization|bearer|token|secret|password|oauth|credential|(?:^|[\s;])(?:(?:(?:x|set)-)?cookie\s*:|session\s*=\s*\S+)/i;
const commonSecretValuePattern = /(?:^|[^a-z0-9])(?:sk[_-](?:live|test|proj)[_-]?|gh[pousr]_|github[_-]?pat[_-]|glpat[_-]|xox[baprs]?[_-]|AKIA|ASIA|AIza|ya29|eyJ|hf[_-]|rk[_-]live|pk[_-]live|sg[._-])[a-z0-9._-]{3,}/i;
const standaloneProseSecretPattern = /(?<![\w.-])secret(?![\w.-]|["']?\s*[:=])/gi;

function containsCredentialShapedQuote(quote: string): boolean {
  return commonSecretValuePattern.test(quote) ||
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(quote) ||
    canonicalCredentialShapedPattern.test(quote.replace(standaloneProseSecretPattern, " "));
}

const credentialKeyword = /(?:api[\s._-]*key|access[\s._-]*token|refresh[\s._-]*token|client[\s._-]*secret|authorization|password|(?<![\w.-])bearer|(?<![\w.-])token|(?<![\w.-])secret|(?<![\w.-])oauth|(?<![\w.-])credential)(?![\w.-])/gi;
const valuedKeyword = /^(?:api[\s._-]*key|access[\s._-]*token|refresh[\s._-]*token|client[\s._-]*secret|password)$/i;

function credentialAssignments(value: string): { start: number; end: number }[] {
  const regions: { start: number; end: number }[] = [];
  for (const match of value.matchAll(credentialKeyword)) {
    const after = value.slice(match.index + match[0].length);
    const assigned = /^["']?\s*[:=]/.test(after);
    const token = /^\s+(\S+)/.exec(after)?.[1] ?? "";
    const valued = valuedKeyword.test(match[0]) && token.length >= 8 && /[\d_./+=-]/.test(token);
    if (!assigned && !valued) continue;
    let end = match.index + match[0].length;
    while (end < value.length && !/[\r\n\u0085\u2028\u2029]/u.test(value[end]!)) end += 1;
    regions.push({ start: match.index, end });
  }
  return regions;
}

export function containsCredentialShapedEvidenceText(value: string): boolean {
  return commonSecretValuePattern.test(value) ||
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(value) ||
    credentialAssignments(value).length > 0;
}

export function credentialShapedEvidenceRegions(value: string): { start: number; end: number }[] {
  const regions = credentialAssignments(value);
  for (const match of value.matchAll(new RegExp(commonSecretValuePattern.source, "gi"))) {
    regions.push({ start: match.index, end: match.index + match[0].length });
  }
  for (const match of value.matchAll(/-----BEGIN [A-Z ]*PRIVATE KEY-----/gi)) {
    let end = match.index + match[0].length;
    while (end < value.length && !/[\r\n\u0085\u2028\u2029]/u.test(value[end]!)) end += 1;
    regions.push({ start: match.index, end });
  }
  return regions;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sameAssertionProposal(
  event: KnowledgeEventOf<"assertion.proposed">,
  input: EvidenceAssertionCandidateInput
): boolean {
  return event.payload.evidenceId === input.evidenceId &&
    event.payload.subjectRef === input.subjectRef &&
    event.payload.predicate === input.predicate &&
    Object.is(event.payload.object, input.object) &&
    event.payload.confidence === input.confidence &&
    isDeepStrictEqual(event.payload.grounding, input.grounding);
}

function preparedCandidate(
  event: KnowledgeEventOf<"assertion.proposed">,
  evidence: KnowledgeEventOf<"evidence.ingested">,
  provenanceEventIds: readonly string[]
): PreparedEvidenceAssertionCandidate {
  return Object.freeze({
    assertionId: event.payload.assertionId,
    evidenceReferences: Object.freeze([Object.freeze({
      evidenceId: event.payload.evidenceId,
      contentHash: evidence.payload.contentHash,
      eventIds: Object.freeze([...provenanceEventIds])
    })]),
    reviewState: "proposed",
    reviewRequired: true,
    event
  });
}
