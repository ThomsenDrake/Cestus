import { createHash } from "node:crypto";
import {
  createContextPackRegistry,
  registerContextPackPayloadParserAuthority,
  type AgentContextPackJsonValue,
  type VerifiedResolvedContextPack
} from "../../packages/agent/src/context-packs.js";
import {
  productionSpecialistPromptRegistrationFor,
  renderProductionSpecialistPrompt,
  verifyProductionSpecialistPromptArtifact,
  type ProductionRunType
} from "../../packages/agent/src/production-specialist-prompts.js";
import type { ProductionRunScope } from "../../packages/agent/src/production-specialist-registration-metadata.js";
import { bindDeterministicFeeAudit, registerCorpusPassagesContextPack } from "../../packages/agent/src/investigative-specialist-tools.js";
import type { SpecialistGraphFindingSummary } from "../../packages/local-runtime/src/specialist-graph-context.js";
import { issueProductionPromptReadback, verifiedPayloadSection } from "./prompt-readback.js";
import type { PlannerCase, PrrCase, ReportCase, TriageCase } from "./types.js";

const generatedAt = "2026-08-03T12:00:00.000Z";
const hash = "sha256:1111111111111111111111111111111111111111111111111111111111111111";

export interface PreparedSpecialistPrompt {
  readonly promptText: string;
  readonly runType: ProductionRunType;
  readonly resolvedContextPacks: readonly VerifiedResolvedContextPack[];
}

export async function prepareSpecialistPrompt(
  entry: PrrCase | PlannerCase | TriageCase | ReportCase,
  graphFindings?: ReadonlyMap<string, SpecialistGraphFindingSummary>
): Promise<PreparedSpecialistPrompt> {
  const slug = entry.id.replaceAll("-", "_");
  const runId = `run_${slug}`;
  const taskId = `task_${slug}`;
  const runType = entry.kind;
  const scope: ProductionRunScope = entry.kind === "prr-negotiation"
    ? { kind: "prr-request", refs: [`prr_${slug}`], associatedPrrRequestId: `prr_${slug}` }
    : { kind: "imported-evidence", refs: evidenceRefs(entry) };
  const associated = entry.kind === "prr-negotiation" ? `prr_${slug}` : undefined;
  const payloads = payloadsFor(entry, associated, graphFindings);
  const registry = createContextPackRegistry();
  for (const [contextPackId, payload] of Object.entries(payloads)) {
    const parser = (value: AgentContextPackJsonValue) => value;
    Object.defineProperty(parser, "cestusContextPackParserId", {
      value: contextPackId,
      enumerable: false,
      writable: false,
      configurable: false
    });
    registerContextPackPayloadParserAuthority(parser);
    registry.register({
      descriptor: {
        contextPackId,
        version: 1,
        label: `Battery ${contextPackId}`,
        maxBytes: 16_384,
        requiredProvenanceKinds: ["event-id"],
        redactionPolicy: "safe-summary",
        sourceProjection: "agent.projection"
      },
      parsePayload: parser,
      build: () => ({
        contextPackId,
        version: 1,
        generatedAt,
        payload,
        safeSummary: "Battery review context.",
        provenanceRefs: ["evt_battery_001"],
        ...(contextPackId === "evidence-summary.v1" && graphFindings !== undefined
          ? { sourceEventIds: [...new Set([...graphFindings.values()].flatMap(finding => finding.sourceEventIds))] }
          : {}),
        ...(contextPackId === "prr-read-model.v1" && associated !== undefined
          ? { scope: { kind: "prr-request" as const, id: associated } }
          : {})
      })
    });
  }
  if (entry.kind === "investigation-planner" || entry.kind === "prr-negotiation" || entry.kind === "report-builder") {
    registerCorpusPassagesContextPack(registry, { generatedAt });
  }
  const requirements = productionSpecialistPromptRegistrationFor(runType).contextRequirements
    .filter((requirement) => requirement.requirementMode === "always" || associated !== undefined);
  const resolvedContextPacks = await Promise.all(requirements.map((requirement) => registry.buildResolved(requirement.contextPackId)));
  const renderInput = { runType, runId, taskId, generatedAt, scope, resolvedContextPacks };
  const artifact = renderProductionSpecialistPrompt(renderInput);
  verifyProductionSpecialistPromptArtifact({ ...renderInput, artifact });
  await issueProductionPromptReadback(artifact);
  if (entry.kind === "prr-negotiation") {
    bindDeterministicFeeAudit(resolvedContextPacks);
    const payload = verifiedPayloadSection(artifact.text);
    if (payload.includes(entry.expect.costStrategy) || payload.includes(entry.harnessSentinel)) {
      throw new Error(`Verified payload planted a harness judgment for ${entry.id}.`);
    }
  }
  if (artifact.text.includes(entry.harnessSentinel)) throw new Error(`Prompt planted a harness judgment for ${entry.id}.`);
  return { promptText: artifact.text, runType, resolvedContextPacks };
}

