import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { InMemoryEventLedger } from "../../packages/ontology/src/event-ledger.js";
import { createContextPackRegistry, type ContextPackRegistry } from "../../packages/agent/src/context-packs.js";
import {
  buildSelectionManifestHash,
  investigativeRegistrationIdentity,
  registerInvestigativeContextPacks,
  type InvestigativeContextPackDependencies,
  type InvestigativeEvidenceRow,
  type InvestigativeSelectionManifestBody
} from "../../packages/agent/src/investigative-context-packs.js";
import {
  registerOperationalContextPackBuilders,
  type OperationalContextPackProvider
} from "../../packages/agent/src/operational-context-packs.js";
import { registerTimelineDraftSummaryContextPack } from "../../packages/agent/src/sourced-investigation-context-packs.js";
import { registerCorpusPassagesContextPack } from "../../packages/agent/src/investigative-specialist-tools.js";
import {
  executeSourcedInvestigationWorkflow,
  type SourcedInvestigationArtifactStore
} from "../../packages/agent/src/sourced-investigation-workflows.js";
import {
  productionSpecialistPromptRegistrationFor,
  renderProductionSpecialistPrompt,
  verifyProductionSpecialistPromptArtifact
} from "../../packages/agent/src/production-specialist-prompts.js";
import type { PromptArtifactEnvelope } from "../../packages/agent/src/prompt-artifacts.js";
import type { ProductionRunScope } from "../../packages/agent/src/production-specialist-registration-metadata.js";
import { issueProductionPromptReadback } from "./prompt-readback.js";

const generatedAt = "2026-08-03T12:00:00.000Z";
const policyVersion = "policy.model-battery.v1";

export function evidenceContentHash(evidenceId: string): `sha256:${string}` {
  return sha256(`evidence:${evidenceId}`);
}

export function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export interface SourcedEvidenceFact {
  readonly evidenceId: string;
  readonly narrative: string;
}

export interface SourcedTransferEvidence {
  readonly evidenceId: string;
  readonly evidenceEventId: string;
  readonly linkEventId: string;
  readonly contentHash: `sha256:${string}`;
  readonly byteCount: number;
}

export interface PreparedSourcedWorkflow {
  readonly promptText: string;
  readonly runId: string;
  readonly taskId: string;
  readonly scope: ProductionRunScope;
  readonly registry: ContextPackRegistry;
  readonly promptArtifact: PromptArtifactEnvelope;
  readonly evidence: readonly (SourcedEvidenceFact & { readonly contentHash: `sha256:${string}` })[];
  readonly ledger: InMemoryEventLedger;
  readonly transferEvidence: readonly SourcedTransferEvidence[];
  commit(output: unknown): Promise<unknown>;
}

export async function prepareSourcedWorkflow(input: {
  readonly caseId: string;
  readonly runType: "timeline-builder" | "contradiction-finder";
  readonly evidence: readonly SourcedEvidenceFact[];
}): Promise<PreparedSourcedWorkflow> {
  const slug = input.caseId.replaceAll("-", "_");
  const runId = `run_${slug}`;
  const taskId = `task_${slug}`;
  const investigationId = `investigation_${slug}`;
  const scope: ProductionRunScope = { kind: "investigation", refs: [investigationId] };
  const evidence = input.evidence.map((item) => ({ ...item, contentHash: evidenceContentHash(item.evidenceId) }));
  const ledger = new InMemoryEventLedger();
  const transferEvidence = await appendCaseEvidence(ledger, evidence);
  const registry = createContextPackRegistry();
  registerInvestigativeContextPacks(registry, investigativeRegistration({
    scopeId: investigationId,
    evidence,
    transferEvidence,
    assertionId: `assertion_${slug}`
  }));
  registerOperationalContextPackBuilders(registry, operationalProvider());
  if (input.runType === "contradiction-finder") {
    const emptyEvent = "evt_timeline_empty_001";
    registerTimelineDraftSummaryContextPack(registry, {
      scope: { kind: "investigation", id: investigationId },
      generatedAt,
      safeSummary: "No prior timeline item is in this review set.",
      sourceEventIds: [emptyEvent],
      items: [],
      omissions: ["No prior timeline item is in this review set."],
      emptyProof: { artifactHash: sha256(`empty-timeline:${slug}`), sourceEventIds: [emptyEvent] }
    });
    registerCorpusPassagesContextPack(registry, { generatedAt });
  }
  const requirements = productionSpecialistPromptRegistrationFor(input.runType).contextRequirements
    .filter((requirement) => requirement.requirementMode === "always");
  const resolvedContextPacks = await Promise.all(requirements.map((requirement) => registry.buildResolved(requirement.contextPackId)));
  const renderInput = {
    runType: input.runType,
    runId,
    taskId,
    generatedAt,
    scope,
    resolvedContextPacks
  };
  const promptArtifact = renderProductionSpecialistPrompt(renderInput);
  verifyProductionSpecialistPromptArtifact({ ...renderInput, artifact: promptArtifact });
  await issueProductionPromptReadback(promptArtifact);
  const store = memoryStore();
  return {
    promptText: promptArtifact.text,
    runId,
    taskId,
    scope,
    registry,
    promptArtifact,
    evidence,
    ledger,
    transferEvidence,
    commit(output: unknown) {
      return executeSourcedInvestigationWorkflow({
        runType: input.runType,
        runId,
        taskId,
        investigationId,
        contextRegistry: registry,
        scope,
        promptRunId: runId,
        promptArtifact,
        artifactStore: store,
        execution: { mode: "local", invoke: () => output }
      });
    }
  };
}

