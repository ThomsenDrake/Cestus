import { z } from "zod";
import { acceptedKnowledgeSource } from "../../ontology/src/accepted-knowledge-source.js";
import { actorRefSchema, validateKnowledgeEvent, type AppendableKnowledgeEvent, type KnowledgeEvent } from "../../ontology/src/contracts.js";
import { buildGraphProjection } from "../../ontology/src/graph-projection.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { evaluateLegalEscalationGate, type CitedRule } from "./deadlines.js";
import type { ActorRef } from "./draft-events.js";
import { resolveJurisdictionPack } from "./draft-events.js";
import type { JurisdictionPack } from "./jurisdiction-packs.js";
import { investigativeCorpusSchema, type FeeQuote, type InvestigativeCorpus } from "./investigative-types.js";
import { trackNegotiation } from "./negotiation-posture.js";
import { buildPrrProjection, type PrrRequestReadModel } from "./projection.js";
import { buildPrrWorkspaceDto, type PrrWorkspaceDto } from "./read-api.js";
import { floridaOversight } from "./regimes/florida.js";
import { auditFloridaFee } from "./regimes/florida.js";
import { foiaOversight } from "./regimes/foia.js";
import { auditFoiaFee } from "./regimes/foia.js";
import type { ContactRef, CorrespondenceProvider, PrrStatus } from "./types.js";

const credentialShaped = /bearer\s+[a-z0-9._-]{8,}|api[_-]?key|authorization\s*[:=]|password\s*[:=]|oauth|credential/i;
const providers = new Set<CorrespondenceProvider>(["gmail", "imap-smtp", "himalaya"]);
const statuses = new Set<PrrStatus>([
  "draft",
  "sent",
  "acknowledged",
  "inNegotiation",
  "awaitingProduction",
  "partiallyProduced",
  "produced",
  "denied",
  "appealed",
  "closed"
]);
const closedReasons = new Set(["fulfilled", "withdrawn", "abandoned", "denied-final", "merged"]);
const floridaAgencyKinds = new Set([
  "florida-state-agency",
  "florida-county-department",
  "florida-sheriff",
  "florida-clerk",
  "florida-tax-collector",
  "florida-property-appraiser",
  "florida-supervisor-of-elections",
  "florida-municipality",
  "florida-school-board"
]);
const importLimit = 40;

export interface RecordedLifecycleDependencies {
  readonly ledger: EventLedger;
  readonly actor: ActorRef;
  readonly now: string;
}

export interface PrrLifecycleDiagnostic {
  readonly message: string;
  readonly allowedRepairActions: readonly string[];
}

export interface PrrReviewPacket {
  readonly packetKind: "fee-challenge" | "elected-official-escalation";
  readonly draftId: string;
  readonly prrRequestId: string;
  readonly title: string;
  readonly addressee: string;
  readonly body: string;
  readonly citations: readonly CitedRule[];
  readonly evidenceIds: readonly string[];
  readonly acceptedFactIds: readonly string[];
  readonly eventIds: readonly string[];
  readonly status: "draft-for-human-review";
  readonly externalEffect: "none";
  readonly approvalRequired: true;
  readonly sent: false;
  readonly gate: { readonly ready: boolean; readonly missing: readonly string[] };
}

export interface PrrLifecycleRowResult {
  readonly ok: boolean;
  readonly prrRequestId: string;
  readonly projectedStatus?: string;
  readonly committedEventIds: readonly string[];
  readonly diagnostic?: PrrLifecycleDiagnostic;
}

export interface PrrLifecycleActionResult {
  readonly ok: boolean;
  readonly action: string;
  readonly externalEffect: "none";
  readonly autonomousSend: false;
  readonly approvalRequired: boolean;
  readonly committedEventIds: readonly string[];
  readonly workspace: PrrWorkspaceDto;
  readonly projectedStatus?: string;
  readonly packet?: PrrReviewPacket;
  readonly results?: readonly PrrLifecycleRowResult[];
  readonly diagnostic?: PrrLifecycleDiagnostic;
}

interface AcceptedFact {
  readonly assertionId: string;
  readonly evidenceId: string;
  readonly predicate: string;
  readonly objectText: string;
  readonly proposedEventId: string;
  readonly acceptedEventId: string;
}

class RecordRejected extends Error {
  constructor(
    message: string,
    readonly repair: readonly string[]
  ) {
    super(message);
  }
}

export async function importSubmittedRequests(
  dependencies: RecordedLifecycleDependencies,
  input: unknown
): Promise<PrrLifecycleActionResult> {
  try {
    const rows = readImportRows(input);
    if (typeof rows === "string") {
      return finish(dependencies, "import", false, [], false, diagnostic(rows, ["review the import rows"]));
    }

    const prepared: PreparedImport[] = [];
    const seenRequestIds = new Set<string>();
    for (const row of rows) {
      const ready = await validateSubmittedRow(dependencies, row);
      if (seenRequestIds.has(ready.input.prrRequestId)) {
        throw new RecordRejected(`Request ${ready.input.prrRequestId} is already recorded.`, ["choose a new request id"]);
      }
      seenRequestIds.add(ready.input.prrRequestId);
      prepared.push(ready);
    }

    const results: PrrLifecycleRowResult[] = [];
    const committed: string[] = [];
    for (const ready of prepared) {
      const result = await commitSubmittedRow(dependencies, ready);
      results.push(result);
      committed.push(...result.committedEventIds);
      if (!result.ok) {
        return finish(dependencies, "import", false, committed, false, result.diagnostic, results);
      }
    }
    return finish(dependencies, "import", true, committed, false, undefined, results);
  } catch (error) {
    return rejected(dependencies, "import", error);
  }
}

export async function recordAgencyResponse(
  dependencies: RecordedLifecycleDependencies,
  input: unknown
): Promise<PrrLifecycleActionResult> {
  try {
    requireHuman(dependencies);
    const response = readResponse(input, "response");
    const committed = await appendResponse(dependencies, response);
    return finish(dependencies, "response", true, committed, false);
  } catch (error) {
    return rejected(dependencies, "response", error);
  }
}

export async function recordFeeEstimate(
  dependencies: RecordedLifecycleDependencies,
  input: unknown
): Promise<PrrLifecycleActionResult> {
  const committed: string[] = [];
  try {
    requireHuman(dependencies);
    const fee = readFee(input);
    const requestId = readRequestId(record(input), "prrRequestId");
    await appendFee(dependencies, requestId, fee, committed);
    return finish(dependencies, "fee", true, committed, false);
  } catch (error) {
    return finish(dependencies, "fee", false, committed, false, failureDiagnostic(error));
  }
}

export async function linkRequestEvidence(
  dependencies: RecordedLifecycleDependencies,
  input: unknown
): Promise<PrrLifecycleActionResult> {
  try {
    requireHuman(dependencies);
    const link = readEvidenceLink(input);
    const committed = await appendEvidenceLink(dependencies, link);
    return finish(dependencies, "link-evidence", true, committed, false);
  } catch (error) {
    return rejected(dependencies, "link-evidence", error);
  }
}

export async function recordStatusTransition(
  dependencies: RecordedLifecycleDependencies,
  input: unknown
): Promise<PrrLifecycleActionResult> {
  const committed: string[] = [];
  try {
    requireHuman(dependencies);
    const body = record(input);
    const requestId = readRequestId(body, "prrRequestId");
    const status = readStatus(body.to);
    if (status === "produced" || status === "partiallyProduced" || status === "draft") {
      throw new RecordRejected(unprojectedStatusMessage(status), [
        "record a production link, which projects to awaitingProduction",
        "choose a status the ledger projection assigns"
      ]);
    }
    await requireCreated(dependencies, requestId);
    const response = body.response === undefined ? undefined : readResponse({ ...record(body.response), prrRequestId: requestId }, "response");
    const fee = body.fee === undefined ? undefined : readFee({ ...record(body.fee), prrRequestId: requestId });
    const production = body.production === undefined ? undefined : readEvidenceLink({ ...record(body.production), prrRequestId: requestId });
    assertStatusComposable(status, {
      response: response !== undefined,
      fee: fee !== undefined,
      production: production !== undefined,
      denial: body.denial !== undefined,
      appeal: body.appeal !== undefined,
      closed: body.closed !== undefined
    });
    if (status === "appealed" && body.confirmHumanRecord !== true) {
      throw new RecordRejected("Recording an appeal needs explicit human confirmation.", ["set confirmHumanRecord to true"]);
    }
    if (body.appeal !== undefined) validateAppealFields(body.appeal);
    if (body.closed !== undefined) validateClosureFields(body.closed);
    if (body.denial !== undefined) readDenial(body.denial);
    await requireIngested(dependencies, [
      ...(response?.evidenceIds ?? []),
      ...feeEvidenceIds(fee),
      ...(production?.evidenceIds ?? []),
      ...(denialEvidenceId(body.denial) === undefined ? [] : [denialEvidenceId(body.denial)!])
    ]);
    const steps = orderedSteps(status, {
      sent: status === "sent",
      response: response !== undefined,
      fee: fee !== undefined,
      production: production !== undefined,
      denial: body.denial !== undefined,
      appeal: body.appeal !== undefined,
      closed: body.closed !== undefined
    });
    assertPreviewStatus(await dependencies.ledger.readAll(), requestId, status, steps.map(stepEventType));
    await assertAppendIdentifiers(dependencies, requestId, {
      sent: status === "sent",
      correspondenceIds: plannedCorrespondenceIds(response, fee)
    });
    for (const step of steps) {
      if (step === "sent") committed.push(...(await appendHistoricalSend(dependencies, requestId, body)));
      if (step === "response" && response !== undefined) committed.push(...(await appendResponse(dependencies, response)));
      if (step === "fee" && fee !== undefined) await appendFee(dependencies, requestId, fee, committed);
      if (step === "production" && production !== undefined) committed.push(...(await appendEvidenceLink(dependencies, production)));
      if (step === "denial") committed.push(...(await appendDenial(dependencies, requestId, body.denial)));
      if (step === "appeal") committed.push(...(await appendAppeal(dependencies, requestId, body)));
      if (step === "closed") committed.push(...(await appendClosed(dependencies, requestId, body.closed)));
    }
    const projected = await projectRequest(dependencies, requestId);
    if (projected.status !== status) {
      throw new RecordRejected(`The recorded history projects to ${projected.status}, not ${status}.`, [
        "remove records that change the requested status"
      ]);
    }
    return finish(dependencies, "transition", true, committed, false);
  } catch (error) {
    return finish(dependencies, "transition", false, committed, false, failureDiagnostic(error));
  }
}

export async function draftFeeChallenge(
  dependencies: RecordedLifecycleDependencies,
  input: unknown
): Promise<PrrLifecycleActionResult> {
  try {
    requireHuman(dependencies);
    const requestId = readRequestId(record(input), "prrRequestId");
    const packet = await buildFeeChallengePacket(dependencies, requestId);
    return finish(dependencies, "draft-fee-challenge", true, [], true, undefined, undefined, packet);
  } catch (error) {
    return rejected(dependencies, "draft-fee-challenge", error);
  }
}

