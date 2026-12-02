import { z } from "zod";
import { assertionGroundingSchema } from "../../ontology/src/contracts.js";
import {
  agentApprovalQueueClassValues,
  buildAgentApprovalQueue,
  type AgentAffectedRefDto,
  type AgentApprovalQueueApprovalClass,
  type AgentApprovalQueueInputApprovalClass,
  type AgentApprovalQueueItemDto,
  type AgentApprovalQueueOutput,
  type AgentApprovalQueueRequestDto,
  type AgentResidentSourceBoundaryReviewDto
} from "./approval-queue.js";
import { browserSafeContextPackRefSchema } from "./browser-safe-context-refs.js";
import { assertAgentSecretSafeText } from "./secret-safety.js";
import {
  hasProjectedResidentSourceBoundaryReview
} from "./projection.js";
import type { AgentStatusDto } from "./runtime-types.js";

const schemaVersion = "agent-approval-cockpit.v1" as const;
const decisionResultSchemaVersion = "agent-approval-decision-result.v1" as const;
const providerByteTransferClass = "provider-byte-transfer" as const;
const forbiddenDirectEffects = [
  "provider-byte-transfer",
  "prr-send-followup",
  "legal-escalation",
  "export-publication",
  "destructive-repair",
  "accepted-graph-review"
] as const;
const afterApproval =
  "Approval records a human decision only. A separate scheduler or executor may later revalidate the exact preview hash before doing any work.";

function secretSafeIdentifierSchema(label: string) {
  return z.string().min(1).superRefine((value, ctx) => {
    try {
      assertAgentSecretSafeText(value, label);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : `${label} must be secret-safe.`
      });
    }
  });
}

function approvalClassIdentifierSchema(label: string) {
  return secretSafeIdentifierSchema(label).refine(
    (value) => value !== "none" && value !== "human-review",
    { message: `${label} must be a canonical approval-class identifier.` }
  );
}

function queueItemApprovalClassSchema(label: string) {
  return secretSafeIdentifierSchema(label).refine(
    (value) => value !== "none",
    { message: `${label} must be a canonical approval-class identifier.` }
  );
}

const affectedRefSchema = z.object({
  kind: secretSafeIdentifierSchema("affected ref kind"),
  id: secretSafeIdentifierSchema("affected ref id"),
  hash: secretSafeIdentifierSchema("affected ref hash").optional(),
  label: secretSafeIdentifierSchema("affected ref label").optional()
}).strict();

const approvalQueueLockSchema = z.object({
  lockId: secretSafeIdentifierSchema("approval cockpit lock id"),
  category: secretSafeIdentifierSchema("approval cockpit lock category"),
  message: secretSafeIdentifierSchema("approval cockpit lock message"),
  relatedRefs: z.array(affectedRefSchema).optional(),
  appliesToToolRequestIds: z.array(secretSafeIdentifierSchema("approval cockpit lock tool request id")).optional(),
  appliesToApprovalClasses: z.array(approvalClassIdentifierSchema("approval cockpit lock approval class")).optional()
}).strict();

const approvalQueueApprovalSchema = z.object({
  toolRequestId: secretSafeIdentifierSchema("approval cockpit approval tool request id"),
  approvedBy: secretSafeIdentifierSchema("approval cockpit approved by"),
  approvedPreviewHash: secretSafeIdentifierSchema("approval cockpit approved preview hash"),
  approvedAt: z.string().datetime(),
  rationale: secretSafeIdentifierSchema("approval cockpit approval rationale"),
  approvalClass: queueItemApprovalClassSchema("approval cockpit approval class").optional()
}).strict();

const approvalQueueDenialSchema = z.object({
  toolRequestId: secretSafeIdentifierSchema("approval cockpit denial tool request id"),
  deniedBy: secretSafeIdentifierSchema("approval cockpit denied by"),
  deniedAt: z.string().datetime(),
  rationale: secretSafeIdentifierSchema("approval cockpit denial rationale"),
  approvalClass: queueItemApprovalClassSchema("approval cockpit denial approval class").optional()
}).strict();

const approvalQueueCompletionSchema = z.object({
  toolRequestId: z.string().min(1),
  completedAt: z.string().datetime(),
  resultSummary: z.string().min(1).optional(),
  eventIds: z.array(z.string().min(1)),
  artifactHashes: z.array(z.string().min(1)),
  readModelChanges: z.array(z.string().min(1))
}).strict();