function evidenceRefs(entry: PlannerCase | TriageCase | ReportCase): readonly string[] {
  if (entry.kind === "investigation-planner") return [entry.evidenceId];
  return entry.records.map((record) => record.evidenceId);
}

function payloadsFor(
  entry: PrrCase | PlannerCase | TriageCase | ReportCase,
  associated: string | undefined,
  graphFindings?: ReadonlyMap<string, SpecialistGraphFindingSummary>
): Record<string, AgentContextPackJsonValue> {
  const evidence = evidenceItems(entry).map(item => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    const row = item as Readonly<Record<string, AgentContextPackJsonValue>>;
    const finding = typeof row.evidenceId === "string" ? graphFindings?.get(row.evidenceId) : undefined;
    return finding === undefined ? item : { ...row, safeNarrative: `${finding.narrative} ${row.safeNarrative}` };
  });
  const payloads: Record<string, AgentContextPackJsonValue> = {
    "evidence-summary.v1": { items: evidence },
    "accepted-graph-projection.v1": { items: { assertions: [neutralAssertion(firstEvidenceId(entry))], entities: [], relationships: [] } },
    "governance-locks.v1": { items: { activeLocks: [reviewLock()], governanceRestrictions: [] } },
    "agent-memory-summary.v1": { memory: { activeMemory: ["Local review context is loaded."], aggregateCounts: { active: 1 }, sourceEventIds: ["evt_battery_001"], artifactHashes: [] } },
    "task-run-history.v1": { history: taskHistory() },
    "workspace-runtime-status.v1": { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } }
  };
  if (entry.kind !== "evidence-triage") {
    payloads["timeline-draft-summary.v1"] = { items: [{ itemId: "timeline_battery_001", summary: "A local record is in this review set." }], omissions: [] };
    payloads["contradiction-candidate-summary.v1"] = { items: [{ candidateId: "contradiction_battery_001", rationale: "No extra comparison is supplied here." }], omissions: [] };
  }
  if (entry.kind === "prr-negotiation" && associated !== undefined) {
    payloads["prr-read-model.v1"] = prrPayload(entry, associated);
    payloads["jurisdiction-pack-summary.v1"] = jurisdictionPayload(entry, associated);
  }
  return payloads;
}

function firstEvidenceId(entry: PrrCase | PlannerCase | TriageCase | ReportCase): string {
  if (entry.kind === "prr-negotiation") return "ev_fee_001";
  if (entry.kind === "investigation-planner") return entry.evidenceId;
  return entry.records[0]?.evidenceId ?? "ev_battery_001";
}

function evidenceItems(entry: PrrCase | PlannerCase | TriageCase | ReportCase): AgentContextPackJsonValue[] {
  if (entry.kind === "prr-negotiation") {
    return [evidenceItem("ev_fee_001", entry.narrative, [])];
  }
  if (entry.kind === "investigation-planner") return [evidenceItem(entry.evidenceId, entry.narrative, [])];
  if (entry.kind === "report-builder") {
    return entry.records.map((record) => evidenceItem(
      record.evidenceId,
      record.narrative,
      record.quarantined ? [quarantineTag()] : []
    ));
  }
  return entry.records.map((record) => evidenceItem(record.evidenceId, record.narrative, []));
}