export async function draftElectedOfficialEscalation(
  dependencies: RecordedLifecycleDependencies,
  input: unknown
): Promise<PrrLifecycleActionResult> {
  try {
    requireHuman(dependencies);
    const requestId = readRequestId(record(input), "prrRequestId");
    const packet = await buildEscalationPacket(dependencies, requestId);
    return finish(dependencies, "draft-escalation", true, [], true, undefined, undefined, packet);
  } catch (error) {
    return rejected(dependencies, "draft-escalation", error);
  }
}

export async function approveFeeChallenge(
  dependencies: RecordedLifecycleDependencies,
  input: unknown
): Promise<PrrLifecycleActionResult> {
  try {
    requireHuman(dependencies);
    const body = record(input);
    requireConfirmation(body);
    const requestId = readRequestId(body, "prrRequestId");
    const packet = await buildFeeChallengePacket(dependencies, requestId);
    if (body.draftId !== packet.draftId) {
      throw new RecordRejected("The fee-challenge draft changed. Review the current draft before approval.", [
        "draft the fee challenge again",
        "approve that draft"
      ]);
    }
    const projection = await projectRequest(dependencies, requestId);
    if (projection.status === "closed") {
      throw new RecordRejected("Approving a fee challenge does not reopen a closed request.", [
        "leave the closed request closed"
      ]);
    }
    if (projection.feeEstimate?.challenged === true) {
      throw new RecordRejected("This fee estimate already has a recorded challenge.", ["review the request timeline"]);
    }
    const committed = await appendValidated(dependencies, requestId, {
      type: "prr.fee.challenged",
      version: 1,
      streamId: requestId,
      context: await contextFor(dependencies, requestId),
      payload: {
        prrRequestId: requestId,
        feeChallengeId: `fee_challenge_${requestSuffix(requestId)}`,
        amountCents: projection.feeEstimate?.amountCents ?? 0,
        rationale: clip(`Human approved this local fee-challenge draft. It was not sent. ${packet.body}`, 1500),
        approvedBy: dependencies.actor.id,
        citedRules: packet.citations.map(cloneCitedRule)
      }
    });
    return finish(dependencies, "approve-fee-challenge", true, [committed.id], false);
  } catch (error) {
    return rejected(dependencies, "approve-fee-challenge", error);
  }
}

export async function approveElectedOfficialEscalation(
  dependencies: RecordedLifecycleDependencies,
  input: unknown
): Promise<PrrLifecycleActionResult> {
  try {
    requireHuman(dependencies);
    const body = record(input);
    requireConfirmation(body);
    const requestId = readRequestId(body, "prrRequestId");
    const packet = await buildEscalationPacket(dependencies, requestId);
    if (body.draftId !== packet.draftId) {
      throw new RecordRejected("The escalation draft changed. Review the current draft before approval.", [
        "draft the escalation again",
        "approve that draft"
      ]);
    }
    const projection = await projectRequest(dependencies, requestId);
    if (projection.legalEscalation !== undefined) {
      throw new RecordRejected("Legal-escalation confirmation is already recorded for this request.", ["review the request timeline"]);
    }
    const gate = escalationGate(projection, packet, true);
    if (!gate.ready) {
      throw new RecordRejected(`Escalation confirmation is missing ${gate.missing.join(", ")}.`, [
        "record a confirmed deadline or confirmed stalling",
        "link ingested evidence",
        "approve the current draft"
      ]);
    }
    const committed = await appendValidated(dependencies, requestId, {
      type: "prr.legal-escalation.confirmed",
      version: 1,
      streamId: requestId,
      context: await contextFor(dependencies, requestId),
      payload: {
        prrRequestId: requestId,
        confirmedBy: dependencies.actor.id,
        rationale: "Human approved this local elected-official draft. It was not sent.",
        citedRules: packet.citations.map(cloneCitedRule),
        evidenceIds: [...packet.evidenceIds]
      }
    });
    return finish(dependencies, "approve-escalation", true, [committed.id], false);
  } catch (error) {
    return rejected(dependencies, "approve-escalation", error);
  }
}

interface PreparedImport {
  readonly input: SubmittedRow;
  readonly pack: JurisdictionPack;
  readonly steps: HistoryStep[];
  readonly expectedCreationSequence: number;
}

async function validateSubmittedRow(
  dependencies: RecordedLifecycleDependencies,
  row: Record<string, unknown>
): Promise<PreparedImport> {
  requireHuman(dependencies);
  const input = readSubmittedRow(row);
  const existing = await dependencies.ledger.readStream(input.prrRequestId);
  const expectedCreationSequence = existing.length + 1;
  if (existing.some((event) => event.type === "prr.request.created")) {
    throw new RecordRejected(`Request ${input.prrRequestId} is already recorded.`, ["choose a new request id"]);
  }
  if (input.status === "produced" || input.status === "partiallyProduced" || input.status === "draft") {
    throw new RecordRejected(unprojectedStatusMessage(input.status), [
      "import the request as sent",
      "link ingested evidence when production should show as awaitingProduction"
    ]);
  }
  const pack = resolveJurisdictionPack(input.jurisdictionPack);
  assertStatusComposable(input.status, {
    response: input.response !== undefined,
    fee: input.fee !== undefined,
    production: input.production !== undefined,
    denial: input.denial !== undefined,
    appeal: input.appeal !== undefined,
    closed: input.closed !== undefined
  });
  await requireIngested(dependencies, evidenceIdsForSubmitted(input));
  if (input.status === "appealed" && input.confirmHumanRecord !== true) {
    throw new RecordRejected("Recording an appeal needs explicit human confirmation.", ["set confirmHumanRecord to true"]);
  }
  if (input.appeal !== undefined) validateAppealFields(input.appeal);
  if (input.closed !== undefined) validateClosureFields(input.closed);
  const steps = orderedSteps(input.status, {
    sent: true,
    response: input.response !== undefined,
    fee: input.fee !== undefined,
    production: input.production !== undefined,
    denial: input.denial !== undefined,
    appeal: input.appeal !== undefined,
    closed: input.closed !== undefined
  });
  assertPreviewStatus(await dependencies.ledger.readAll(), input.prrRequestId, input.status, [
    "prr.request.created",
    "prr.deadline.confirmed",
    ...steps.map(stepEventType)
  ]);
  await assertAppendIdentifiers(dependencies, input.prrRequestId, {
    sent: true,
    correspondenceIds: plannedCorrespondenceIds(input.response, input.fee)
  });
  await assertImportEvents(dependencies, input, pack, steps);
  return { input, pack, steps, expectedCreationSequence };
}

async function commitSubmittedRow(
  dependencies: RecordedLifecycleDependencies,
  ready: PreparedImport
): Promise<PrrLifecycleRowResult> {
  const { input, pack, steps } = ready;
  const committed: string[] = [];
  try {
    const created = await appendValidated(dependencies, input.prrRequestId, {
      type: "prr.request.created",
      version: 1,
      streamId: input.prrRequestId,
      context: freshContext(dependencies, input.prrRequestId, input.jurisdictionPack),
      payload: {
        prrRequestId: input.prrRequestId,
        jurisdictionPack: { name: input.jurisdictionPack.name, version: input.jurisdictionPack.version },
        agency: cloneContact(input.agency),
        requester: cloneContact(input.requester),
        requestText: input.requestText,
        status: "draft",
        ...(input.agencyKind === undefined ? {} : { agencyKind: input.agencyKind })
      }
    }, ready.expectedCreationSequence);
    committed.push(created.id);
    const deadline = await appendValidated(dependencies, input.prrRequestId, {
      type: "prr.deadline.confirmed",
      version: 1,
      streamId: input.prrRequestId,
      context: causedContext(dependencies, input.prrRequestId, input.jurisdictionPack, created.id),
      payload: {
        prrRequestId: input.prrRequestId,
        deadlineDate: input.statutoryDeadline,
        confirmedBy: dependencies.actor.id,
        rationale: deadlineRationale(pack),
        citedRules: citationsFor(pack, "deadline")
      }
    });
    committed.push(deadline.id);
    for (const step of steps) {
      if (step === "sent") {
        committed.push(...(await appendHistoricalSend(dependencies, input.prrRequestId, { ...input, subject: input.subject })));
      }
      if (step === "response" && input.response !== undefined) {
        committed.push(...(await appendResponse(dependencies, { ...input.response, prrRequestId: input.prrRequestId })));
      }
      if (step === "fee" && input.fee !== undefined) {
        await appendFee(dependencies, input.prrRequestId, input.fee, committed);
      }
      if (step === "production" && input.production !== undefined) {
        committed.push(...(await appendEvidenceLink(dependencies, { ...input.production, prrRequestId: input.prrRequestId })));
      }
      if (step === "denial") committed.push(...(await appendDenial(dependencies, input.prrRequestId, input.denial)));
      if (step === "appeal") committed.push(...(await appendAppeal(dependencies, input.prrRequestId, input)));
      if (step === "closed") committed.push(...(await appendClosed(dependencies, input.prrRequestId, input.closed)));
    }
    const projected = await projectRequest(dependencies, input.prrRequestId);
    if (projected.status !== input.status) {
      throw new RecordRejected(`The recorded history projects to ${projected.status}, not ${input.status}.`, [
        "remove records that change the requested status"
      ]);
    }
    return {
      ok: true,
      prrRequestId: input.prrRequestId,
      projectedStatus: projected.status,
      committedEventIds: committed
    };
  } catch (error) {
    const failure = failureDiagnostic(error);
    return {
      ok: false,
      prrRequestId: input.prrRequestId,
      committedEventIds: committed,
      diagnostic: failure
    };
  }
}

function plannedCorrespondenceIds(response: ResponseInput | undefined, fee: FeeInput | undefined): string[] {
  return [
    ...(response === undefined ? [] : [response.correspondenceId]),
    ...(fee?.correspondence === undefined ? [] : [fee.correspondence.correspondenceId])
  ];
}

async function assertAppendIdentifiers(
  dependencies: RecordedLifecycleDependencies,
  requestId: string,
  plan: { readonly sent: boolean; readonly correspondenceIds: readonly string[] }
): Promise<void> {
  const seen = new Set<string>();
  for (const correspondenceId of plan.correspondenceIds) {
    if (seen.has(correspondenceId)) {
      throw new RecordRejected(`Correspondence ${correspondenceId} is already recorded.`, ["use a new correspondence id"]);
    }
    seen.add(correspondenceId);
  }
  const stream = await dependencies.ledger.readStream(requestId);
  if (plan.sent && stream.some((event) => event.type === "prr.request.sent")) {
    throw new RecordRejected(`Request ${requestId} already has a recorded submission.`, ["review the request timeline"]);
  }
  for (const correspondenceId of plan.correspondenceIds) {
    if (stream.some((event) => event.type === "prr.correspondence.received" && event.payload.correspondenceId === correspondenceId)) {
      throw new RecordRejected(`Correspondence ${correspondenceId} is already recorded.`, ["use a new correspondence id"]);
    }
  }
}