const approvalQueueFailureSchema = z.object({
  toolRequestId: z.string().min(1),
  failedAt: z.string().datetime(),
  category: z.string().min(1),
  message: z.string().min(1),
  retryable: z.boolean(),
  allowedActions: z.array(z.string().min(1))
}).strict();

const approvalQueueRiskSchema = z.object({
  sideEffectClass: secretSafeIdentifierSchema("approval cockpit risk side-effect class"),
  approvalClass: queueItemApprovalClassSchema("approval cockpit risk approval class"),
  previewSummary: secretSafeIdentifierSchema("approval cockpit risk preview summary"),
  affectedRefs: z.array(affectedRefSchema),
  contextPackRefs: z.array(browserSafeContextPackRefSchema),
  activeLocks: z.array(approvalQueueLockSchema),
  blockingReasons: z.array(secretSafeIdentifierSchema("approval cockpit blocking reason"))
}).strict();

const approvalContractSchema = z.object({
  requiredApprovalClass: queueItemApprovalClassSchema("approval cockpit contract approval class"),
  approvalRouteAppendsOnly: z.literal(true),
  denialRouteAppendsOnly: z.literal(true),
  rationaleRequired: z.literal(true),
  rationaleSecretSafe: z.literal(true),
  afterApproval: secretSafeIdentifierSchema("approval cockpit after approval")
}).strict();

const reviewSchema = z.object({
  what: secretSafeIdentifierSchema("approval cockpit review what"),
  why: secretSafeIdentifierSchema("approval cockpit review why"),
  dataLeavesOrChanges: secretSafeIdentifierSchema("approval cockpit review effect"),
  evidenceRefs: z.array(affectedRefSchema),
  artifactRefs: z.array(affectedRefSchema),
  riskAndLockStatus: secretSafeIdentifierSchema("approval cockpit risk and lock status"),
  whatHappensAfterApproval: secretSafeIdentifierSchema("approval cockpit after approval explanation"),
  staleOrUnsafePrevention: z.array(secretSafeIdentifierSchema("approval cockpit stale or unsafe prevention"))
}).strict();

const stalenessSchema = z.object({
  state: z.enum(["current", "stale"]),
  approvable: z.boolean(),
  currentPreviewHash: z.string().min(1).optional(),
  guidance: z.string().min(1).optional()
}).strict();

const residentSourceBoundaryReviewSchema = z.object({
  schemaVersion: z.literal("resident-source-boundary-review.v1"),
  requestEventId: secretSafeIdentifierSchema("approval cockpit resident source boundary request event id")
    .regex(/^evt_[a-zA-Z0-9_-]+$/)
}).strict();

export const sourcedTurnPacketPreviewSchema = z.object({
  text: z.string().min(1).max(32_768),
  previewHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  packetHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  sizeBytes: z.number().int().positive()
}).strict();

export const sourcedGraphGroundingPreviewSchema = z.object({
  assertionId: z.string().regex(/^as_[a-zA-Z0-9_-]+$/),
  evidenceId: z.string().regex(/^ev_[a-zA-Z0-9_-]+$/),
  subjectRef: z.string().optional(),
  predicate: z.string().min(1),
  object: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  grounding: assertionGroundingSchema
}).strict();