function investigativeRegistration(input: {
  readonly scopeId: string;
  readonly evidence: readonly (SourcedEvidenceFact & { readonly contentHash: `sha256:${string}` })[];
  readonly transferEvidence: readonly SourcedTransferEvidence[];
  readonly assertionId: string;
}) {
  const scope = { kind: "investigation" as const, id: input.scopeId };
  const first = input.evidence[0];
  if (first === undefined) throw new Error("Sourced workflow evidence is empty.");
  const assertionRowHash = sha256(`assertion:${input.assertionId}`);
  const evidenceRows: readonly InvestigativeEvidenceRow[] = input.evidence.map((item) => {
    const bound = input.transferEvidence.find((candidate) => candidate.evidenceId === item.evidenceId);
    if (bound === undefined) throw new Error(`Missing transfer binding for ${item.evidenceId}.`);
    return {
      evidenceId: item.evidenceId,
      ingestionEventId: bound.evidenceEventId,
      contentHash: item.contentHash,
      occurrenceIds: [],
      parseJobs: [],
      governanceTags: [],
      safeNarrative: item.narrative
    };
  });
  const proposed = "evt_proposed_anchor_001";
  const accepted = "evt_accepted_anchor_001";
  const includedRefs: InvestigativeSelectionManifestBody["includedRefs"] = [
    {
      refKind: "assertion" as const,
      refId: input.assertionId,
      sortKey: `assertion/${input.assertionId}/${assertionRowHash}`,
      rowHash: assertionRowHash,
      sourceEventIds: [proposed, accepted],
      mandatory: true
    },
    ...evidenceRows.map((row) => {
      const bound = input.transferEvidence.find((candidate) => candidate.evidenceId === row.evidenceId);
      if (bound === undefined) throw new Error(`Missing transfer binding for ${row.evidenceId}.`);
      return {
        refKind: "evidence" as const,
        refId: row.evidenceId,
        sortKey: `evidence/${row.evidenceId}/${row.contentHash}`,
        contentHash: row.contentHash,
        sourceEventIds: [bound.evidenceEventId, bound.linkEventId],
        mandatory: true
      };
    })
  ].sort((left, right) => left.sortKey.localeCompare(right.sortKey));
  const body: InvestigativeSelectionManifestBody = {
    manifestVersion: "investigative-selection-manifest.v1",
    scope,
    sourceProjectionHighWaterMarks: { ingestion: 42, graph: 41, governance: 40, agent: 39 },
    ordering: "ref-kind-ref-id-content-hash-v1",
    window: { cursor: "cursor_battery_001", offset: 0, limit: 10, stableSort: "ref-kind-ref-id-content-hash-v1" },
    totalEligibleCount: includedRefs.length,
    includedRefs,
    aggregateOmissions: []
  };
  const manifest = { ...body, manifestHash: buildSelectionManifestHash(body) };
  const deps: InvestigativeContextPackDependencies = {
    selection: { capabilityVersion: "investigative-selection.v1", select: async () => manifest },
    evidenceReader: {
      readEvidenceByIds: async ({ evidenceIds }) => evidenceRows.filter((row) => evidenceIds.includes(row.evidenceId))
    },
    graphReader: {
      readAcceptedGraphByIds: async ({ assertionIds }) => ({
        assertions: assertionIds.includes(input.assertionId) ? [{
          assertionId: input.assertionId,
          evidenceId: first.evidenceId,
          evidenceContentHash: first.contentHash,
          proposedByEventId: proposed,
          acceptedByEventId: accepted,
          sourceEventIds: [proposed, accepted],
          rowHash: assertionRowHash,
          safeStatement: "A local record is in this review set."
        }] : [],
        entities: [],
        relationships: [],
        relationshipProjectionAvailable: true
      })
    },
    governanceReader: { readActiveRestrictionsByIds: async () => [] },
    agentLockReader: { readActiveLocksByIds: async () => [] },
    eventReader: { readEventsByIds: async () => [] },
    evidenceSourcePosture: {
      postureVersion: "ingestion-current-source-posture.v1",
      checkEvidence: async ({ evidenceId, contentHash }) => ({
        ok: true as const,
        stalenessInputs: [{ kind: "source-byte-current-hash", ref: evidenceId, value: contentHash }]
      })
    },
    now: () => generatedAt,
    policyVersion,
    ontologyCoreVersion: "ontology.v1",
    packVersions: { ingestion: "ingestion.v1" },
    registrationIdentity: investigativeRegistrationIdentity
  };
  return { deps, scope, window: body.window };
}