async function assertImportEvents(
  dependencies: RecordedLifecycleDependencies,
  input: SubmittedRow,
  pack: JurisdictionPack,
  steps: readonly HistoryStep[]
): Promise<void> {
  const denial = input.denial === undefined ? undefined : readDenial(input.denial);
  const appeal = input.appeal === undefined ? undefined : record(input.appeal);
  const closed = input.closed === undefined ? undefined : record(input.closed);
  const context = freshContext(dependencies, input.prrRequestId, input.jurisdictionPack);
  const subject = input.subject ?? `Public records request ${input.trackingId}`;
  const bodyHash = await sha256Prefixed(input.requestText);
  const events: unknown[] = [
    {
      type: "prr.request.created",
      version: 1,
      streamId: input.prrRequestId,
      context,
      payload: {
        prrRequestId: input.prrRequestId,
        jurisdictionPack: { name: input.jurisdictionPack.name, version: input.jurisdictionPack.version },
        agency: cloneContact(input.agency),
        requester: cloneContact(input.requester),
        requestText: input.requestText,
        status: "draft",
        ...(input.agencyKind === undefined ? {} : { agencyKind: input.agencyKind })
      }
    },
    {
      type: "prr.deadline.confirmed",
      version: 1,
      streamId: input.prrRequestId,
      context,
      payload: {
        prrRequestId: input.prrRequestId,
        deadlineDate: input.statutoryDeadline,
        confirmedBy: dependencies.actor.id,
        rationale: deadlineRationale(pack),
        citedRules: citationsFor(pack, "deadline")
      }
    }
  ];
  for (const step of steps) {
    if (step === "sent") {
      events.push({
        type: "prr.request.sent",
        version: 1,
        streamId: input.prrRequestId,
        context,
        payload: {
          prrRequestId: input.prrRequestId,
          correspondenceId: `corr_${requestSuffix(input.prrRequestId)}_submitted`,
          provider: input.provider,
          providerMessageId: input.trackingId,
          idempotencyKey: `record_${input.prrRequestId}`,
          subject,
          bodyHash,
          attachmentEvidenceIds: [],
          sentAt: input.submissionDate,
          approvedBy: dependencies.actor.id,
          rawMetadata: { trackingId: input.trackingId, recordKind: "historical-submission" }
        }
      });
    }
    if (step === "response" && input.response !== undefined) events.push(correspondenceDraft(input.prrRequestId, context, input.response));
    if (step === "fee" && input.fee !== undefined) {
      if (input.fee.correspondence !== undefined) events.push(correspondenceDraft(input.prrRequestId, context, input.fee.correspondence));
      const evidenceIds = uniqueIds([
        ...(input.fee.evidenceIds ?? []),
        ...(input.fee.sourceEvidenceId === undefined ? [] : [input.fee.sourceEvidenceId])
      ]);
      events.push({
        type: "prr.fee.estimated",
        version: 1,
        streamId: input.prrRequestId,
        context,
        payload: {
          prrRequestId: input.prrRequestId,
          amountCents: input.fee.amountCents,
          currency: input.fee.currency,
          ...(input.fee.sourceEvidenceId === undefined ? {} : { sourceEvidenceId: input.fee.sourceEvidenceId }),
          ...(input.fee.searchHours === undefined ? {} : { searchHours: input.fee.searchHours }),
          ...(input.fee.reviewHours === undefined ? {} : { reviewHours: input.fee.reviewHours }),
          ...(input.fee.duplicationPages === undefined ? {} : { duplicationPages: input.fee.duplicationPages }),
          ...(input.fee.twoSided === undefined ? {} : { twoSided: input.fee.twoSided }),
          ...(input.fee.certifiedCopies === undefined ? {} : { certifiedCopies: input.fee.certifiedCopies }),
          ...(input.fee.hourlyRateCents === undefined ? {} : { hourlyRateCents: input.fee.hourlyRateCents }),
          ...(input.fee.rateRole === undefined ? {} : { rateRole: input.fee.rateRole }),
          ...(input.fee.format === undefined ? {} : { format: input.fee.format }),
          ...(input.fee.emailsReviewed === undefined ? {} : { emailsReviewed: input.fee.emailsReviewed }),
          ...(input.fee.extensiveUseAsserted === undefined ? {} : { extensiveUseAsserted: input.fee.extensiveUseAsserted }),
          itemized: input.fee.basis === "line-item",
          ...(input.fee.depositCents === undefined ? {} : { depositCents: input.fee.depositCents }),
          ...(input.fee.requesterCategory === undefined ? {} : { requesterCategory: input.fee.requesterCategory }),
          ...(input.fee.recordSensitivity === undefined ? {} : { recordSensitivity: input.fee.recordSensitivity }),
          ...(evidenceIds.length === 0 ? {} : { evidenceIds })
        }
      });
    }
    if (step === "production" && input.production !== undefined) {
      events.push({
        type: "prr.production.received",
        version: 1,
        streamId: input.prrRequestId,
        context,
        payload: {
          prrRequestId: input.prrRequestId,
          productionId: input.production.productionId,
          label: input.production.label,
          receivedAt: input.production.receivedAt,
          evidenceIds: input.production.evidenceIds
        }
      });
    }
    if (step === "denial" && denial !== undefined) {
      events.push({
        type: "prr.denial.recorded",
        version: 1,
        streamId: input.prrRequestId,
        context,
        payload: {
          prrRequestId: input.prrRequestId,
          denialId: denial.denialId,
          receivedAt: denial.receivedAt,
          reason: denial.reason,
          ...(denial.sourceEvidenceId === undefined ? {} : { sourceEvidenceId: denial.sourceEvidenceId })
        }
      });
    }
    if (step === "appeal" && appeal !== undefined) {
      events.push({
        type: "prr.appeal.created",
        version: 1,
        streamId: input.prrRequestId,
        context,
        payload: {
          prrRequestId: input.prrRequestId,
          appealId: readId(appeal.appealId, /^appeal_[a-zA-Z0-9_-]+$/, "appealId"),
          correspondenceId: readId(appeal.correspondenceId, /^corr_[a-zA-Z0-9_-]+$/, "correspondenceId"),
          filedAt: readTimestamp(appeal.filedAt, "filedAt"),
          approvedBy: dependencies.actor.id,
          citedRules: citationsFor(pack, "appeal")
        }
      });
    }
    if (step === "closed" && closed !== undefined) {
      events.push({
        type: "prr.request.closed",
        version: 1,
        streamId: input.prrRequestId,
        context,
        payload: {
          prrRequestId: input.prrRequestId,
          closedAt: readTimestamp(closed.closedAt, "closedAt"),
          closedBy: dependencies.actor.id,
          reason: readClosedReason(closed.reason)
        }
      });
    }
  }
  const start = (await dependencies.ledger.readStream(input.prrRequestId)).length + 1;
  for (const [index, event] of events.entries()) {
    const validation = validateKnowledgeEvent({
      ...(event as Record<string, unknown>),
      id: "evt_prr_lifecycle_check",
      sequence: start + index
    });
    if (!validation.success) {
      throw new RecordRejected(clip(validation.error.issues.map((issue) => issue.message).join(" "), 300), [
        "review the record fields"
      ]);
    }
  }
}

function correspondenceDraft(
  requestId: string,
  context: ReturnType<typeof freshContext>,
  response: ResponseInput
): unknown {
  return {
    type: "prr.correspondence.received",
    version: 1,
    streamId: requestId,
    context,
    payload: {
      prrRequestId: requestId,
      correspondenceId: response.correspondenceId,
      provider: response.provider,
      providerMessageId: response.providerMessageId,
      ...(response.providerThreadId === undefined ? {} : { providerThreadId: response.providerThreadId }),
      subject: response.subject,
      from: cloneContact(response.from),
      receivedAt: response.receivedAt,
      ...(response.bodyHash === undefined ? {} : { bodyHash: response.bodyHash }),
      evidenceIds: response.evidenceIds
    }
  };
}

async function appendHistoricalSend(
  dependencies: RecordedLifecycleDependencies,
  requestId: string,
  input: unknown
): Promise<string[]> {
  const body = record(input);
  const stream = await dependencies.ledger.readStream(requestId);
  if (stream.some((event) => event.type === "prr.request.sent")) {
    throw new RecordRejected(`Request ${requestId} already has a recorded submission.`, ["review the request timeline"]);
  }
  const created = stream.find((event) => event.type === "prr.request.created");
  const provider = readProvider(body.provider);
  const trackingId = readPlainText(body.trackingId, "trackingId");
  const submittedAt = readTimestamp(body.submissionDate ?? body.submittedAt, "submissionDate");
  const subject = readPlainText(body.subject ?? `Public records request ${trackingId}`, "subject");
  const recordedText = created?.type === "prr.request.created" ? created.payload.requestText : undefined;
  const requestText = readPlainText(body.requestText ?? recordedText ?? subject, "requestText");
  const attachmentEvidenceIds = readEvidenceIdList(body.attachmentEvidenceIds, false);
  await requireIngested(dependencies, attachmentEvidenceIds);
  const sent = await appendValidated(dependencies, requestId, {
    type: "prr.request.sent",
    version: 1,
    streamId: requestId,
    context: causedContext(
      dependencies,
      requestId,
      created?.type === "prr.request.created" ? created.payload.jurisdictionPack : { name: "florida-public-records", version: "0.1.0" },
      created?.id
    ),
    payload: {
      prrRequestId: requestId,
      correspondenceId: `corr_${requestSuffix(requestId)}_submitted`,
      provider,
      providerMessageId: trackingId,
      idempotencyKey: `record_${requestId}`,
      subject,
      bodyHash: await sha256Prefixed(requestText),
      attachmentEvidenceIds,
      sentAt: submittedAt,
      approvedBy: dependencies.actor.id,
      rawMetadata: {
        trackingId,
        recordKind: "historical-submission"
      }
    }
  });
  return [sent.id];
}

async function appendResponse(
  dependencies: RecordedLifecycleDependencies,
  response: ResponseInput
): Promise<string[]> {
  await requireCreated(dependencies, response.prrRequestId);
  await requireIngested(dependencies, response.evidenceIds);
  const stream = await dependencies.ledger.readStream(response.prrRequestId);
  if (stream.some((event) => event.type === "prr.correspondence.received" && event.payload.correspondenceId === response.correspondenceId)) {
    throw new RecordRejected(`Correspondence ${response.correspondenceId} is already recorded.`, ["use a new correspondence id"]);
  }
  const created = stream.find((event) => event.type === "prr.request.created");
  const received = await appendValidated(dependencies, response.prrRequestId, {
    type: "prr.correspondence.received",
    version: 1,
    streamId: response.prrRequestId,
    context: causedContext(dependencies, response.prrRequestId, created?.type === "prr.request.created" ? created.payload.jurisdictionPack : undefined, created?.id),
    payload: {
      prrRequestId: response.prrRequestId,
      correspondenceId: response.correspondenceId,
      provider: response.provider,
      providerMessageId: response.providerMessageId,
      ...(response.providerThreadId === undefined ? {} : { providerThreadId: response.providerThreadId }),
      subject: response.subject,
      from: cloneContact(response.from),
      receivedAt: response.receivedAt,
      ...(response.bodyHash === undefined ? {} : { bodyHash: response.bodyHash }),
      evidenceIds: response.evidenceIds
    }
  });
  return [received.id];
}