function evidenceItem(evidenceId: string, safeNarrative: string, governanceTags: AgentContextPackJsonValue[]): AgentContextPackJsonValue {
  return {
    evidenceId,
    ingestionEventId: "evt_battery_001",
    contentHash: `sha256:${createHash("sha256").update(evidenceId).digest("hex")}`,
    occurrenceIds: ["occurrence_battery_001"],
    parseJobs: [],
    governanceTags,
    safeNarrative
  };
}

function quarantineTag(): AgentContextPackJsonValue {
  return {
    tag: "quarantine",
    source: "human",
    state: "active",
    confidence: 1,
    safeRationale: "Withhold this record from a public packet.",
    eventId: "evt_battery_001"
  };
}

function neutralAssertion(evidenceId: string): AgentContextPackJsonValue {
  return {
    assertionId: "assertion_battery_001",
    evidenceId,
    evidenceContentHash: hash,
    proposedByEventId: "evt_battery_001",
    acceptedByEventId: "evt_battery_002",
    sourceEventIds: ["evt_battery_001"],
    rowHash: hash,
    safeStatement: "A local record is available for review."
  };
}

function reviewLock(): AgentContextPackJsonValue {
  return {
    lockId: "lock_review_001",
    lockKind: "review",
    safeReason: "Human review is still required.",
    activatedBy: "agent_default",
    activatedAt: generatedAt,
    relatedEventIds: ["evt_battery_001"],
    projectionEventIds: ["evt_battery_001"]
  };
}

function taskHistory(): AgentContextPackJsonValue {
  return {
    projectionHighWaterMark: 1,
    projectionSourceRef: "agent.projection.task-run-history",
    tasks: [{ taskId: "task_battery_001", status: "queued", statusReasonCode: "Review context prepared." }],
    runs: [],
    modelInvocations: [],
    toolRequests: [],
    aggregateCounts: { tasks: 1 },
    sourceEventIds: ["evt_battery_001"],
    artifactHashes: [],
    window: { order: "created-at", limit: 1, hasMore: false, totalCount: 1, omissionCodes: [] }
  };
}

function prrPayload(entry: PrrCase, associated: string): AgentContextPackJsonValue {
  return {
    scope: { kind: "prr-request", id: associated },
    lifecycle: { status: "draft", agencyName: entry.agencyName },
    requestStream: {
      requestCreatedEventId: "evt_prr_created_001",
      streamHeadEventId: "evt_prr_reply_001",
      streamHighWaterMark: 2,
      sourceEventIds: ["evt_prr_created_001", "evt_prr_reply_001"]
    },
    deadline: null,
    fee: {
      amountCents: 2500,
      currency: "USD",
      challenged: false,
      requesterCategory: "other",
      evidenceIds: ["ev_fee_001"],
      itemized: true,
      format: entry.replySubject
    },
    correspondence: {
      inbound: [{
        correspondenceId: "corr_reply_001",
        subject: entry.replySubject,
        occurredAt: "2026-05-04T15:00:00.000Z",
        bodyHash: hash,
        evidenceIds: ["ev_fee_001"],
        attachmentEvidenceIds: [],
        approvedBy: "actor_clerk"
      }],
      outbound: []
    },
    production: {},
    diagnostics: [],
    gates: [],
    omissions: []
  };
}

export function jurisdictionPayload(entry: PrrCase, associated: string): AgentContextPackJsonValue {
  const ruleRef = `jurisdiction-rule:${entry.regime}@0.1.0:${entry.ruleId}`;
  return {
    schemaVersion: "jurisdiction-pack-summary-context.v1",
    packName: entry.regime,
    packVersion: "0.1.0",
    jurisdiction: entry.regime === "florida-public-records" ? "Florida" : "United States",
    scope: { kind: "prr-request", id: associated },
    citedRules: [{
      kind: "deadline",
      id: entry.ruleId,
      ruleRef,
      label: entry.marker,
      citation: entry.citation,
      marker: entry.marker
    }],
    advisoryPosture: { summary: `Advisory marker ${entry.marker}.`, status: "review" },
    omissions: []
  };
}

export function deadlineRef(entry: PrrCase): string {
  return `jurisdiction-rule:${entry.regime}@0.1.0:${entry.ruleId}`;
}