const cockpitItemSchema = z.object({
  sourcedTurnPacket: sourcedTurnPacketPreviewSchema.optional(),
  sourcedGraphGrounding: sourcedGraphGroundingPreviewSchema.optional(),
  toolRequestId: secretSafeIdentifierSchema("approval cockpit tool request id"),
  runId: secretSafeIdentifierSchema("approval cockpit run id"),
  taskId: secretSafeIdentifierSchema("approval cockpit task id"),
  toolId: secretSafeIdentifierSchema("approval cockpit tool id"),
  toolVersion: z.union([z.number(), secretSafeIdentifierSchema("approval cockpit tool version")]),
  sideEffectClass: secretSafeIdentifierSchema("approval cockpit side-effect class"),
  approvalClass: queueItemApprovalClassSchema("approval cockpit item approval class"),
  requiredApprovalClass: queueItemApprovalClassSchema("approval cockpit item required approval class"),
  previewHash: secretSafeIdentifierSchema("approval cockpit preview hash"),
  currentPreviewHash: secretSafeIdentifierSchema("approval cockpit current preview hash").optional(),
  previewSummary: secretSafeIdentifierSchema("approval cockpit preview summary"),
  requestedAt: z.string().datetime(),
  stale: z.boolean(),
  executableByApproval: z.literal(false),
  affectedRefs: z.array(affectedRefSchema),
  contextPackRefs: z.array(browserSafeContextPackRefSchema),
  activeLocks: z.array(approvalQueueLockSchema),
  blockingReasons: z.array(secretSafeIdentifierSchema("approval cockpit blocking reason")),
  risk: approvalQueueRiskSchema,
  approval: approvalQueueApprovalSchema.optional(),
  denial: approvalQueueDenialSchema.optional(),
  completion: approvalQueueCompletionSchema.optional(),
  failure: approvalQueueFailureSchema.optional(),
  residentSourceBoundaryReview: residentSourceBoundaryReviewSchema.optional(),
  providerByteTransferNote: secretSafeIdentifierSchema("approval cockpit provider byte transfer note").optional(),
  staleness: stalenessSchema,
  approvalContract: approvalContractSchema,
  review: reviewSchema
}).strict().superRefine((item, ctx) => {
  const usesHumanReview = item.approvalClass === "human-review" ||
    item.requiredApprovalClass === "human-review" ||
    item.risk.approvalClass === "human-review" ||
    item.approval?.approvalClass === "human-review" ||
    item.denial?.approvalClass === "human-review" ||
    item.approvalContract.requiredApprovalClass === "human-review";
  if (!usesHumanReview) return;

  if (
    item.approvalClass !== "human-review" ||
    item.requiredApprovalClass !== "human-review" ||
    item.risk.approvalClass !== "human-review" ||
    item.residentSourceBoundaryReview === undefined ||
    !item.affectedRefs.some((ref) =>
      ref.kind === "event" && ref.id === item.residentSourceBoundaryReview?.requestEventId
    )
  ) {
    ctx.addIssue({
      code: "custom",
      message: "human-review cockpit items require durable resident source boundary provenance."
    });
  }
});

const cockpitQueueSchema = z.object({
  generatedAt: z.string().datetime(),
  pending: z.array(cockpitItemSchema),
  resumable: z.array(cockpitItemSchema),
  blocked: z.array(cockpitItemSchema),
  stale: z.array(cockpitItemSchema),
  denied: z.array(cockpitItemSchema),
  completed: z.array(cockpitItemSchema),
  failed: z.array(cockpitItemSchema)
}).strict();

export const agentApprovalCockpitDtoSchema = z.object({
  schemaVersion: z.literal(schemaVersion),
  generatedAt: z.string().datetime(),
  summary: z.object({
    pendingCount: z.number().int().nonnegative(),
    resumableCount: z.number().int().nonnegative(),
    blockedCount: z.number().int().nonnegative(),
    staleCount: z.number().int().nonnegative(),
    terminalCount: z.number().int().nonnegative()
  }).strict(),
  decisionContract: z.object({
    approvalAppendsDecisionOnly: z.literal(true),
    denialAppendsDecisionOnly: z.literal(true),
    requiresHumanActor: z.literal(true),
    afterApproval: secretSafeIdentifierSchema("approval cockpit decision after approval"),
    forbiddenDirectEffects: z.array(approvalClassIdentifierSchema("approval cockpit forbidden direct effect"))
  }).strict(),
  approvalClasses: z.array(z.object({
    approvalClass: approvalClassIdentifierSchema("approval cockpit metadata approval class"),
    label: secretSafeIdentifierSchema("approval cockpit metadata label"),
    requiredFor: secretSafeIdentifierSchema("approval cockpit metadata required for"),
    providerByteTransferNote: secretSafeIdentifierSchema("approval cockpit metadata provider byte transfer note").optional(),
    rationale: z.object({
      required: z.literal(true),
      secretSafe: z.literal(true)
    }).strict()
  }).strict()),
  queue: cockpitQueueSchema,
  forbiddenDirectEffects: z.array(approvalClassIdentifierSchema("approval cockpit forbidden direct effect"))
}).strict();

export interface AgentApprovalCockpitDto {
  readonly schemaVersion: typeof schemaVersion;
  readonly generatedAt: string;
  readonly summary: {
    readonly pendingCount: number;
    readonly resumableCount: number;
    readonly blockedCount: number;
    readonly staleCount: number;
    readonly terminalCount: number;
  };
  readonly decisionContract: {
    readonly approvalAppendsDecisionOnly: true;
    readonly denialAppendsDecisionOnly: true;
    readonly requiresHumanActor: true;
    readonly afterApproval: string;
    readonly forbiddenDirectEffects: readonly string[];
  };
  readonly approvalClasses: readonly {
    readonly approvalClass: AgentApprovalQueueApprovalClass;
    readonly label: string;
    readonly requiredFor: string;
    readonly providerByteTransferNote?: string | undefined;
    readonly rationale: {
      readonly required: true;
      readonly secretSafe: true;
    };
  }[];
  readonly queue: AgentApprovalCockpitQueueDto;
  readonly forbiddenDirectEffects: readonly string[];
}