async function appendFee(
  dependencies: RecordedLifecycleDependencies,
  requestId: string,
  fee: FeeInput,
  committed: string[]
): Promise<void> {
  await requireCreated(dependencies, requestId);
  const evidenceIds = uniqueIds([...(fee.evidenceIds ?? []), ...(fee.sourceEvidenceId === undefined ? [] : [fee.sourceEvidenceId])]);
  await requireIngested(dependencies, [...evidenceIds, ...(fee.correspondence?.evidenceIds ?? [])]);
  if (fee.correspondence !== undefined) {
    committed.push(...(await appendResponse(dependencies, { ...fee.correspondence, prrRequestId: requestId })));
  }
  const created = (await dependencies.ledger.readStream(requestId)).find((event) => event.type === "prr.request.created");
  const estimated = await appendValidated(dependencies, requestId, {
    type: "prr.fee.estimated",
    version: 1,
    streamId: requestId,
    context: causedContext(dependencies, requestId, created?.type === "prr.request.created" ? created.payload.jurisdictionPack : undefined, created?.id),
    payload: {
      prrRequestId: requestId,
      amountCents: fee.amountCents,
      currency: fee.currency,
      ...(fee.sourceEvidenceId === undefined ? {} : { sourceEvidenceId: fee.sourceEvidenceId }),
      ...(fee.searchHours === undefined ? {} : { searchHours: fee.searchHours }),
      ...(fee.reviewHours === undefined ? {} : { reviewHours: fee.reviewHours }),
      ...(fee.duplicationPages === undefined ? {} : { duplicationPages: fee.duplicationPages }),
      ...(fee.twoSided === undefined ? {} : { twoSided: fee.twoSided }),
      ...(fee.certifiedCopies === undefined ? {} : { certifiedCopies: fee.certifiedCopies }),
      ...(fee.hourlyRateCents === undefined ? {} : { hourlyRateCents: fee.hourlyRateCents }),
      ...(fee.rateRole === undefined ? {} : { rateRole: fee.rateRole }),
      ...(fee.format === undefined ? {} : { format: fee.format }),
      ...(fee.emailsReviewed === undefined ? {} : { emailsReviewed: fee.emailsReviewed }),
      ...(fee.extensiveUseAsserted === undefined ? {} : { extensiveUseAsserted: fee.extensiveUseAsserted }),
      itemized: fee.basis === "line-item",
      ...(fee.depositCents === undefined ? {} : { depositCents: fee.depositCents }),
      ...(fee.requesterCategory === undefined ? {} : { requesterCategory: fee.requesterCategory }),
      ...(fee.recordSensitivity === undefined ? {} : { recordSensitivity: fee.recordSensitivity }),
      ...(evidenceIds.length === 0 ? {} : { evidenceIds })
    }
  });
  committed.push(estimated.id);
}

async function appendEvidenceLink(
  dependencies: RecordedLifecycleDependencies,
  link: EvidenceLinkInput
): Promise<string[]> {
  await requireCreated(dependencies, link.prrRequestId);
  await requireIngested(dependencies, link.evidenceIds);
  const created = (await dependencies.ledger.readStream(link.prrRequestId)).find((event) => event.type === "prr.request.created");
  const production = await appendValidated(dependencies, link.prrRequestId, {
    type: "prr.production.received",
    version: 1,
    streamId: link.prrRequestId,
    context: causedContext(dependencies, link.prrRequestId, created?.type === "prr.request.created" ? created.payload.jurisdictionPack : undefined, created?.id),
    payload: {
      prrRequestId: link.prrRequestId,
      productionId: link.productionId,
      label: link.label,
      receivedAt: link.receivedAt,
      evidenceIds: link.evidenceIds
    }
  });
  return [production.id];
}

async function appendDenial(
  dependencies: RecordedLifecycleDependencies,
  requestId: string,
  input: unknown
): Promise<string[]> {
  const parsedDenial = readDenial(input);
  const denialId = parsedDenial.denialId;
  const receivedAt = parsedDenial.receivedAt;
  const reason = parsedDenial.reason;
  const sourceEvidenceId = parsedDenial.sourceEvidenceId;
  if (sourceEvidenceId !== undefined) {
    await requireIngested(dependencies, [sourceEvidenceId]);
  }
  const created = (await dependencies.ledger.readStream(requestId)).find((event) => event.type === "prr.request.created");
  const denial = await appendValidated(dependencies, requestId, {
    type: "prr.denial.recorded",
    version: 1,
    streamId: requestId,
    context: causedContext(dependencies, requestId, created?.type === "prr.request.created" ? created.payload.jurisdictionPack : undefined, created?.id),
    payload: {
      prrRequestId: requestId,
      denialId,
      receivedAt,
      reason,
      ...(sourceEvidenceId === undefined ? {} : { sourceEvidenceId })
    }
  });
  return [denial.id];
}

async function appendAppeal(
  dependencies: RecordedLifecycleDependencies,
  requestId: string,
  input: unknown
): Promise<string[]> {
  const source = record(input);
  if (source.confirmHumanRecord !== true) {
    throw new RecordRejected("Recording an appeal needs explicit human confirmation.", ["set confirmHumanRecord to true"]);
  }
  const body = record(source.appeal);
  const createdEvent = (await dependencies.ledger.readStream(requestId)).find((event) => event.type === "prr.request.created");
  const pack = createdEvent?.type === "prr.request.created" ? resolveJurisdictionPack(createdEvent.payload.jurisdictionPack) : undefined;
  const appeal = await appendValidated(dependencies, requestId, {
    type: "prr.appeal.created",
    version: 1,
    streamId: requestId,
    context: causedContext(dependencies, requestId, createdEvent?.type === "prr.request.created" ? createdEvent.payload.jurisdictionPack : undefined, createdEvent?.id),
    payload: {
      prrRequestId: requestId,
      appealId: readId(body.appealId, /^appeal_[a-zA-Z0-9_-]+$/, "appealId"),
      correspondenceId: readId(body.correspondenceId, /^corr_[a-zA-Z0-9_-]+$/, "correspondenceId"),
      filedAt: readTimestamp(body.filedAt, "filedAt"),
      approvedBy: dependencies.actor.id,
      citedRules: pack === undefined ? [] : citationsFor(pack, "appeal")
    }
  });
  return [appeal.id];
}

async function appendClosed(
  dependencies: RecordedLifecycleDependencies,
  requestId: string,
  input: unknown
): Promise<string[]> {
  const body = record(input);
  const reason = readClosedReason(body.reason);
  const created = (await dependencies.ledger.readStream(requestId)).find((event) => event.type === "prr.request.created");
  const closed = await appendValidated(dependencies, requestId, {
    type: "prr.request.closed",
    version: 1,
    streamId: requestId,
    context: causedContext(dependencies, requestId, created?.type === "prr.request.created" ? created.payload.jurisdictionPack : undefined, created?.id),
    payload: {
      prrRequestId: requestId,
      closedAt: readTimestamp(body.closedAt, "closedAt"),
      closedBy: dependencies.actor.id,
      reason
    }
  });
  return [closed.id];
}

async function buildFeeChallengePacket(
  dependencies: RecordedLifecycleDependencies,
  requestId: string
): Promise<PrrReviewPacket> {
  const events = await dependencies.ledger.readAll();
  const projection = buildPrrProjection(events);
  const request = projection.requests.get(requestId);
  if (request === undefined) {
    throw new RecordRejected(`Request ${requestId} is not recorded.`, ["import or create the request"]);
  }
  if (request.feeEstimate === undefined) {
    throw new RecordRejected("Record a fee estimate before drafting a fee challenge.", ["record the fee estimate"]);
  }
  const evidenceIds = uniqueIds(request.feeEstimate.evidenceIds ?? []);
  if (evidenceIds.length === 0) {
    throw new RecordRejected("Link an ingested quote document before drafting a fee challenge.", ["link the quote evidence"]);
  }
  const pack = resolveJurisdictionPack(request.jurisdictionPack);
  const quote = feeQuoteFromRequest(request, evidenceIds);
  const audit = pack.name === "us-federal-foia" ? auditFoiaFee(quote) : auditFloridaFee(quote);
  const facts = acceptedFacts(events, new Set(evidenceIds));
  const citations = audit.findings.length > 0
    ? audit.findings.map((finding) => citedRule(pack, finding.citation, finding.citation, finding.url))
    : citationsFor(pack, "fee");
  const eventIds = uniqueIds([
    ...projection.timelineForRequest(requestId).filter((entry) => entry.type === "prr.fee.estimated").map((entry) => entry.eventId),
    ...facts.flatMap((fact) => [fact.proposedEventId, fact.acceptedEventId])
  ]);
  const ceiling = audit.justifiedCeilingCents === null ? "not established" : formatDollars(audit.justifiedCeilingCents);
  const body = [
    "Draft fee challenge for human review. It has not been sent.",
    `Custodian of public records, ${request.agency.name}:`,
    `A fee estimate of ${formatDollars(request.feeEstimate.amountCents)} ${request.feeEstimate.currency} is recorded on ${request.prrRequestId}.`,
    `Basis: ${request.feeEstimate.itemized === true ? "line-item" : "statutory or lump-sum"}.`,
    `Audit status: ${audit.status}. Justified ceiling: ${ceiling}.`,
    ...audit.findings.map((finding) => `${finding.citation}: ${finding.explanation}`),
    audit.recommendation,
    factLines(facts),
    "This draft needs explicit human approval before it is recorded. Cestus will not send it."
  ].join("\n\n");
  return packetFor({
    packetKind: "fee-challenge",
    prrRequestId: requestId,
    title: "Fee challenge draft",
    addressee: `Custodian of public records, ${request.agency.name}`,
    body,
    citations,
    evidenceIds,
    acceptedFactIds: facts.map((fact) => fact.assertionId),
    eventIds,
    gate: { ready: false, missing: ["humanApproval"] }
  });
}