function operationalProvider(): OperationalContextPackProvider {
  const scope = { kind: "workspace", id: "ws_model_battery" } as const;
  return {
    providerId: "model-battery-context",
    capabilities: ["workspace-runtime-status", "task-run-history", "agent-memory-summary"],
    policyVersion,
    generatedAt,
    scope,
    sizeBudgets: { workspaceRuntimeStatus: 16_384, taskRunHistory: 32_768, agentMemorySummary: 16_384 },
    async workspaceRuntimeStatus() {
      return {
        runtimeHighWaterMark: 42,
        workspaceMounted: true,
        workspaceId: scope.id,
        storageStrategy: "repo-local",
        bindPosture: "loopback",
        authPosture: "local-disabled",
        providerStates: [],
        diagnostics: [],
        projectionHighWaterMarks: { agent: 42 },
        omissionCodes: []
      };
    },
    async taskRunHistorySnapshot() {
      return {
        projectionHighWaterMark: 42,
        projectionSourceRef: "agent.projection.task-run-history",
        tasks: [],
        runs: [],
        modelInvocations: [],
        toolRequests: [],
        aggregateCounts: { total: 0 },
        sourceEventIds: [],
        artifactHashes: [],
        window: { order: "updatedAt:desc", limit: 25, hasMore: false, totalCount: 0, omissionCodes: [] },
        emptyProof: {
          projectionName: "agent.projection.task-run-history",
          scope,
          projectionHighWaterMark: 42,
          sourceEventCount: 0,
          generatedAt,
          emptyReasonCode: "empty"
        }
      };
    },
    async agentMemorySnapshot() {
      return {
        projectionHighWaterMark: 42,
        projectionSourceRef: "agent.projection.memory",
        activeMemory: [],
        aggregateCounts: { active: 0, totalCount: 0 },
        sourceEventIds: [],
        artifactHashes: [],
        window: { order: "createdAt:asc", limit: 25, hasMore: false, totalCount: 0, omissionCodes: [] },
        emptyProof: {
          projectionName: "agent.projection.memory",
          scope,
          projectionHighWaterMark: 42,
          sourceEventCount: 0,
          generatedAt,
          emptyReasonCode: "empty"
        }
      };
    }
  };
}

async function appendCaseEvidence(
  ledger: InMemoryEventLedger,
  evidence: readonly (SourcedEvidenceFact & { readonly contentHash: `sha256:${string}` })[]
): Promise<readonly SourcedTransferEvidence[]> {
  const bound: SourcedTransferEvidence[] = [];
  for (const item of evidence) {
    const byteCount = Buffer.byteLength(item.narrative);
    const evidenceEvent = await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: `evidence_${item.evidenceId}`,
      context: { actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" }, occurredAt: generatedAt, correlationId: `corr_${item.evidenceId}`, coreVersion: "0.1.0", packVersions: { core: "0.1.0", ingestion: "0.1.0" } },
      payload: { evidenceId: item.evidenceId, source: { kind: "file", label: "battery.txt" }, contentHash: item.contentHash, mediaType: "text/plain", sizeBytes: byteCount }
    });
    const linkEvent = await ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: `ingestion_evidence_link_src_live_transfer_${item.evidenceId}`,
      context: { actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" }, occurredAt: generatedAt, causationId: evidenceEvent.id, correlationId: `corr_imp_${item.evidenceId}`, coreVersion: "0.1.0", packVersions: { core: "0.1.0", ingestion: "0.1.0" } },
      payload: { evidenceId: item.evidenceId, importBatchId: "imp_live_transfer", sourceCollectionId: "src_live_transfer", contentHash: item.contentHash, occurrenceIds: [`occ_${item.evidenceId}`] }
    });
    bound.push({
      evidenceId: item.evidenceId,
      evidenceEventId: evidenceEvent.id,
      linkEventId: linkEvent.id,
      contentHash: item.contentHash,
      byteCount
    });
  }
  return bound;
}

function memoryStore(): SourcedInvestigationArtifactStore {
  const values = new Map<string, Buffer>();
  return {
    async put(content: Buffer) {
      const contentHash = `sha256:${createHash("sha256").update(content).digest("hex")}` as const;
      const stored = Buffer.from(content);
      values.set(contentHash, stored);
      return { contentHash, sizeBytes: stored.byteLength };
    },
    async get(contentHash: `sha256:${string}`) {
      const value = values.get(contentHash);
      if (value === undefined) throw new Error("artifact missing");
      return Buffer.from(value);
    }
  };
}