export interface AgentApprovalCockpitQueueDto {
  readonly generatedAt: string;
  readonly pending: readonly AgentApprovalCockpitItemDto[];
  readonly resumable: readonly AgentApprovalCockpitItemDto[];
  readonly blocked: readonly AgentApprovalCockpitItemDto[];
  readonly stale: readonly AgentApprovalCockpitItemDto[];
  readonly denied: readonly AgentApprovalCockpitItemDto[];
  readonly completed: readonly AgentApprovalCockpitItemDto[];
  readonly failed: readonly AgentApprovalCockpitItemDto[];
}

export interface AgentApprovalCockpitItemDto extends AgentApprovalQueueItemDto {
  readonly sourcedTurnPacket?: z.infer<typeof sourcedTurnPacketPreviewSchema> | undefined;
  readonly sourcedGraphGrounding?: z.infer<typeof sourcedGraphGroundingPreviewSchema> | undefined;
  readonly requiredApprovalClass: AgentApprovalQueueApprovalClass;
  readonly providerByteTransferNote?: string | undefined;
  readonly staleness: {
    readonly state: "current" | "stale";
    readonly approvable: boolean;
    readonly currentPreviewHash?: string | undefined;
    readonly guidance?: string | undefined;
  };
  readonly approvalContract: {
    readonly requiredApprovalClass: AgentApprovalQueueApprovalClass;
    readonly approvalRouteAppendsOnly: true;
    readonly denialRouteAppendsOnly: true;
    readonly rationaleRequired: true;
    readonly rationaleSecretSafe: true;
    readonly afterApproval: string;
  };
  readonly review: {
    readonly what: string;
    readonly why: string;
    readonly dataLeavesOrChanges: string;
    readonly evidenceRefs: readonly AgentAffectedRefDto[];
    readonly artifactRefs: readonly AgentAffectedRefDto[];
    readonly riskAndLockStatus: string;
    readonly whatHappensAfterApproval: string;
    readonly staleOrUnsafePrevention: readonly string[];
  };
}

export interface BuildAgentApprovalCockpitInput {
  readonly status: AgentStatusDto;
  readonly generatedAt?: string;
  readonly currentPreviewHashes?: Readonly<Record<string, string>>;
  readonly additionalTaskIdsByRunId?: ReadonlyMap<string, string>;
}

export interface AgentApprovalDecisionResultDto {
  readonly ok: true;
  readonly schemaVersion: typeof decisionResultSchemaVersion;
  readonly eventIds: readonly string[];
  readonly approvalCockpit: AgentApprovalCockpitDto;
}

export const agentApprovalDecisionResultDtoSchema = z.object({
  ok: z.literal(true),
  schemaVersion: z.literal(decisionResultSchemaVersion),
  eventIds: z.array(z.string().min(1)),
  approvalCockpit: agentApprovalCockpitDtoSchema
}).strict();

interface ReviewInput {
  readonly what: string;
  readonly why: string;
  readonly dataLeavesOrChanges: string;
  readonly evidenceRefs: readonly AgentAffectedRefDto[];
  readonly artifactRefs: readonly AgentAffectedRefDto[];
}