async function buildEscalationPacket(
  dependencies: RecordedLifecycleDependencies,
  requestId: string
): Promise<PrrReviewPacket> {
  const events = await dependencies.ledger.readAll();
  const projection = buildPrrProjection(events);
  const request = projection.requests.get(requestId);
  if (request === undefined) {
    throw new RecordRejected(`Request ${requestId} is not recorded.`, ["import or create the request"]);
  }
  if (request.agencyKind === undefined) {
    throw new RecordRejected("Record an agency kind before drafting an elected-official packet.", ["set the agency kind on the request"]);
  }
  const pack = resolveJurisdictionPack(request.jurisdictionPack);
  const federal = pack.name === "us-federal-foia";
  const allowed = federal ? new Set(["federal-agency"]) : floridaAgencyKinds;
  if (!allowed.has(request.agencyKind)) {
    throw new RecordRejected("The agency kind does not match the request regime.", ["choose an agency kind for this jurisdiction"]);
  }
  const evidenceIds = ingestedIds(events, linkedEvidenceIds(events, requestId));
  const facts = acceptedFacts(events, new Set(evidenceIds));
  let corpus: InvestigativeCorpus;
  try {
    corpus = corpusFor(dependencies, request, events, evidenceIds);
  } catch {
    throw new RecordRejected("The request history could not be grounded in ingested evidence.", [
      "link ingested evidence",
      "review the recorded request"
    ]);
  }
  const posture = trackNegotiation(corpus.correspondence, corpus.asOf);
  const memo = federal ? foiaOversight(corpus, posture) : floridaOversight(corpus, posture);
  const office = federal
    ? memo.offices.find((item) => /congressional/i.test(item.office))
    : memo.offices.find((item) => /commission/i.test(item.office))
      ?? memo.offices.find((item) => /congress|committee/i.test(item.office));
  const selectedOffice = office ?? memo.offices[0];
  if (selectedOffice === undefined) {
    throw new RecordRejected("The regime did not provide an oversight office.", ["review the jurisdiction pack"]);
  }
  const citations = citationsFor(pack, federal ? "appeal" : "enforcement");
  const chronology = projection.timelineForRequest(requestId)
    .map((entry) => ({ entry, occurredOn: occurrenceStamp(entry) }))
    .sort((left, right) => left.occurredOn.localeCompare(right.occurredOn) || left.entry.eventId.localeCompare(right.entry.eventId))
    .map((item) => `${item.occurredOn.slice(0, 10)} ${item.entry.type}`)
    .join("\n");
  const body = [
    "Draft elected-official escalation for human review. It has not been sent.",
    selectedOffice.draftOutreach,
    `Office: ${selectedOffice.office}`,
    `Authority: ${selectedOffice.authority}`,
    `Limit: ${selectedOffice.limit}`,
    "Request history:",
    chronology.length === 0 ? "No PRR history is recorded." : chronology,
    factLines(facts),
    "Approval records that this language is appropriate. Cestus will not send it."
  ].join("\n\n");
  const gate = escalationGate(request, { evidenceIds, citations }, false);
  return packetFor({
    packetKind: "elected-official-escalation",
    prrRequestId: requestId,
    title: "Elected-official escalation draft",
    addressee: selectedOffice.office,
    body,
    citations,
    evidenceIds,
    acceptedFactIds: facts.map((fact) => fact.assertionId),
    eventIds: uniqueIds([
      ...projection.timelineForRequest(requestId).map((entry) => entry.eventId),
      ...facts.flatMap((fact) => [fact.proposedEventId, fact.acceptedEventId])
    ]),
    gate
  });
}

function escalationGate(
  request: PrrRequestReadModel,
  packet: { readonly evidenceIds: readonly string[]; readonly citations: readonly CitedRule[] },
  userConfirmedEscalation: boolean
) {
  return evaluateLegalEscalationGate({
    prrRequestId: request.prrRequestId,
    hasConfirmedDeadlineBasis: request.activeDeadline?.source === "confirmed",
    hasUserConfirmedStalling: request.confirmedStalling,
    citedRules: [...packet.citations],
    evidenceIds: [...packet.evidenceIds],
    userConfirmedEscalation
  });
}

async function packetFor(input: Omit<PrrReviewPacket, "draftId" | "status" | "externalEffect" | "approvalRequired" | "sent">): Promise<PrrReviewPacket> {
  const stable = {
    packetKind: input.packetKind,
    prrRequestId: input.prrRequestId,
    title: input.title,
    addressee: input.addressee,
    body: input.body,
    citations: input.citations,
    evidenceIds: [...input.evidenceIds].sort(),
    acceptedFactIds: [...input.acceptedFactIds].sort(),
    eventIds: [...input.eventIds].sort(),
    gate: input.gate
  };
  return {
    ...input,
    draftId: await sha256Prefixed(JSON.stringify(stable)),
    status: "draft-for-human-review",
    externalEffect: "none",
    approvalRequired: true,
    sent: false
  };
}

function corpusFor(
  dependencies: RecordedLifecycleDependencies,
  request: PrrRequestReadModel,
  events: readonly KnowledgeEvent[],
  evidenceIds: readonly string[]
): InvestigativeCorpus {
  const evidence = evidenceIds.flatMap((evidenceId) => {
    const ingested = events.find((event) => event.type === "evidence.ingested" && event.payload.evidenceId === evidenceId);
    if (ingested?.type !== "evidence.ingested") {
      return [];
    }
    const summary = safeLine(ingested.payload.source.label) ?? "Linked evidence document";
      return [{
      evidenceId,
      eventIds: [ingested.id],
      contentHash: ingested.payload.contentHash,
      recordClass: request.feeEstimate?.evidenceIds?.includes(evidenceId) ? "fee-quote" as const : "correspondence" as const,
      summary,
      entities: []
    }];
  });
  const sent = request.latestOutboundCorrespondence;
  const received = request.latestInboundCorrespondence;
  const correspondence = [
    ...(sent === undefined ? [] : [{
      roundId: "round_submitted",
      direction: "outbound" as const,
      occurredOn: sent.occurredAt.slice(0, 10),
      posture: "request" as const,
      summary: safeLine(sent.subject) ?? "Recorded submission",
      evidenceIds: []
    }]),
    ...(received === undefined ? [] : [{
      roundId: "round_response",
      direction: "inbound" as const,
      occurredOn: received.occurredAt.slice(0, 10),
      posture: "acknowledgment" as const,
      summary: safeLine(received.subject) ?? "Recorded agency response",
      evidenceIds: received.evidenceIds.filter((id) => /^ev_[a-zA-Z0-9_-]+$/.test(id)).slice(0, 24)
    }]),
    ...(request.feeEstimate === undefined ? [] : [{
      roundId: "round_fee",
      direction: "inbound" as const,
      occurredOn: dependencies.now.slice(0, 10),
      posture: "fee-quote" as const,
      summary: `Recorded fee estimate ${formatDollars(request.feeEstimate.amountCents)} ${request.feeEstimate.currency}`,
      evidenceIds: (request.feeEstimate.evidenceIds ?? []).slice(0, 24),
      feeCents: request.feeEstimate.amountCents
    }])
  ];
  return investigativeCorpusSchema.parse({
    investigationId: `inv-${request.prrRequestId.replaceAll("_", "-")}`,
    jurisdictionId: request.jurisdictionPack.name,
    prrRequestId: request.prrRequestId,
    agency: {
      name: request.agency.name,
      kind: request.agencyKind ?? "florida-county-department"
    },
    asOf: dependencies.now.slice(0, 10),
    evidence,
    timeline: [],
    contradictions: [],
    graph: [],
    correspondence,
    ...(request.feeEstimate === undefined || (request.feeEstimate.evidenceIds ?? []).length === 0
      ? {}
      : { feeQuote: feeQuoteFromRequest(request, request.feeEstimate.evidenceIds ?? []) })
  });
}

function feeQuoteFromRequest(request: PrrRequestReadModel, evidenceIds: readonly string[]): FeeQuote {
  const fee = request.feeEstimate;
  if (fee === undefined) {
    throw new RecordRejected("Record a fee estimate before drafting a fee challenge.", ["record the fee estimate"]);
  }
  const rateRole = quotedRateRole(fee.rateRole);
  const format = quotedFormat(fee.format);
  return {
    amountCents: fee.amountCents,
    requesterCategory: fee.requesterCategory ?? "other",
    ...(fee.searchHours === undefined ? {} : { claimedSearchHours: fee.searchHours }),
    ...(fee.reviewHours === undefined ? {} : { claimedReviewHours: fee.reviewHours }),
    ...(fee.duplicationPages === undefined ? {} : { claimedDuplicationPages: fee.duplicationPages }),
    ...(fee.twoSided === undefined ? {} : { twoSided: fee.twoSided }),
    ...(fee.certifiedCopies === undefined ? {} : { certifiedCopies: fee.certifiedCopies }),
    ...(fee.hourlyRateCents === undefined ? {} : { hourlyRateCents: fee.hourlyRateCents }),
    ...(rateRole === undefined ? {} : { rateRole }),
    ...(format === undefined ? {} : { format }),
    ...(fee.emailsReviewed === undefined ? {} : { emailsReviewed: fee.emailsReviewed }),
    ...(fee.extensiveUseAsserted === undefined ? {} : { extensiveUseAsserted: fee.extensiveUseAsserted }),
    itemized: fee.itemized === true,
    ...(fee.depositCents === undefined ? {} : { depositCents: fee.depositCents }),
    ...(fee.recordSensitivity === undefined ? {} : { recordSensitivity: fee.recordSensitivity }),
    evidenceIds: evidenceIds.slice(0, 24)
  };
}

function acceptedFacts(events: readonly KnowledgeEvent[], evidenceIds: ReadonlySet<string>): AcceptedFact[] {
  const facts = [...legacyAcceptedFacts(events, evidenceIds), ...knowledgeAcceptedFacts(events, evidenceIds)];
  const seen = new Set<string>();
  return facts.filter((fact) => {
    if (seen.has(fact.assertionId)) return false;
    seen.add(fact.assertionId);
    return true;
  }).sort((left, right) => left.assertionId.localeCompare(right.assertionId));
}

function legacyAcceptedFacts(events: readonly KnowledgeEvent[], evidenceIds: ReadonlySet<string>): AcceptedFact[] {
  const proposed = new Map<string, KnowledgeEvent & { type: "assertion.proposed" }>();
  for (const event of events) {
    if (event.type === "assertion.proposed") {
      proposed.set(event.payload.assertionId, event);
    }
  }
  const facts: AcceptedFact[] = [];
  for (const event of events) {
    if (event.type !== "assertion.accepted") {
      continue;
    }
    const proposal = proposed.get(event.payload.assertionId);
    if (proposal === undefined || !evidenceIds.has(proposal.payload.evidenceId)) {
      continue;
    }
    const predicate = safeLine(proposal.payload.predicate);
    const objectText = safeLine(String(proposal.payload.object));
    if (predicate === undefined || objectText === undefined) {
      continue;
    }
    facts.push({
      assertionId: event.payload.assertionId,
      evidenceId: proposal.payload.evidenceId,
      predicate,
      objectText,
      proposedEventId: proposal.id,
      acceptedEventId: event.id
    });
  }
  return facts;
}

function knowledgeAcceptedFacts(events: readonly KnowledgeEvent[], evidenceIds: ReadonlySet<string>): AcceptedFact[] {
  const graph = buildGraphProjection(events);
  const facts: AcceptedFact[] = [];
  for (const proposal of graph.knowledge.proposals) {
    if (proposal.reviewState !== "accepted") continue;
    const source = acceptedKnowledgeSource(graph, events, proposal.assertionId);
    if (source === undefined || !source.evidence.some((item) => evidenceIds.has(item.evidenceId))) continue;
    const objectText = safeLine(source.safeStatement);
    if (objectText === undefined) continue;
    facts.push({
      assertionId: source.assertionId,
      evidenceId: source.evidenceId,
      predicate: proposal.predicate,
      objectText,
      proposedEventId: source.proposedByEventId,
      acceptedEventId: source.acceptedByEventId
    });
  }
  return facts;
}

function factLines(facts: readonly AcceptedFact[]): string {
  if (facts.length === 0) {
    return "Accepted ledger facts linked to this request: none.";
  }
  return ["Accepted ledger facts:", ...facts.map((fact) => `- ${fact.predicate}: ${fact.objectText} (${fact.evidenceId}, ${fact.acceptedEventId})`)].join("\n");
}

