import type {
  ActorRef,
  AppendableKnowledgeEvent,
  KnowledgeEvent,
  KnowledgeEventOf
} from "../../ontology/src/contracts.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import { restrictedExportTags, type GovernanceTag } from "../../ontology/src/governance-policy.js";
import { assertSecretSafeText } from "../../ontology/src/governance-policy.js";
import {
  evaluateReportExport,
  hashReportPacket,
  tagsForExportApproval,
  type ReportExportChecklist,
  type ReportExportEvaluation,
  type ReportExportOptIn
} from "./report-export.js";
import { parseLocalReportPacket, type LocalReportPacket } from "./report-builder-workflow.js";

type ContentHash = `sha256:${string}`;

export interface RecordReportExportChecklistInput {
  readonly checklistId: string;
  readonly packet: unknown;
  readonly statement: string;
  readonly redactionAttested: boolean;
  readonly publicationApproved: boolean;
  readonly sensitiveOptIns?: readonly ReportExportOptIn[];
}

export interface GeneratePublishableReportExportInput {
  readonly packet: unknown;
  readonly checklistId: string;
}

export interface ReportExportActionResult {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly evaluation: ReportExportEvaluation;
  readonly checklistEventId?: string;
  readonly reportEventId?: string;
}

export async function previewReportExport(input: {
  readonly ledger: EventLedger;
  readonly actor: ActorRef;
  readonly packet: unknown;
}): Promise<ReportExportActionResult> {
  const prepared = await prepare(input.ledger, input.actor, input.packet);
  if (!prepared.ok) return prepared.result;
  const checklist = checklistForPacket(prepared.events, prepared.packetHash, input.actor.id);
  return result(200, evaluateReportExport({
    packet: prepared.packet,
    events: prepared.events,
    actorId: input.actor.id,
    ...(checklist === undefined ? {} : { checklist })
  }));
}