export function buildAgentApprovalCockpit(input: BuildAgentApprovalCockpitInput): AgentApprovalCockpitDto {
  const generatedAt = input.generatedAt ?? input.status.generatedAt;
  assertAgentSecretSafeText(generatedAt, "approval cockpit generatedAt");

  const approvalToolRequests = input.status.toolRequests.filter(requestBelongsInApprovalCockpit);
  const taskIdsByRunId = new Map<string, string | undefined>(input.additionalTaskIdsByRunId);
  for (const run of input.status.runs) taskIdsByRunId.set(run.runId, run.taskId);
  const requests = approvalToolRequests.map((request) => projectRequestForQueue(request, taskIdsByRunId.get(request.runId)));
  const reviewInputsById = new Map(approvalToolRequests.map((request) => [
    request.toolRequestId,
    {
      what: request.scope,
      why: `Agent requested ${request.toolId} during run ${request.runId}.`,
      dataLeavesOrChanges: request.estimatedEffect,
      evidenceRefs: freezeAffectedRefs(request.sourceEventIds.map((id) => ({ kind: "event", id }))),
      artifactRefs: freezeAffectedRefs(request.inputArtifactHashes.map((hash) => ({ kind: "artifact", id: hash, hash })))
    } satisfies ReviewInput
  ]));

  const queue = enrichQueue(buildAgentApprovalQueue({
    now: generatedAt,
    requests,
    approvals: approvalToolRequests.flatMap(projectApprovalForQueue),
    denials: approvalToolRequests.flatMap(projectDenialForQueue),
    completed: approvalToolRequests.flatMap(projectCompletionForQueue),
    failures: approvalToolRequests.flatMap(projectFailureForQueue),
    currentPreviewHashes: input.currentPreviewHashes ?? currentPreviewHashesFor(requests),
    activeLocks: input.status.locks
      .filter((lock) => lock.state === "active")
      .map((lock) => ({
        lockId: lock.lockId,
        category: lock.kind,
        message: lock.reason,
        relatedRefs: lock.relatedEventIds.map((id) => ({ kind: "event", id })),
        ...(lock.kind === providerByteTransferClass ? { appliesToApprovalClasses: [providerByteTransferClass] } : {})
      }))
  }), reviewInputsById);

  const dto = {
    schemaVersion,
    generatedAt,
    summary: {
      pendingCount: queue.pending.length,
      resumableCount: queue.resumable.length,
      blockedCount: queue.blocked.length,
      staleCount: queue.stale.length,
      terminalCount: queue.denied.length + queue.completed.length + queue.failed.length
    },
    decisionContract: {
      approvalAppendsDecisionOnly: true,
      denialAppendsDecisionOnly: true,
      requiresHumanActor: true,
      afterApproval,
      forbiddenDirectEffects: [...forbiddenDirectEffects]
    },
    approvalClasses: approvalClassMetadata(),
    queue,
    forbiddenDirectEffects: [...forbiddenDirectEffects]
  };

  return deepFreeze(agentApprovalCockpitDtoSchema.parse(dto)) as AgentApprovalCockpitDto;
}

function requestBelongsInApprovalCockpit(request: AgentStatusDto["toolRequests"][number]): boolean {
  if (request.requiredApprovalClass === "human-review") {
    if (!isResidentSourceBoundaryRequest(request)) {
      throw new Error("human-review cockpit requests require durable resident source boundary provenance.");
    }
    return true;
  }
  return request.requiredApprovalClass !== "none";
}

function isResidentSourceBoundaryRequest(
  request: AgentStatusDto["toolRequests"][number]
): request is AgentStatusDto["toolRequests"][number] & {
  readonly residentSourceBoundaryReview: AgentResidentSourceBoundaryReviewDto;
} {
  const review = request.residentSourceBoundaryReview;
  return (
    hasProjectedResidentSourceBoundaryReview(request) &&
    request.toolId === "ingestion.source-boundary.approve" &&
    request.sideEffectClass === "ledger-proposal" &&
    request.requiredApprovalClass === "human-review" &&
    review?.schemaVersion === "resident-source-boundary-review.v1" &&
    /^evt_[a-zA-Z0-9_-]+$/.test(review.requestEventId) &&
    request.eventIds.includes(review.requestEventId)
  );
}

function projectRequestForQueue(
  request: AgentStatusDto["toolRequests"][number],
  taskId: string | undefined
): AgentApprovalQueueRequestDto {
  assertAgentSecretSafeText(request.scope, "approval cockpit request scope");
  assertAgentSecretSafeText(request.estimatedEffect, "approval cockpit request estimatedEffect");
  const residentSourceBoundaryRequest = isResidentSourceBoundaryRequest(request);

  const queueRequest = Object.freeze({
    toolRequestId: request.toolRequestId,
    runId: request.runId,
    taskId: taskId ?? request.runId,
    toolId: request.toolId,
    toolVersion: request.toolVersion,
    sideEffectClass: request.sideEffectClass,
    requiredApprovalClass: normalizeApprovalClass(request.requiredApprovalClass, residentSourceBoundaryRequest),
    previewHash: request.previewHash,
    previewSummary: request.estimatedEffect,
    affectedRefs: freezeAffectedRefs([
      ...(residentSourceBoundaryRequest ? request.eventIds.map((id) => ({ kind: "event", id })) : []),
      ...request.sourceEventIds.map((id) => ({ kind: "event", id })),
      ...request.inputArtifactHashes.map((hash) => ({ kind: "artifact", id: hash, hash }))
    ]),
    contextPackRefs: Object.freeze([]),
    requestedAt: request.requestedAt,
    state: request.state,
    ...(residentSourceBoundaryRequest ? { residentSourceBoundaryReview: request.residentSourceBoundaryReview } : {})
  });
  return Object.freeze({
    ...queueRequest,
    ...(residentSourceBoundaryRequest ? { residentSourceBoundaryProjection: request } : {})
  });
}