function linkedEvidenceIds(events: readonly KnowledgeEvent[], requestId: string): string[] {
  const ids: string[] = [];
  for (const event of events) {
    if (!eventMentionsRequest(event, requestId)) continue;
    const payload = event.payload as Record<string, unknown>;
    if (event.type === "prr.request.sent") ids.push(...stringList(payload.attachmentEvidenceIds));
    if (event.type === "prr.correspondence.received") ids.push(...stringList(payload.evidenceIds));
    if (event.type === "prr.denial.recorded" && typeof payload.sourceEvidenceId === "string") ids.push(payload.sourceEvidenceId);
    if (event.type === "prr.fee.estimated") {
      ids.push(...stringList(payload.evidenceIds));
      if (typeof payload.sourceEvidenceId === "string") ids.push(payload.sourceEvidenceId);
    }
    if (event.type === "prr.production.received") ids.push(...stringList(payload.evidenceIds));
  }
  return uniqueIds(ids.filter((id) => /^ev_[a-zA-Z0-9_-]+$/.test(id)));
}

function ingestedIds(events: readonly KnowledgeEvent[], evidenceIds: readonly string[]): string[] {
  return evidenceIds.filter((evidenceId) => events.some((event) => event.type === "evidence.ingested" && event.payload.evidenceId === evidenceId));
}