export async function recordReportExportChecklist(input: {
  readonly ledger: EventLedger;
  readonly actor: ActorRef;
} & RecordReportExportChecklistInput): Promise<ReportExportActionResult> {
  if (input.actor.kind !== "human") {
    return refused(400, "Publication approval requires a human signer.");
  }
  if (input.redactionAttested !== true || input.publicationApproved !== true) {
    return refused(400, "Redaction attestation and publication approval must both be explicit.");
  }
  const prepared = await prepare(input.ledger, input.actor, input.packet);
  if (!prepared.ok) return prepared.result;
  let statement: string;
  let sensitiveOptIns: ReportExportOptIn[];
  try {
    statement = assertSecretSafeText(input.statement);
    sensitiveOptIns = (input.sensitiveOptIns ?? []).map((optIn) => ({
      ...optIn,
      rationale: assertSecretSafeText(optIn.rationale)
    }));
  } catch {
    return refused(400, "The checklist statement failed the safety scan.", prepared.packetHash);
  }
  if (!/^chk_[a-zA-Z0-9_-]+$/.test(input.checklistId)) {
    return refused(400, "The report packet is invalid.", prepared.packetHash);
  }
  const checklist: ReportExportChecklist = {
    checklistId: input.checklistId,
    packetHash: prepared.packetHash,
    signedBy: input.actor.id,
    signerKind: "human",
    redactionAttested: true,
    publicationApproved: true,
    includedEvidenceIds: citedEvidenceIds(prepared.packet),
    sensitiveOptIns,
    statement
  };
  const evaluation = evaluateReportExport({
    packet: prepared.packet,
    events: prepared.events,
    actorId: input.actor.id,
    checklist
  });
  if (!evaluation.publishable) {
    return result(409, sealed(evaluation, "blocked"));
  }
  const existing = prepared.events.find((event): event is KnowledgeEventOf<"report.export.checklist.recorded"> =>
    event.type === "report.export.checklist.recorded" && event.payload.checklistId === input.checklistId
  );
  if (existing !== undefined) {
    if (!checklistPayloadMatches(existing, checklist)) {
      return result(409, blockedEvaluation(prepared.packetHash, ["The checklist does not match this report packet."]));
    }
    return result(200, sealed(evaluation, "preview"), existing.id);
  }
  const event: AppendableKnowledgeEvent<"report.export.checklist.recorded"> = {
    type: "report.export.checklist.recorded",
    version: 1,
    streamId: `report_export_checklist_${input.checklistId}`,
    context: {
      actor: input.actor,
      occurredAt: new Date().toISOString(),
      correlationId: `corr_${input.checklistId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0" }
    },
    payload: {
      checklistId: input.checklistId,
      packetHash: checklist.packetHash,
      runId: prepared.packet.runId,
      taskId: prepared.packet.taskId,
      signedBy: input.actor.id,
      redactionAttested: true,
      publicationApproved: true,
      includedEvidenceIds: [...checklist.includedEvidenceIds],
      sensitiveOptIns: checklist.sensitiveOptIns.map((optIn) => ({
        evidenceId: optIn.evidenceId,
        category: optIn.category,
        approvalId: optIn.approvalId,
        rationale: optIn.rationale
      })),
      statement
    }
  };
  const appended = await input.ledger.append(event, { expectedNextSequence: 1 });
  if (appended.type !== "report.export.checklist.recorded") {
    return refused(409, "The checklist could not be recorded.");
  }
  return result(200, sealed(evaluation, "preview"), appended.id);
}

export async function generatePublishableReportExport(input: {
  readonly ledger: EventLedger;
  readonly actor: ActorRef;
} & GeneratePublishableReportExportInput): Promise<ReportExportActionResult> {
  if (input.actor.kind !== "human") {
    return refused(403, "Publication approval requires a human signer.");
  }
  const prepared = await prepare(input.ledger, input.actor, input.packet);
  if (!prepared.ok) return prepared.result;
  const checklistEvent = prepared.events.find((event): event is KnowledgeEventOf<"report.export.checklist.recorded"> =>
    event.type === "report.export.checklist.recorded" && event.payload.checklistId === input.checklistId
  );
  const checklist = checklistEvent === undefined || checklistEvent.context.actor.kind !== "human"
    ? undefined
    : checklistFromEvent(checklistEvent);
  const evaluation = evaluateReportExport({
    packet: prepared.packet,
    events: prepared.events,
    actorId: input.actor.id,
    ...(checklist === undefined ? {} : { checklist })
  });
  if (!evaluation.publishable || evaluation.markdown === undefined || evaluation.html === undefined) {
    return result(409, sealed(evaluation, "blocked"));
  }
  const currentEvents = await input.ledger.readAll();
  const currentChecklistEvent = currentEvents.find((event): event is KnowledgeEventOf<"report.export.checklist.recorded"> =>
    event.type === "report.export.checklist.recorded" && event.payload.checklistId === input.checklistId
  );
  const currentChecklist = currentChecklistEvent === undefined || currentChecklistEvent.context.actor.kind !== "human"
    ? undefined
    : checklistFromEvent(currentChecklistEvent);
  const rechecked = evaluateReportExport({
    packet: prepared.packet,
    events: currentEvents,
    actorId: input.actor.id,
    ...(currentChecklist === undefined ? {} : { checklist: currentChecklist })
  });
  if (!rechecked.publishable || rechecked.markdown === undefined || rechecked.html === undefined || currentChecklist?.checklistEventId === undefined) {
    return result(409, sealed(rechecked, "blocked"));
  }
  const reportId = reportIdFor(prepared.packetHash);
  const existing = currentEvents.find((event): event is KnowledgeEventOf<"report.generated"> =>
    event.type === "report.generated" && event.payload.reportId === reportId
  );
  if (existing !== undefined) {
    return result(200, rechecked, currentChecklist.checklistEventId, existing.id);
  }
  const policy = latestPolicy(currentEvents);
  if (policy === undefined) {
    return result(409, blockedEvaluation(prepared.packetHash, ["No installed governance policy is available."]));
  }
  const includedEvidenceIds = citedEvidenceIds(prepared.packet);
  const includedContentHashes = contentHashes(currentEvents, includedEvidenceIds);
  if (includedContentHashes.some((hash) => hash === undefined)) {
    return result(409, blockedEvaluation(prepared.packetHash, ["Cited evidence is missing from the governance preview."]));
  }
  const verifiedHashes = includedContentHashes.filter((hash): hash is ContentHash => hash !== undefined);
  const sensitiveOptIns = sensitiveOptInsFor(currentChecklist, includedEvidenceIds, input.actor.id, currentEvents);
  try {
    const governance = new GovernanceService({ ledger: input.ledger, actor: input.actor });
    const generated = await governance.recordReportGenerated({
      reportId,
      policy,
      includedEvidenceIds,
      includedContentHashes: verifiedHashes,
      sensitiveOptIns,
      defaultPublicSafeOnly: sensitiveOptIns.length === 0,
      causationId: currentChecklist.checklistEventId
    });
    return result(200, rechecked, currentChecklist.checklistEventId, generated.id);
  } catch {
    return result(409, blockedEvaluation(prepared.packetHash, ["The publishable export was refused."]));
  }
}

async function prepare(ledger: EventLedger, actor: ActorRef, packetValue: unknown): Promise<
  | { readonly ok: true; readonly packet: LocalReportPacket; readonly packetHash: ContentHash; readonly events: readonly KnowledgeEvent[] }
  | { readonly ok: false; readonly result: ReportExportActionResult }
> {
  let packet: LocalReportPacket;
  try {
    packet = parseLocalReportPacket(packetValue);
  } catch {
    return { ok: false, result: refused(400, "The report packet is invalid.") };
  }
  if (actor.kind !== "human" && actor.kind !== "system" && actor.kind !== "agent" && actor.kind !== "extractor") {
    return { ok: false, result: refused(400, "The report packet is invalid.") };
  }
  const events = await ledger.readAll();
  return { ok: true, packet, packetHash: hashReportPacket(packet), events };
}

function checklistForPacket(
  events: readonly KnowledgeEvent[],
  packetHash: ContentHash,
  actorId: string
): ReportExportChecklist | undefined {
  const event = events.findLast((candidate): candidate is KnowledgeEventOf<"report.export.checklist.recorded"> =>
    candidate.type === "report.export.checklist.recorded" &&
    candidate.payload.packetHash === packetHash &&
    candidate.context.actor.kind === "human" &&
    candidate.payload.signedBy === actorId
  );
  return event === undefined ? undefined : checklistFromEvent(event);
}

function checklistFromEvent(event: KnowledgeEventOf<"report.export.checklist.recorded">): ReportExportChecklist {
  return {
    checklistId: event.payload.checklistId,
    checklistEventId: event.id,
    packetHash: event.payload.packetHash as ContentHash,
    signedBy: event.payload.signedBy,
    signerKind: "human",
    redactionAttested: true,
    publicationApproved: true,
    includedEvidenceIds: event.payload.includedEvidenceIds,
    sensitiveOptIns: event.payload.sensitiveOptIns.map((optIn) => ({
      evidenceId: optIn.evidenceId,
      category: optIn.category,
      approvalId: optIn.approvalId,
      rationale: optIn.rationale
    })),
    statement: event.payload.statement
  };
}

function checklistPayloadMatches(
  event: KnowledgeEventOf<"report.export.checklist.recorded">,
  checklist: ReportExportChecklist
): boolean {
  return event.payload.packetHash === checklist.packetHash &&
    event.payload.signedBy === checklist.signedBy &&
    event.context.actor.kind === "human" &&
    sameStrings(event.payload.includedEvidenceIds, checklist.includedEvidenceIds) &&
    sameOptIns(event.payload.sensitiveOptIns, checklist.sensitiveOptIns);
}

function sensitiveOptInsFor(
  checklist: ReportExportChecklist,
  evidenceIds: readonly string[],
  actorId: string,
  events: readonly KnowledgeEvent[]
): Array<{ tag: GovernanceTag; approvedBy: string; rationale: string }> {
  const projection = buildGovernanceProjection(events);
  const optIns: Array<{ tag: GovernanceTag; approvedBy: string; rationale: string }> = [];
  for (const evidenceId of evidenceIds) {
    const state = projection.evidenceGovernance.get(evidenceId);
    const active = new Set<GovernanceTag>(restrictedExportTags.filter((tag) => state?.currentTags.get(tag)?.status === "active"));
    for (const optIn of checklist.sensitiveOptIns.filter((item) => item.evidenceId === evidenceId)) {
      for (const tag of tagsForExportApproval(optIn.approvalId)) {
        if (!active.has(tag)) continue;
        optIns.push({ tag, approvedBy: actorId, rationale: optIn.rationale });
      }
    }
  }
  return optIns;
}

function sameOptIns(
  left: readonly { evidenceId: string; category: string; approvalId: string; rationale: string }[],
  right: readonly { evidenceId: string; category: string; approvalId: string; rationale: string }[]
): boolean {
  const key = (optIn: { evidenceId: string; category: string; approvalId: string; rationale: string }) =>
    [optIn.evidenceId, optIn.category, optIn.approvalId, optIn.rationale].join("\u0000");
  const a = left.map(key).sort();
  const b = right.map(key).sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function latestPolicy(events: readonly KnowledgeEvent[]): { policyId: string; version: string } | undefined {
  const installed = events.findLast((event): event is KnowledgeEventOf<"governance.policy.installed"> =>
    event.type === "governance.policy.installed"
  );
  return installed === undefined ? undefined : { policyId: installed.payload.policyId, version: installed.payload.version };
}

function contentHashes(events: readonly KnowledgeEvent[], evidenceIds: readonly string[]): Array<ContentHash | undefined> {
  return evidenceIds.map((evidenceId) => {
    const ingested = events.find((event): event is KnowledgeEventOf<"evidence.ingested"> =>
      event.type === "evidence.ingested" && event.payload.evidenceId === evidenceId
    );
    return ingested?.payload.contentHash as ContentHash | undefined;
  });
}

function citedEvidenceIds(packet: LocalReportPacket): string[] {
  return [...new Set(packet.citationMap.flatMap((entry) => entry.evidenceCitations.map((item) => item.evidenceId)))].sort();
}

function reportIdFor(packetHash: ContentHash): string {
  return `report_${packetHash.slice("sha256:".length, "sha256:".length + 20)}`;
}

function result(
  statusCode: number,
  evaluation: ReportExportEvaluation,
  checklistEventId?: string,
  reportEventId?: string
): ReportExportActionResult {
  return Object.freeze({
    ok: statusCode < 400,
    statusCode,
    evaluation: publicEvaluation(evaluation),
    ...(checklistEventId === undefined ? {} : { checklistEventId }),
    ...(reportEventId === undefined ? {} : { reportEventId })
  });
}

function publicEvaluation(evaluation: ReportExportEvaluation): ReportExportEvaluation {
  if (evaluation.status === "blocked") {
    return blockedEvaluation(evaluation.packetHash, evaluation.reasons);
  }
  return evaluation;
}

function sealed(evaluation: ReportExportEvaluation, status: "blocked" | "preview"): ReportExportEvaluation {
  return Object.freeze({
    packetHash: evaluation.packetHash,
    publishable: false,
    status,
    reasons: evaluation.reasons,
    citations: Object.freeze([])
  });
}

function blockedEvaluation(packetHash: ContentHash, reasons: readonly string[]): ReportExportEvaluation {
  return Object.freeze({
    packetHash,
    publishable: false,
    status: "blocked" as const,
    reasons: Object.freeze([...reasons]),
    citations: Object.freeze([])
  });
}

function refused(statusCode: number, reason: string, packetHash: ContentHash = `sha256:${"0".repeat(64)}`): ReportExportActionResult {
  return result(statusCode, blockedEvaluation(packetHash, [reason]));
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