function projectApprovalForQueue(request: AgentStatusDto["toolRequests"][number]) {
  if (request.state !== "approved" || request.approvedBy === undefined || request.approvedPreviewHash === undefined || request.approvedAt === undefined || request.approvalRationale === undefined) {
    return [];
  }

  return [Object.freeze({
    toolRequestId: request.toolRequestId,
    approvedBy: request.approvedBy,
    approvedPreviewHash: request.approvedPreviewHash,
    approvedAt: request.approvedAt,
    rationale: request.approvalRationale,
    ...(request.approvalClass === undefined ? {} : {
      approvalClass: normalizeApprovalClass(request.approvalClass, isResidentSourceBoundaryRequest(request))
    })
  })];
}

function projectDenialForQueue(request: AgentStatusDto["toolRequests"][number]) {
  if (request.state !== "denied" || request.deniedBy === undefined || request.denialRationale === undefined || request.deniedAt === undefined) {
    return [];
  }

  return [Object.freeze({
    toolRequestId: request.toolRequestId,
    deniedBy: request.deniedBy,
    deniedAt: request.deniedAt,
    rationale: request.denialRationale,
    ...(request.approvalClass === undefined ? {} : {
      approvalClass: normalizeApprovalClass(request.approvalClass, isResidentSourceBoundaryRequest(request))
    })
  })];
}

function projectCompletionForQueue(request: AgentStatusDto["toolRequests"][number]) {
  if (request.state !== "completed" || request.completedAt === undefined) {
    return [];
  }

  return [Object.freeze({
    toolRequestId: request.toolRequestId,
    completedAt: request.completedAt,
    ...(request.resultSummary === undefined ? {} : { resultSummary: request.resultSummary }),
    eventIds: Object.freeze([...request.resultEventIds]),
    artifactHashes: Object.freeze([...request.artifactHashes]),
    readModelChanges: Object.freeze(request.readModelChanges.map((change) => change.change))
  })];
}

function projectFailureForQueue(request: AgentStatusDto["toolRequests"][number]) {
  if (
    request.state !== "failed" ||
    request.failedAt === undefined ||
    request.failureCategory === undefined ||
    request.failureMessage === undefined ||
    request.retryable === undefined
  ) {
    return [];
  }

  return [Object.freeze({
    toolRequestId: request.toolRequestId,
    failedAt: request.failedAt,
    category: request.failureCategory,
    message: request.failureMessage,
    retryable: request.retryable,
    allowedActions: Object.freeze([...request.allowedActions])
  })];
}

function currentPreviewHashesFor(requests: readonly AgentApprovalQueueRequestDto[]): Readonly<Record<string, string>> {
  return Object.freeze(Object.fromEntries(requests.map((request) => [request.toolRequestId, request.previewHash])));
}

function enrichQueue(
  queue: AgentApprovalQueueOutput,
  reviewInputsById: ReadonlyMap<string, ReviewInput>
): AgentApprovalCockpitQueueDto {
  const pending: AgentApprovalCockpitItemDto[] = [];
  const resumable: AgentApprovalCockpitItemDto[] = [];
  const blocked = queue.blocked.map((item) => enrichQueueItem(item, reviewInputsById.get(item.toolRequestId)));
  const stale = queue.stale.map((item) => enrichQueueItem(item, reviewInputsById.get(item.toolRequestId)));

  for (const item of queue.pending) {
    const enriched = enrichQueueItem(item, reviewInputsById.get(item.toolRequestId));
    if (enriched.blockingReasons.includes("missing-provenance")) {
      blocked.push(enriched);
      continue;
    }
    pending.push(enriched);
  }

  for (const item of queue.resumable) {
    const enriched = enrichQueueItem(item, reviewInputsById.get(item.toolRequestId));
    if (enriched.blockingReasons.includes("missing-provenance")) {
      blocked.push(enriched);
      continue;
    }
    resumable.push(enriched);
  }

  return deepFreeze({
    generatedAt: queue.generatedAt,
    pending,
    resumable,
    blocked,
    stale,
    denied: queue.denied.map((item) => enrichQueueItem(item, reviewInputsById.get(item.toolRequestId))),
    completed: queue.completed.map((item) => enrichQueueItem(item, reviewInputsById.get(item.toolRequestId))),
    failed: queue.failed.map((item) => enrichQueueItem(item, reviewInputsById.get(item.toolRequestId)))
  });
}