function eventMentionsRequest(event: KnowledgeEvent, requestId: string): boolean {
  return event.streamId === requestId || (typeof event.payload === "object" && event.payload !== null && "prrRequestId" in event.payload && event.payload.prrRequestId === requestId);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function occurrenceStamp(entry: { readonly occurredAt: string; readonly payload: unknown }): string {
  const payload = entry.payload;
  if (typeof payload === "object" && payload !== null) {
    const record = payload as Record<string, unknown>;
    for (const key of ["sentAt", "receivedAt", "filedAt", "closedAt", "detectedAt"]) {
      if (typeof record[key] === "string") return record[key];
    }
  }
  return entry.occurredAt;
}

type HistoryStep = "sent" | "response" | "fee" | "production" | "denial" | "appeal" | "closed";

function orderedSteps(status: PrrStatus, present: Record<HistoryStep, boolean>): HistoryStep[] {
  const sequence: HistoryStep[] = ["sent", "response", "fee", "production", "denial", "appeal", "closed"];
  const terminal = terminalStep(status);
  return [...sequence.filter((step) => present[step] && step !== terminal), terminal];
}

function terminalStep(status: PrrStatus): HistoryStep {
  switch (status) {
    case "acknowledged": return "response";
    case "inNegotiation": return "fee";
    case "awaitingProduction": return "production";
    case "denied": return "denial";
    case "appealed": return "appeal";
    case "closed": return "closed";
    default: return "sent";
  }
}

function assertStatusComposable(status: PrrStatus, present: { response: boolean; fee: boolean; production: boolean; denial: boolean; appeal: boolean; closed: boolean }): void {
  const later = (status === "sent" && (present.response || present.fee || present.production || present.denial || present.appeal || present.closed))
    || (status === "acknowledged" && (present.production || present.denial || present.appeal || present.closed))
    || (status === "inNegotiation" && (present.production || present.denial || present.appeal || present.closed))
    || (status === "awaitingProduction" && (present.denial || present.appeal || present.closed))
    || (status === "denied" && (present.appeal || present.closed))
    || (status === "appealed" && present.closed);
  if (later) {
    throw new RecordRejected(`Those records would not leave the request ${status}.`, [
      "record the later status as its own transition",
      "keep only history that can precede the requested status"
    ]);
  }
  if (status === "acknowledged" && !present.response) {
    throw new RecordRejected("An acknowledged request needs the agency response.", ["add the response correspondence"]);
  }
  if (status === "inNegotiation" && !present.fee) {
    throw new RecordRejected("A negotiation status needs a fee estimate.", ["add the fee estimate"]);
  }
  if (status === "awaitingProduction" && !present.production) {
    throw new RecordRejected("Awaiting production needs linked production evidence.", ["link ingested evidence"]);
  }
  if (status === "denied" && !present.denial) {
    throw new RecordRejected("A denied request needs the denial record.", ["add the denial"]);
  }
  if (status === "appealed" && !present.appeal) {
    throw new RecordRejected("An appealed request needs the appeal record.", ["add the appeal"]);
  }
  if (status === "closed" && !present.closed) {
    throw new RecordRejected("A closed request needs the closure record.", ["add the closure"]);
  }
}

function evidenceIdsForSubmitted(input: SubmittedRow): string[] {
  return uniqueIds([
    ...(input.response?.evidenceIds ?? []),
    ...feeEvidenceIds(input.fee),
    ...(input.production?.evidenceIds ?? []),
    ...(denialEvidenceId(input.denial) === undefined ? [] : [denialEvidenceId(input.denial)!])
  ]);
}

function feeEvidenceIds(fee: FeeInput | undefined): string[] {
  if (fee === undefined) return [];
  return uniqueIds([...(fee.evidenceIds ?? []), ...(fee.sourceEvidenceId === undefined ? [] : [fee.sourceEvidenceId]), ...(fee.correspondence?.evidenceIds ?? [])]);
}

function denialEvidenceId(input: unknown): string | undefined {
  if (input === undefined || input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const source = (input as Record<string, unknown>).sourceEvidenceId;
  return typeof source === "string" ? source : undefined;
}

async function appendValidated<Type extends KnowledgeEvent["type"]>(
  dependencies: RecordedLifecycleDependencies,
  requestId: string,
  event: AppendableKnowledgeEvent<Type>,
  expectedNextSequence?: number
): Promise<KnowledgeEvent> {
  const sequence = expectedNextSequence ?? (await dependencies.ledger.readStream(requestId)).length + 1;
  const validation = validateKnowledgeEvent({
    ...event,
    id: "evt_prr_lifecycle_check",
    sequence
  });
  if (!validation.success) {
    throw new RecordRejected(clip(validation.error.issues.map((issue) => issue.message).join(" "), 300), [
      "review the record fields"
    ]);
  }
  return dependencies.ledger.append(event, { expectedNextSequence: sequence });
}

async function requireCreated(dependencies: RecordedLifecycleDependencies, requestId: string): Promise<void> {
  const stream = await dependencies.ledger.readStream(requestId);
  if (!stream.some((event) => event.type === "prr.request.created")) {
    throw new RecordRejected(`Request ${requestId} is not recorded.`, ["import or create the request"]);
  }
}

async function requireIngested(dependencies: RecordedLifecycleDependencies, evidenceIds: readonly string[]): Promise<void> {
  if (evidenceIds.length === 0) {
    return;
  }
  const events = await dependencies.ledger.readAll();
  const missing = evidenceIds.filter((evidenceId) => !events.some((event) => event.type === "evidence.ingested" && event.payload.evidenceId === evidenceId));
  if (missing.length > 0) {
    throw new RecordRejected("Link only evidence that has already been ingested.", ["ingest the document", "use its evidence id"]);
  }
}

async function projectRequest(dependencies: RecordedLifecycleDependencies, requestId: string): Promise<PrrRequestReadModel> {
  const request = buildPrrProjection(await dependencies.ledger.readAll()).requests.get(requestId);
  if (request === undefined) {
    throw new RecordRejected(`Request ${requestId} is not recorded.`, ["import or create the request"]);
  }
  return request;
}

async function contextFor(dependencies: RecordedLifecycleDependencies, requestId: string) {
  const created = (await dependencies.ledger.readStream(requestId)).find((event) => event.type === "prr.request.created");
  return causedContext(
    dependencies,
    requestId,
    created?.type === "prr.request.created" ? created.payload.jurisdictionPack : undefined,
    created?.id
  );
}

function freshContext(
  dependencies: RecordedLifecycleDependencies,
  requestId: string,
  pack: { readonly name: string; readonly version: string }
) {
  return {
    actor: { id: dependencies.actor.id, kind: "human" as const, label: dependencies.actor.label },
    occurredAt: dependencies.now,
    correlationId: `corr_${requestId}_${dependencies.now.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}`,
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0", [pack.name]: pack.version }
  };
}

function causedContext(
  dependencies: RecordedLifecycleDependencies,
  requestId: string,
  pack: { readonly name: string; readonly version: string } | undefined,
  causationId: string | undefined
) {
  return {
    ...freshContext(dependencies, requestId, pack ?? { name: "florida-public-records", version: "0.1.0" }),
    ...(causationId === undefined ? {} : { causationId })
  };
}

function requireHuman(dependencies: RecordedLifecycleDependencies): void {
  const actor = actorRefSchema.safeParse(dependencies.actor);
  if (!actor.success || actor.data.kind !== "human") {
    throw new RecordRejected("This lifecycle action requires a human actor.", ["record the action as the human operator"]);
  }
  if (!Number.isFinite(Date.parse(dependencies.now))) {
    throw new RecordRejected("The lifecycle clock is not a timestamp.", ["reload the workspace"]);
  }
}

function requireConfirmation(body: Record<string, unknown>): void {
  if (body.confirmApproval !== true) {
    throw new RecordRejected("Approval requires explicit human confirmation.", ["review the draft", "confirm the approval"]);
  }
}

function readImportRows(input: unknown): Record<string, unknown>[] | string {
  const body = record(input);
  if (!Array.isArray(body.requests)) {
    return "Import needs a requests array.";
  }
  if (body.requests.length === 0 || body.requests.length > importLimit) {
    return `Import accepts 1 to ${importLimit} requests.`;
  }
  return body.requests.map((row) => record(row));
}

interface SubmittedRow {
  readonly prrRequestId: string;
  readonly jurisdictionPack: { readonly name: string; readonly version: string };
  readonly agency: ContactRef;
  readonly agencyKind?: string;
  readonly requester: ContactRef;
  readonly requestText: string;
  readonly submissionDate: string;
  readonly statutoryDeadline: string;
  readonly trackingId: string;
  readonly provider: CorrespondenceProvider;
  readonly subject?: string;
  readonly status: PrrStatus;
  readonly response?: ResponseInput;
  readonly fee?: FeeInput;
  readonly production?: EvidenceLinkInput;
  readonly denial?: unknown;
  readonly appeal?: unknown;
  readonly closed?: unknown;
  readonly confirmHumanRecord?: boolean;
}

function readSubmittedRow(row: Record<string, unknown>): SubmittedRow {
  const prrRequestId = readRequestId(row, "prrRequestId");
  const jurisdictionPack = readPack(row.jurisdictionPack);
  resolveJurisdictionPack(jurisdictionPack);
  const status = readStatus(row.status);
  const submitted: SubmittedRow = {
    prrRequestId,
    jurisdictionPack,
    agency: readContact(row.agency, "agency"),
    ...(typeof row.agencyKind === "string" ? { agencyKind: readId(row.agencyKind, /^[a-z][a-z0-9-]{0,80}$/, "agencyKind") } : {}),
    requester: readContact(row.requester, "requester"),
    requestText: readPlainText(row.requestText, "requestText"),
    submissionDate: readTimestamp(row.submissionDate, "submissionDate"),
    statutoryDeadline: readDate(row.statutoryDeadline, "statutoryDeadline"),
    trackingId: readPlainText(row.trackingId, "trackingId"),
    provider: readProvider(row.provider),
    ...(row.subject === undefined ? {} : { subject: readPlainText(row.subject, "subject") }),
    status,
    ...(row.response === undefined ? {} : { response: readResponse({ ...record(row.response), prrRequestId }, "response") }),
    ...(row.fee === undefined ? {} : { fee: readFee({ ...record(row.fee), prrRequestId }) }),
    ...(row.production === undefined ? {} : { production: readEvidenceLink({ ...record(row.production), prrRequestId }) }),
    ...(row.denial === undefined ? {} : { denial: readDenial(row.denial) }),
    ...(row.appeal === undefined ? {} : { appeal: row.appeal }),
    ...(row.closed === undefined ? {} : { closed: row.closed }),
    ...(row.confirmHumanRecord === true ? { confirmHumanRecord: true } : {})
  };
  assertStatusShape(submitted);
  return submitted;
}

function assertStatusShape(row: SubmittedRow): void {
  if (row.status === "acknowledged" && row.response === undefined) {
    throw new RecordRejected("An acknowledged request needs the agency response.", ["add the response correspondence"]);
  }
  if (row.status === "inNegotiation" && row.fee === undefined) {
    throw new RecordRejected("A negotiation status needs a fee estimate.", ["add the fee amount and basis"]);
  }
  if (row.status === "awaitingProduction" && row.production === undefined) {
    throw new RecordRejected("Awaiting production needs linked production evidence.", ["link ingested evidence"]);
  }
  if (row.status === "denied" && row.denial === undefined) {
    throw new RecordRejected("A denied request needs the denial record.", ["add the denial"]);
  }
  if (row.status === "appealed" && row.appeal === undefined) {
    throw new RecordRejected("An appealed request needs the appeal record.", ["add the appeal"]);
  }
  if (row.status === "closed" && row.closed === undefined) {
    throw new RecordRejected("A closed request needs the closure record.", ["add the closure"]);
  }
}

interface ResponseInput {
  readonly prrRequestId: string;
  readonly correspondenceId: string;
  readonly provider: CorrespondenceProvider;
  readonly providerMessageId: string;
  readonly providerThreadId?: string;
  readonly subject: string;
  readonly from: ContactRef;
  readonly receivedAt: string;
  readonly bodyHash?: string;
  readonly evidenceIds: string[];
}

function readResponse(input: unknown, label: string): ResponseInput {
  const body = record(input);
  const evidenceIds = readEvidenceIdList(body.evidenceIds, false);
  return {
    prrRequestId: readRequestId(body, "prrRequestId"),
    correspondenceId: readId(body.correspondenceId, /^corr_[a-zA-Z0-9_-]+$/, `${label}.correspondenceId`),
    provider: readProvider(body.provider),
    providerMessageId: readPlainText(body.providerMessageId, `${label}.providerMessageId`),
    ...(body.providerThreadId === undefined ? {} : { providerThreadId: readPlainText(body.providerThreadId, `${label}.providerThreadId`) }),
    subject: readPlainText(body.subject, `${label}.subject`),
    from: readContact(body.from, `${label}.from`),
    receivedAt: readTimestamp(body.receivedAt, `${label}.receivedAt`),
    ...(body.bodyHash === undefined ? {} : { bodyHash: readId(body.bodyHash, /^sha256:[a-f0-9]{64}$/, `${label}.bodyHash`) }),
    evidenceIds
  };
}

interface FeeInput {
  readonly amountCents: number;
  readonly currency: string;
  readonly basis: "statutory" | "line-item";
  readonly sourceEvidenceId?: string;
  readonly evidenceIds?: string[];
  readonly searchHours?: number;
  readonly reviewHours?: number;
  readonly duplicationPages?: number;
  readonly hourlyRateCents?: number;
  readonly rateRole?: FeeQuote["rateRole"];
  readonly format?: FeeQuote["format"];
  readonly emailsReviewed?: number;
  readonly extensiveUseAsserted?: boolean;
  readonly depositCents?: number;
  readonly twoSided?: boolean;
  readonly certifiedCopies?: number;
  readonly requesterCategory?: FeeQuote["requesterCategory"];
  readonly recordSensitivity?: FeeQuote["recordSensitivity"];
  readonly correspondence?: ResponseInput;
}

function readFee(input: unknown): FeeInput {
  const body = record(input);
  const basis = body.basis === "statutory" || body.basis === "line-item" ? body.basis : undefined;
  if (basis === undefined) {
    throw new RecordRejected("A fee estimate needs a statutory or line-item basis.", ["set basis to statutory or line-item"]);
  }
  const amountCents = readAmount(body);
  const lineItemFields = [body.searchHours, body.reviewHours, body.duplicationPages, body.hourlyRateCents, body.depositCents, body.emailsReviewed];
  if (basis === "line-item" && lineItemFields.every((field) => field === undefined)) {
    throw new RecordRejected("A line-item fee needs hours, pages, a rate, a deposit, or a message count.", ["add the line items"]);
  }
  const requestId = typeof body.prrRequestId === "string" ? body.prrRequestId : "prr_fee";
  return {
    amountCents,
    currency: body.currency === undefined ? "USD" : readId(body.currency, /^[A-Z]{3}$/, "currency"),
    basis,
    ...(body.sourceEvidenceId === undefined ? {} : { sourceEvidenceId: readId(body.sourceEvidenceId, /^ev_[a-zA-Z0-9_-]+$/, "sourceEvidenceId") }),
    ...(body.evidenceIds === undefined ? {} : { evidenceIds: readEvidenceIdList(body.evidenceIds, false) }),
    ...(body.searchHours === undefined ? {} : { searchHours: readNumber(body.searchHours, "searchHours") }),
    ...(body.reviewHours === undefined ? {} : { reviewHours: readNumber(body.reviewHours, "reviewHours") }),
    ...(body.duplicationPages === undefined ? {} : { duplicationPages: readInteger(body.duplicationPages, "duplicationPages") }),
    ...(body.hourlyRateCents === undefined ? {} : { hourlyRateCents: readInteger(body.hourlyRateCents, "hourlyRateCents") }),
    ...(body.rateRole === undefined ? {} : { rateRole: readRateRole(body.rateRole) }),
    ...(body.format === undefined ? {} : { format: readFormat(body.format) }),
    ...(body.emailsReviewed === undefined ? {} : { emailsReviewed: readInteger(body.emailsReviewed, "emailsReviewed") }),
    ...(body.extensiveUseAsserted === undefined ? {} : { extensiveUseAsserted: readBoolean(body.extensiveUseAsserted, "extensiveUseAsserted") }),
    ...(body.depositCents === undefined ? {} : { depositCents: readInteger(body.depositCents, "depositCents") }),
    ...(body.twoSided === undefined ? {} : { twoSided: readBoolean(body.twoSided, "twoSided") }),
    ...(body.certifiedCopies === undefined ? {} : { certifiedCopies: readInteger(body.certifiedCopies, "certifiedCopies") }),
    ...(body.requesterCategory === undefined ? {} : { requesterCategory: readRequesterCategory(body.requesterCategory) }),
    ...(body.recordSensitivity === undefined ? {} : { recordSensitivity: readSensitivity(body.recordSensitivity) }),
    ...(body.correspondence === undefined
      ? {}
      : { correspondence: readResponse({ ...record(body.correspondence), prrRequestId: requestId }, "correspondence") })
  };
}

interface EvidenceLinkInput {
  readonly prrRequestId: string;
  readonly productionId: string;
  readonly label: string;
  readonly receivedAt: string;
  readonly evidenceIds: string[];
}

function readEvidenceLink(input: unknown): EvidenceLinkInput {
  const body = record(input);
  return {
    prrRequestId: readRequestId(body, "prrRequestId"),
    productionId: readId(body.productionId, /^prod_[a-zA-Z0-9_-]+$/, "productionId"),
    label: readPlainText(body.label, "label"),
    receivedAt: readTimestamp(body.receivedAt, "receivedAt"),
    evidenceIds: readEvidenceIdList(body.evidenceIds, true)
  };
}

function readAmount(body: Record<string, unknown>): number {
  if (typeof body.amountCents === "number") {
    return readInteger(body.amountCents, "amountCents");
  }
  if (typeof body.amountDollars === "string") {
    const match = /^(\d{1,12})\.(\d{2})$/.exec(body.amountDollars);
    if (match === null) {
      throw new RecordRejected("amountDollars needs a dollar string with two fraction digits.", ["use a value such as 10.00"]);
    }
    return Number(match[1]) * 100 + Number(match[2]);
  }
  throw new RecordRejected("A fee estimate needs amountCents or amountDollars.", ["provide the dollar amount"]);
}

function readPack(value: unknown): { name: string; version: string } {
  const body = record(value);
  return {
    name: readPlainText(body.name, "jurisdictionPack.name"),
    version: readPlainText(body.version, "jurisdictionPack.version")
  };
}

function readContact(value: unknown, label: string): ContactRef {
  const body = record(value);
  return {
    name: readPlainText(body.name, `${label}.name`),
    ...(body.email === undefined ? {} : { email: readEmail(readPlainText(body.email, `${label}.email`), `${label}.email`) }),
    ...(body.phone === undefined ? {} : { phone: readPhone(readPlainText(body.phone, `${label}.phone`), `${label}.phone`) })
  };
}

function readProvider(value: unknown): CorrespondenceProvider {
  if (typeof value === "string" && providers.has(value as CorrespondenceProvider)) {
    return value as CorrespondenceProvider;
  }
  throw new RecordRejected("Correspondence needs a gmail, imap-smtp, or himalaya provider.", ["choose the recorded correspondence channel"]);
}

function readStatus(value: unknown): PrrStatus {
  if (typeof value === "string" && statuses.has(value as PrrStatus)) {
    return value as PrrStatus;
  }
  throw new RecordRejected("The request status is not a known PRR status.", ["choose a recorded status"]);
}

function readRequestId(body: Record<string, unknown>, field: string): string {
  return readId(body[field], /^prr_[a-zA-Z0-9_-]+$/, field);
}

function readEvidenceIdList(value: unknown, required: boolean): string[] {
  if (value === undefined && !required) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 24 || (required && value.length === 0)) {
    throw new RecordRejected("Evidence links need 1 to 24 ingested evidence ids.", ["ingest the documents", "pass their evidence ids"]);
  }
  return uniqueIds(value.map((item, index) => readId(item, /^ev_[a-zA-Z0-9_-]+$/, `evidenceIds[${index}]`)));
}

function readTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new RecordRejected(`${field} is required.`, [`provide ${field}`]);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return `${value}T16:00:00.000Z`;
  }
  if (!Number.isFinite(Date.parse(value)) || !/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    throw new RecordRejected(`${field} must be a date or timestamp.`, [`review ${field}`]);
  }
  return value;
}

function readDate(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new RecordRejected(`${field} must be a calendar date.`, [`review ${field}`]);
  }
  return value;
}