function enrichQueueItem(
  item: AgentApprovalQueueItemDto,
  reviewInput: ReviewInput | undefined
): AgentApprovalCockpitItemDto {
  const blockingReasons = missingApprovalProvenance(item)
    ? appendBlockingReason(item.blockingReasons, "missing-provenance")
    : item.blockingReasons;
  const normalizedItem = blockingReasons === item.blockingReasons
    ? item
    : {
        ...item,
        blockingReasons,
        risk: {
          ...item.risk,
          blockingReasons
        }
      };
  const staleness = item.stale
    ? {
        state: "stale" as const,
        approvable: false,
        ...(item.currentPreviewHash === undefined ? {} : { currentPreviewHash: item.currentPreviewHash }),
        guidance: "Preview changed or is missing. Rebuild the preview and revalidate the exact preview hash before any approval."
      }
    : {
        state: "current" as const,
        approvable: blockingReasons.length === 0,
        ...(item.currentPreviewHash === undefined ? {} : { currentPreviewHash: item.currentPreviewHash })
      };

  const safeReviewInput = reviewInput ?? {
    what: item.previewSummary,
    why: `Agent requested ${item.toolId} during run ${item.runId}.`,
    dataLeavesOrChanges: item.previewSummary,
    evidenceRefs: Object.freeze([]),
    artifactRefs: Object.freeze([])
  };

  const review = {
    what: safeReviewInput.what,
    why: safeReviewInput.why,
    dataLeavesOrChanges: safeReviewInput.dataLeavesOrChanges,
    evidenceRefs: safeReviewInput.evidenceRefs,
    artifactRefs: safeReviewInput.artifactRefs,
    riskAndLockStatus: describeRiskAndLockStatus(normalizedItem),
    whatHappensAfterApproval: afterApproval,
    staleOrUnsafePrevention: staleOrUnsafePrevention(normalizedItem)
  };

  return deepFreeze({
    ...normalizedItem,
    requiredApprovalClass: normalizedItem.approvalClass,
    ...(normalizedItem.approvalClass === providerByteTransferClass
      ? { providerByteTransferNote: "Approval itself does not transfer bytes; it records a human decision only." }
      : {}),
    staleness,
    approvalContract: {
      requiredApprovalClass: normalizedItem.approvalClass,
      approvalRouteAppendsOnly: true,
      denialRouteAppendsOnly: true,
      rationaleRequired: true,
      rationaleSecretSafe: true,
      afterApproval
    },
    review
  });
}

function missingApprovalProvenance(item: AgentApprovalQueueItemDto): boolean {
  if (item.approvalClass === providerByteTransferClass) {
    return !hasProviderByteTransferProvenance(item);
  }

  return !hasSafeProvenanceRef(item);
}

function hasProviderByteTransferProvenance(item: AgentApprovalQueueItemDto): boolean {
  let hasSourceOrEventRef = false;
  let hasArtifactRef = false;

  for (const ref of item.affectedRefs) {
    if (ref.kind === "event" || ref.kind === "source") {
      hasSourceOrEventRef = true;
    }
    if (ref.kind === "artifact") {
      hasArtifactRef = true;
    }
  }

  return hasSourceOrEventRef && hasArtifactRef;
}

function hasSafeProvenanceRef(item: AgentApprovalQueueItemDto): boolean {
  return item.affectedRefs.length > 0 || item.contextPackRefs.length > 0;
}

function appendBlockingReason(
  reasons: readonly string[],
  reason: string
): readonly string[] {
  return reasons.includes(reason) ? reasons : Object.freeze([...reasons, reason]);
}

function approvalClassMetadata() {
  return deepFreeze(agentApprovalQueueClassValues.map((approvalClass) => ({
    approvalClass,
    label: approvalClassLabel(approvalClass),
    requiredFor: approvalClassRequiredFor(approvalClass),
    ...(approvalClass === providerByteTransferClass
      ? { providerByteTransferNote: "Provider byte transfer requires exact-preview human approval before any byte transfer work may resume." }
      : {}),
    rationale: {
      required: true as const,
      secretSafe: true as const
    }
  })));
}

function approvalClassLabel(approvalClass: typeof agentApprovalQueueClassValues[number]): string {
  switch (approvalClass) {
    case "provider-byte-transfer":
      return "Provider byte transfer";
    case "prr-send-followup":
      return "PRR send follow-up";
    case "legal-escalation":
      return "Legal escalation";
    case "export-publication":
      return "Export or publication";
    case "destructive-repair":
      return "Destructive repair";
    case "accepted-graph-review":
      return "Accepted graph review";
    case "ledger-review":
      return "Ledger review";
  }
}

function approvalClassRequiredFor(approvalClass: typeof agentApprovalQueueClassValues[number]): string {
  switch (approvalClass) {
    case "provider-byte-transfer":
      return "Transfers selected workspace bytes to a configured provider.";
    case "prr-send-followup":
      return "Sends PRR correspondence outside the workspace.";
    case "legal-escalation":
      return "Escalates a matter into a legal review lane.";
    case "export-publication":
      return "Exports or publishes sensitive workspace material.";
    case "destructive-repair":
      return "Runs a repair that can change or remove local workspace state.";
    case "accepted-graph-review":
      return "Applies accepted graph review decisions to shared ontology state.";
    case "ledger-review":
      return "Commits ledger review actions that require explicit human judgment.";
  }
}

function describeRiskAndLockStatus(item: AgentApprovalQueueItemDto): string {
  if (item.blockingReasons.includes("missing-provenance")) {
    return item.approvalClass === providerByteTransferClass
      ? "Blocked because provider byte-transfer provenance is missing required source-event/source and artifact refs."
      : "Blocked because provenance is missing safe affected refs or context pack refs required for this approval class.";
  }
  if (item.blockingReasons.includes("approval-stale")) {
    return "Blocked because the current preview hash is stale or missing.";
  }
  if (item.blockingReasons.includes("lock-active")) {
    return "Blocked because an active lock currently prevents approval.";
  }
  if (item.blockingReasons.includes("approval-class-mismatch")) {
    return "Blocked because the stored approval class does not match the current request.";
  }
  return "Current preview hash matches and no active lock blocks this review.";
}

function staleOrUnsafePrevention(item: AgentApprovalQueueItemDto): readonly string[] {
  const checks = [
    "Approval binds the exact preview hash.",
    "Approval and denial append decision events only.",
    "A later scheduler must revalidate locks, preview hash, and runtime safety before any work resumes."
  ];

  if (item.blockingReasons.includes("approval-stale")) {
    checks.push("Stale requests stay non-approvable until a fresh preview is built.");
  }
  if (item.blockingReasons.includes("lock-active")) {
    checks.push("Active locks keep requests blocked even when the preview hash is current.");
  }
  if (item.blockingReasons.includes("missing-provenance")) {
    checks.push(
      item.approvalClass === providerByteTransferClass
        ? "Provider byte-transfer requests stay blocked until both source-event or source refs and artifact refs are present."
        : "Requests stay blocked until at least one safe affected ref or context pack ref is present for the current approval class."
    );
  }

  return Object.freeze(checks);
}

function freezeAffectedRefs(refs: readonly AgentAffectedRefDto[]): readonly AgentAffectedRefDto[] {
  return Object.freeze(refs.map((ref) => Object.freeze({ ...ref })));
}

function normalizeApprovalClass(
  value: string,
  allowResidentSourceBoundaryHumanReview = false
): AgentApprovalQueueInputApprovalClass {
  switch (value) {
    case "external-message-send":
    case "export-or-publication":
    case "destructive-or-repair":
    case "provider-byte-transfer":
    case "prr-send-followup":
    case "legal-escalation":
    case "export-publication":
    case "destructive-repair":
    case "accepted-graph-review":
    case "ledger-review":
      return value;
    case "human-review":
      if (allowResidentSourceBoundaryHumanReview) return value;
      throw new Error(`Unsupported approval class for cockpit queue: ${value}`);
    case "none":
      throw new Error(`Unsupported approval class for cockpit queue: ${value}`);
    default:
      assertAgentSecretSafeText(value, "approval cockpit approval class");
      return value;
  }
}

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
    return Object.freeze(value);
  }

  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const nested of Object.values(record)) {
      deepFreeze(nested);
    }
    return Object.freeze(value);
  }

  return value;
}