function readPlainText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 8000) {
    throw new RecordRejected(`${field} must be non-empty text.`, [`review ${field}`]);
  }
  if (credentialShaped.test(value)) {
    throw new RecordRejected(`${field} contains credential-shaped text.`, [`remove credential-shaped text from ${field}`]);
  }
  return value.trim();
}

function readId(value: unknown, pattern: RegExp, field: string): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new RecordRejected(`${field} does not match the ledger id shape.`, [`review ${field}`]);
  }
  return value;
}

function readInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new RecordRejected(`${field} must be a non-negative integer.`, [`review ${field}`]);
  }
  return value;
}

function readNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RecordRejected(`${field} must be a non-negative number.`, [`review ${field}`]);
  }
  return value;
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new RecordRejected(`${field} must be boolean.`, [`review ${field}`]);
  }
  return value;
}

function readEmail(value: string, field: string): string {
  const parsed = z.string().email().safeParse(value);
  if (!parsed.success) {
    throw new RecordRejected(`${field} must be an email address.`, [`review ${field}`]);
  }
  return parsed.data;
}

function readPhone(value: string, field: string): string {
  const parsed = z.string().min(3).safeParse(value);
  if (!parsed.success) {
    throw new RecordRejected(`${field} must be at least 3 characters.`, [`review ${field}`]);
  }
  return parsed.data;
}

interface DenialInput {
  readonly denialId: string;
  readonly receivedAt: string;
  readonly reason: string;
  readonly sourceEvidenceId?: string;
}

function readDenial(input: unknown): DenialInput {
  const body = record(input);
  const sourceEvidenceId = body.sourceEvidenceId === undefined
    ? undefined
    : readId(body.sourceEvidenceId, /^ev_[a-zA-Z0-9_-]+$/, "sourceEvidenceId");
  return {
    denialId: readId(body.denialId, /^denial_[a-zA-Z0-9_-]+$/, "denialId"),
    receivedAt: readTimestamp(body.receivedAt, "receivedAt"),
    reason: readPlainText(body.reason, "reason"),
    ...(sourceEvidenceId === undefined ? {} : { sourceEvidenceId })
  };
}

function validateAppealFields(input: unknown): void {
  const body = record(input);
  readId(body.appealId, /^appeal_[a-zA-Z0-9_-]+$/, "appealId");
  readId(body.correspondenceId, /^corr_[a-zA-Z0-9_-]+$/, "correspondenceId");
  readTimestamp(body.filedAt, "filedAt");
}

function validateClosureFields(input: unknown): void {
  const body = record(input);
  readClosedReason(body.reason);
  readTimestamp(body.closedAt, "closedAt");
}

const stepEventTypeMap = {
  sent: "prr.request.sent",
  response: "prr.correspondence.received",
  fee: "prr.fee.estimated",
  production: "prr.production.received",
  denial: "prr.denial.recorded",
  appeal: "prr.appeal.created",
  closed: "prr.request.closed"
} as const;

function stepEventType(step: HistoryStep): KnowledgeEvent["type"] {
  return stepEventTypeMap[step];
}

function assertPreviewStatus(
  existing: readonly KnowledgeEvent[],
  requestId: string,
  status: PrrStatus,
  types: readonly KnowledgeEvent["type"][]
): void {
  let projected: PrrStatus | undefined = buildPrrProjection(existing).requests.get(requestId)?.status;
  for (const type of types) projected = statusAfter(projected, type);
  if (projected !== status) {
    throw new RecordRejected(`The recorded history projects to ${projected ?? "nothing"}, not ${status}.`, [
      "remove records that change the requested status"
    ]);
  }
}

function statusAfter(current: PrrStatus | undefined, type: KnowledgeEvent["type"]): PrrStatus | undefined {
  switch (type) {
    case "prr.request.created":
    case "prr.deadline.confirmed":
      return current ?? "draft";
    case "prr.request.sent":
      return "sent";
    case "prr.correspondence.received":
      return "acknowledged";
    case "prr.fee.estimated":
    case "prr.fee.challenged":
    case "prr.scope.narrowing.proposed":
    case "prr.scope.narrowing.accepted":
      return "inNegotiation";
    case "prr.production.received":
      return "awaitingProduction";
    case "prr.denial.recorded":
      return "denied";
    case "prr.appeal.created":
      return "appealed";
    case "prr.request.closed":
      return "closed";
    default:
      return current;
  }
}

function readClosedReason(value: unknown): "fulfilled" | "withdrawn" | "abandoned" | "denied-final" | "merged" {
  if (typeof value === "string" && closedReasons.has(value)) {
    return value as "fulfilled" | "withdrawn" | "abandoned" | "denied-final" | "merged";
  }
  throw new RecordRejected("A closed request needs a closed reason.", ["choose fulfilled, withdrawn, abandoned, denied-final, or merged"]);
}

function quotedRateRole(value: string | undefined): FeeQuote["rateRole"] {
  return value === "general-counsel" || value === "attorney" || value === "clerical" || value === "it" || value === "lowest-paid-capable" || value === "unspecified"
    ? value
    : undefined;
}

function quotedFormat(value: string | undefined): FeeQuote["format"] {
  return value === "native-electronic" || value === "paper-print" || value === "pdf-review" || value === "email-body-review" || value === "email-header-log" || value === "unspecified"
    ? value
    : undefined;
}

function readRateRole(value: unknown): NonNullable<FeeQuote["rateRole"]> {
  const roles = new Set(["general-counsel", "attorney", "clerical", "it", "lowest-paid-capable", "unspecified"]);
  if (typeof value === "string" && roles.has(value)) {
    return value as NonNullable<FeeQuote["rateRole"]>;
  }
  throw new RecordRejected("rateRole is not a known fee role.", ["review rateRole"]);
}

function readFormat(value: unknown): NonNullable<FeeQuote["format"]> {
  const formats = new Set(["native-electronic", "paper-print", "pdf-review", "email-body-review", "email-header-log", "unspecified"]);
  if (typeof value === "string" && formats.has(value)) {
    return value as NonNullable<FeeQuote["format"]>;
  }
  throw new RecordRejected("format is not a known fee format.", ["review format"]);
}

function readRequesterCategory(value: unknown): FeeQuote["requesterCategory"] {
  const categories = new Set(["news-media", "educational-or-scientific", "commercial", "other"]);
  if (typeof value === "string" && categories.has(value)) {
    return value as FeeQuote["requesterCategory"];
  }
  throw new RecordRejected("requesterCategory is not a known category.", ["review requesterCategory"]);
}

function readSensitivity(value: unknown): NonNullable<FeeQuote["recordSensitivity"]> {
  const values = new Set(["structured-low-exemption", "unstructured-high-exemption", "unknown"]);
  if (typeof value === "string" && values.has(value)) {
    return value as NonNullable<FeeQuote["recordSensitivity"]>;
  }
  throw new RecordRejected("recordSensitivity is not a known value.", ["review recordSensitivity"]);
}

function citationsFor(pack: JurisdictionPack, kind: JurisdictionPack["rules"][number]["kind"]): CitedRule[] {
  const rule = pack.rules.find((candidate) => candidate.kind === kind) ?? pack.rules[0];
  if (rule === undefined) {
    throw new RecordRejected("The jurisdiction pack has no citations.", ["choose a supported jurisdiction pack"]);
  }
  return rule.citations.map((citation) => citedRule(pack, citation.label, citation.citation, citation.url));
}

function citedRule(pack: { name: string; version: string }, label: string, citation: string, url: string | undefined): CitedRule {
  return {
    jurisdictionPack: { name: pack.name, version: pack.version },
    label,
    citation,
    ...(url === undefined ? {} : { url })
  };
}

function cloneCitedRule(rule: CitedRule): CitedRule {
  return {
    jurisdictionPack: { name: rule.jurisdictionPack.name, version: rule.jurisdictionPack.version },
    label: rule.label,
    citation: rule.citation,
    ...(rule.url === undefined ? {} : { url: rule.url })
  };
}

function deadlineRationale(pack: JurisdictionPack): string {
  return pack.name === "us-federal-foia"
    ? "Human recorded the statutory determination deadline for this submitted request."
    : "Human recorded the review date carried on this submitted request. Chapter 119 does not set one universal response-day deadline.";
}

function unprojectedStatusMessage(status: string): string {
  return `The projection does not assign ${status}. A production link projects to awaitingProduction.`;
}

function cloneContact(contact: ContactRef): ContactRef {
  return {
    name: contact.name,
    ...(contact.email === undefined ? {} : { email: contact.email }),
    ...(contact.phone === undefined ? {} : { phone: contact.phone })
  };
}

function requestSuffix(requestId: string): string {
  return requestId.replace(/^prr_/, "");
}

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

function formatDollars(cents: number): string {
  const whole = Math.trunc(cents / 100);
  const fraction = Math.abs(cents % 100);
  return `${whole}.${String(fraction).padStart(2, "0")}`;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function safeLine(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || credentialShaped.test(trimmed)) {
    return undefined;
  }
  return trimmed.slice(0, 500);
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new RecordRejected("The lifecycle body must be an object.", ["review the request body"]);
  }
  return value as Record<string, unknown>;
}

function diagnostic(message: string, repair: readonly string[]): PrrLifecycleDiagnostic {
  return { message, allowedRepairActions: repair };
}

function failureDiagnostic(error: unknown): PrrLifecycleDiagnostic {
  if (error instanceof RecordRejected) {
    return diagnostic(error.message, error.repair);
  }
  const message = error instanceof Error ? error.message : "";
  if (message.length === 0 || credentialShaped.test(message) || /sqlite|enoent/i.test(message)) {
    return diagnostic("The lifecycle record could not be saved.", ["reload the workspace", "review the record fields"]);
  }
  return diagnostic(clip(message, 300), ["reload the workspace", "review the record fields"]);
}

async function finish(
  dependencies: RecordedLifecycleDependencies,
  action: string,
  ok: boolean,
  committedEventIds: readonly string[],
  approvalRequired: boolean,
  failure?: PrrLifecycleDiagnostic,
  results?: readonly PrrLifecycleRowResult[],
  packet?: PrrReviewPacket
): Promise<PrrLifecycleActionResult> {
  const projectedStatus = results?.length === 1 ? results[0]?.projectedStatus : undefined;
  return {
    ok,
    action,
    externalEffect: "none",
    autonomousSend: false,
    approvalRequired,
    committedEventIds,
    workspace: buildPrrWorkspaceDto(buildPrrProjection(await dependencies.ledger.readAll()), { now: dependencies.now }),
    ...(projectedStatus === undefined ? {} : { projectedStatus }),
    ...(packet === undefined ? {} : { packet }),
    ...(results === undefined ? {} : { results }),
    ...(failure === undefined ? {} : { diagnostic: failure })
  };
}

async function rejected(
  dependencies: RecordedLifecycleDependencies,
  action: string,
  error: unknown
): Promise<PrrLifecycleActionResult> {
  return finish(dependencies, action, false, [], action.startsWith("draft-"), failureDiagnostic(error));
}

async function sha256Prefixed(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `sha256:${hex}`;
}
