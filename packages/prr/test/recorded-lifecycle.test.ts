import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import type { AppendableKnowledgeEvent } from "../../ontology/src/contracts.js";
import { investigationVocabulary } from "../../ontology/src/knowledge-contracts.js";
import { PrrEvidenceBridge } from "../src/evidence-bridge.js";
import {
  approveElectedOfficialEscalation,
  approveFeeChallenge,
  draftElectedOfficialEscalation,
  draftFeeChallenge,
  importSubmittedRequests,
  linkRequestEvidence,
  recordAgencyResponse,
  recordFeeEstimate,
  recordStatusTransition,
  type RecordedLifecycleDependencies
} from "../src/recorded-lifecycle.js";
import { createPrrRuntime } from "../src/runtime.js";

const actor = { id: "actor_investigator", kind: "human" as const, label: "Investigator" };
const now = "2026-07-03T12:00:00.000Z";
const florida = { name: "florida-public-records", version: "0.1.0" };

function dependencies(ledger: InMemoryEventLedger): RecordedLifecycleDependencies {
  return { ledger, actor, now };
}

function submittedRequest(prrRequestId = "prr_i4_pinellas", status = "sent") {
  return {
    prrRequestId,
    jurisdictionPack: florida,
    agency: { name: "Pinellas County Sheriff", email: "records@example.gov" },
    agencyKind: "florida-sheriff",
    requester: { name: "Avery Investigator", email: "avery@example.org" },
    requestText: "Detention transportation invoices for February through May 2026.",
    submissionDate: "2026-05-04",
    statutoryDeadline: "2026-05-14",
    trackingId: "PC-2026-0512",
    provider: "himalaya",
    status
  };
}

describe("recorded PRR lifecycle", () => {
  it("records a submitted request without sending it", async () => {
    const ledger = new InMemoryEventLedger();
    const runtime = createPrrRuntime({ ledger, actor, now });

    const result = await runtime.importSubmittedRequests({ requests: [submittedRequest()] });

    expect(result.ok).toBe(true);
    expect(result.externalEffect).toBe("none");
    expect(result.autonomousSend).toBe(false);
    expect(result.projectedStatus).toBe("sent");
    const events = await ledger.readAll();
    expect(events.map((event) => event.type)).toEqual([
      "prr.request.created",
      "prr.deadline.confirmed",
      "prr.request.sent"
    ]);
    const sent = events.find((event) => event.type === "prr.request.sent");
    expect(sent?.type === "prr.request.sent" ? sent.payload.rawMetadata.trackingId : undefined).toBe("PC-2026-0512");
    expect(sent?.type === "prr.request.sent" ? sent.payload.sentAt : undefined).toBe("2026-05-04T16:00:00.000Z");
    expect(result.workspace.cards.find((card) => card.prrRequestId === "prr_i4_pinellas")).toMatchObject({
      agencyName: "Pinellas County Sheriff",
      status: "sent",
      deadlineDate: "2026-05-14"
    });
  });

  it("bulk-imports two submitted requests and rejects a status the projection cannot assign", async () => {
    const ledger = new InMemoryEventLedger();
    const imported = await importSubmittedRequests(dependencies(ledger), {
      requests: [
        submittedRequest("prr_i4_pinellas"),
        submittedRequest("prr_i4_hillsborough")
      ]
    });
    expect(imported.ok).toBe(true);
    expect(imported.workspace.cards.map((card) => card.prrRequestId).sort()).toEqual([
      "prr_i4_hillsborough",
      "prr_i4_pinellas"
    ]);

    const before = (await ledger.readAll()).length;
    const produced = await importSubmittedRequests(dependencies(ledger), {
      requests: [submittedRequest("prr_i4_produced", "produced")]
    });
    expect(produced.ok).toBe(false);
    expect(produced.diagnostic?.message).toContain("awaitingProduction");
    expect(await ledger.readAll()).toHaveLength(before);
  });

  it("records a response, a statutory fee amount, and a link to ingested evidence", async () => {
    const ledger = new InMemoryEventLedger();
    const evidenceId = await ingestQuote(ledger);
    await importSubmittedRequests(dependencies(ledger), { requests: [submittedRequest()] });

    const response = await recordAgencyResponse(dependencies(ledger), {
      prrRequestId: "prr_i4_pinellas",
      correspondenceId: "corr_pinellas_ack",
      provider: "himalaya",
      providerMessageId: "PC-2026-0512-ack",
      subject: "Request received",
      from: { name: "Pinellas County Sheriff" },
      receivedAt: "2026-05-06T15:00:00.000Z",
      evidenceIds: [evidenceId]
    });
    expect(response.workspace.requestDetails[0]?.status).toBe("acknowledged");

    const fee = await recordFeeEstimate(dependencies(ledger), {
      prrRequestId: "prr_i4_pinellas",
      amountDollars: "646430.72",
      basis: "statutory",
      currency: "USD",
      sourceEvidenceId: evidenceId,
      evidenceIds: [evidenceId]
    });
    expect(fee.ok).toBe(true);
    expect(fee.workspace.requestDetails.find((detail) => detail.prrRequestId === "prr_i4_pinellas")?.feeEstimate).toMatchObject({
      amountCents: 64643072,
      currency: "USD",
      itemized: false
    });
    await importSubmittedRequests(dependencies(ledger), { requests: [submittedRequest("prr_i4_line")] });
    const lineItem = await recordFeeEstimate(dependencies(ledger), {
      prrRequestId: "prr_i4_line",
      amountCents: 15000,
      basis: "line-item",
      searchHours: 2,
      hourlyRateCents: 2500,
      rateRole: "clerical",
      evidenceIds: [evidenceId]
    });
    expect(lineItem.workspace.requestDetails.find((detail) => detail.prrRequestId === "prr_i4_line")?.feeEstimate).toMatchObject({
      amountCents: 15000,
      itemized: true,
      searchHours: 2,
      hourlyRateCents: 2500
    });

    const missing = await linkRequestEvidence(dependencies(ledger), {
      prrRequestId: "prr_i4_pinellas",
      productionId: "prod_missing",
      label: "Missing production",
      receivedAt: "2026-06-01T15:00:00.000Z",
      evidenceIds: ["ev_not_ingested"]
    });
    expect(missing.ok).toBe(false);

    const linked = await linkRequestEvidence(dependencies(ledger), {
      prrRequestId: "prr_i4_pinellas",
      productionId: "prod_pinellas_quote",
      label: "Quote packet",
      receivedAt: "2026-06-01T15:00:00.000Z",
      evidenceIds: [evidenceId]
    });
    expect(linked.ok).toBe(true);
    expect(linked.workspace.cards.find((card) => card.prrRequestId === "prr_i4_pinellas")?.status).toBe("awaitingProduction");
    expect(await ledger.readAll()).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "prr.followup.sent" })
    ]));
  });

  it("keeps fee-challenge and commissioner packets local until explicit approval", async () => {
    const ledger = new InMemoryEventLedger();
    const evidenceId = await ingestQuote(ledger);
    await importSubmittedRequests(dependencies(ledger), { requests: [submittedRequest()] });
    await recordFeeEstimate(dependencies(ledger), {
      prrRequestId: "prr_i4_pinellas",
      amountDollars: "646430.72",
      basis: "statutory",
      evidenceIds: [evidenceId]
    });
    const proposed = await ledger.append({
      type: "assertion.proposed",
      version: 1,
      streamId: "assertion_as_quote_amount",
      context: context(),
      payload: {
        assertionId: "as_quote_amount",
        evidenceId,
        predicate: "fee.amount",
        object: "646430.72",
        confidence: 1,
        reviewState: "proposed"
      }
    });
    await ledger.append({
      type: "assertion.accepted",
      version: 1,
      streamId: "assertion_as_quote_amount",
      context: { ...context(), causationId: proposed.id },
      payload: {
        assertionId: "as_quote_amount",
        acceptedBy: actor.id,
        rationale: "The quote document states this amount."
      }
    });
    await ledger.append({
      type: "assertion.proposed",
      version: 1,
      streamId: "assertion_as_unreviewed_note",
      context: context(),
      payload: {
        assertionId: "as_unreviewed_note",
        evidenceId,
        predicate: "fee.note",
        object: "not accepted",
        confidence: 0.2,
        reviewState: "proposed"
      }
    });

    const draft = await draftFeeChallenge(dependencies(ledger), { prrRequestId: "prr_i4_pinellas" });
    expect(draft.packet).toMatchObject({
      packetKind: "fee-challenge",
      status: "draft-for-human-review",
      externalEffect: "none",
      sent: false,
      approvalRequired: true
    });
    expect(draft.packet?.acceptedFactIds).toEqual(["as_quote_amount"]);
    expect(draft.packet?.body).toContain("646430.72");
    expect(draft.packet?.body).toContain("has not been sent");

    const unconfirmed = await approveFeeChallenge(dependencies(ledger), {
      prrRequestId: "prr_i4_pinellas",
      draftId: draft.packet?.draftId,
      confirmApproval: false
    });
    expect(unconfirmed.ok).toBe(false);
    expect((await ledger.readAll()).some((event) => event.type === "prr.fee.challenged")).toBe(false);

    const approved = await approveFeeChallenge(dependencies(ledger), {
      prrRequestId: "prr_i4_pinellas",
      draftId: draft.packet?.draftId,
      confirmApproval: true
    });
    expect(approved.ok).toBe(true);
    expect((await ledger.readAll()).some((event) => event.type === "prr.fee.challenged")).toBe(true);

    const escalation = await draftElectedOfficialEscalation(dependencies(ledger), { prrRequestId: "prr_i4_pinellas" });
    expect(escalation.packet?.body).toContain("Board of county commissioners");
    expect(escalation.packet?.sent).toBe(false);
    expect(escalation.packet?.externalEffect).toBe("none");
    expect((await ledger.readAll()).some((event) => event.type === "prr.legal-escalation.confirmed")).toBe(false);

    const stale = await approveElectedOfficialEscalation(dependencies(ledger), {
      prrRequestId: "prr_i4_pinellas",
      draftId: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      confirmApproval: true
    });
    expect(stale.ok).toBe(false);
    expect((await ledger.readAll()).some((event) => event.type === "prr.legal-escalation.confirmed")).toBe(false);

    const confirmed = await approveElectedOfficialEscalation(dependencies(ledger), {
      prrRequestId: "prr_i4_pinellas",
      draftId: escalation.packet?.draftId,
      confirmApproval: true
    });
    expect(confirmed.ok).toBe(true);
    const types = (await ledger.readAll()).map((event) => event.type);
    expect(types).toContain("prr.legal-escalation.confirmed");
    expect(types).not.toContain("prr.followup.sent");
  });

  it("rejects an import before any ledger write and accepts the corrected retry", async () => {
    const ledger = new InMemoryEventLedger();
    const rejected = await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_retry"),
        status: "awaitingProduction",
        production: {
          productionId: "prod_retry",
          label: "Production",
          receivedAt: "2026-06-01T15:00:00.000Z",
          evidenceIds: ["ev_missing_quote"]
        }
      }]
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.committedEventIds).toEqual([]);
    expect(await ledger.readAll()).toHaveLength(0);

    const evidenceId = await ingestQuote(ledger, "ev_retry_quote", "prr_i4_retry");
    const retried = await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_retry"),
        status: "awaitingProduction",
        production: {
          productionId: "prod_retry",
          label: "Production",
          receivedAt: "2026-06-01T15:00:00.000Z",
          evidenceIds: [evidenceId]
        }
      }]
    });
    expect(retried.ok).toBe(true);
    expect(retried.projectedStatus).toBe("awaitingProduction");

    const beforeFee = (await ledger.readAll()).length;
    const fee = await recordFeeEstimate(dependencies(ledger), {
      prrRequestId: "prr_i4_retry",
      amountCents: 100,
      basis: "statutory",
      currency: "USD",
      evidenceIds: ["ev_still_missing"],
      correspondence: {
        correspondenceId: "corr_fee_missing",
        provider: "himalaya",
        providerMessageId: "fee-missing",
        subject: "Quote",
        from: { name: "Clerk" },
        receivedAt: "2026-06-02T15:00:00.000Z",
        evidenceIds: ["ev_still_missing"]
      }
    });
    expect(fee.ok).toBe(false);
    expect(fee.committedEventIds).toEqual([]);
    expect(await ledger.readAll()).toHaveLength(beforeFee);
  });

  it("keeps an acknowledgement acknowledged when a fee quote is recorded with the reply", async () => {
    const ledger = new InMemoryEventLedger();
    const imported = await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_ack", "acknowledged"),
        submissionDate: "2026-03-02",
        response: {
          correspondenceId: "corr_ack",
          provider: "himalaya",
          providerMessageId: "ack-1",
          subject: "Request received",
          from: { name: "Records clerk" },
          receivedAt: "2026-03-19T15:00:00.000Z"
        },
        fee: { amountCents: 5000, basis: "statutory", currency: "USD" }
      }]
    });
    expect(imported.ok).toBe(true);
    expect(imported.projectedStatus).toBe("acknowledged");
    expect(imported.workspace.requestDetails[0]?.feeEstimate?.amountCents).toBe(5000);
    const draft = await draftElectedOfficialEscalation(dependencies(ledger), { prrRequestId: "prr_i4_ack" });
    expect(draft.packet?.body).toContain("2026-03-02 prr.request.sent");
    expect(draft.packet?.body).toContain("2026-03-19 prr.correspondence.received");
    expect(draft.packet?.body.indexOf("2026-03-02 prr.request.sent")).toBeLessThan(
      draft.packet?.body.indexOf("2026-03-19 prr.correspondence.received") ?? 0
    );
    expect(draft.packet?.body).not.toContain("2026-07-03 prr.request.sent");
  });

  it("does not reopen a closed request when a local fee challenge is approved", async () => {
    const ledger = new InMemoryEventLedger();
    const evidenceId = await ingestQuote(ledger);
    await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_closed"),
        status: "closed",
        fee: { amountCents: 1000, basis: "statutory", currency: "USD", evidenceIds: [evidenceId] },
        closed: { closedAt: "2026-06-02T12:00:00.000Z", reason: "withdrawn" }
      }]
    });
    const draft = await draftFeeChallenge(dependencies(ledger), { prrRequestId: "prr_i4_closed" });
    const approved = await approveFeeChallenge(dependencies(ledger), {
      prrRequestId: "prr_i4_closed",
      draftId: draft.packet?.draftId,
      confirmApproval: true
    });
    expect(approved.ok).toBe(false);
    expect(approved.committedEventIds).toEqual([]);
    expect((await ledger.readAll()).some((event) => event.type === "prr.fee.challenged")).toBe(false);
    expect((await draftFeeChallenge(dependencies(ledger), { prrRequestId: "prr_i4_closed" })).workspace.cards
      .find((card) => card.prrRequestId === "prr_i4_closed")?.status).toBe("closed");
  });

  it("grounds drafts in accepted knowledge facts and denial evidence", async () => {
    const ledger = new InMemoryEventLedger();
    const evidenceId = await ingestQuote(ledger);
    await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_denied", "denied"),
        denial: {
          denialId: "denial_pinellas",
          receivedAt: "2026-05-20T15:00:00.000Z",
          reason: "The custodian denied the request.",
          sourceEvidenceId: evidenceId
        }
      }]
    });
    await ledger.append({
      type: "knowledge.schema.recorded",
      version: 2,
      streamId: "knowledge_schema",
      context: context(),
      payload: investigationVocabulary
    });
    const proposed = await ledger.append({
      type: "knowledge.proposed",
      version: 2,
      streamId: "knowledge",
      context: context(),
      payload: {
        assertionId: "as_knowledge_amount",
        workspaceId: "ws_test",
        kind: "fact",
        predicate: "amount",
        value: { type: "number", value: 646430.72 },
        evidence: [{
          workspaceId: "ws_test",
          evidenceId,
          sourceContentHash: `sha256:${"a".repeat(64)}`,
          extractionId: "ext_quote",
          extractionContentHash: `sha256:${"b".repeat(64)}`,
          locator: { kind: "text", block: 1, start: 0, end: 12 },
          provenanceEventIds: ["evt_quote"],
          quote: "646430.72",
          passageIndex: 0
        }],
        schemaId: "investigation.v1",
        provenance: { kind: "manual" }
      }
    });
    await ledger.append({
      type: "knowledge.reviewed",
      version: 2,
      streamId: "knowledge",
      context: context(),
      payload: {
        assertionId: "as_knowledge_amount",
        proposalEventId: proposed.id,
        action: "accept",
        rationale: "The quote states this amount.",
        decisionId: "decision_quote"
      }
    });
    const escalation = await draftElectedOfficialEscalation(dependencies(ledger), { prrRequestId: "prr_i4_denied" });
    expect(escalation.packet?.acceptedFactIds).toContain("as_knowledge_amount");
    expect(escalation.packet?.evidenceIds).toContain(evidenceId);
    const approved = await approveElectedOfficialEscalation(dependencies(ledger), {
      prrRequestId: "prr_i4_denied",
      draftId: escalation.packet?.draftId,
      confirmApproval: true
    });
    expect(approved.ok).toBe(true);
  });

  it("addresses a federal elected-official draft to the congressional role", async () => {
    const ledger = new InMemoryEventLedger();
    await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_ftc"),
        jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" },
        agency: { name: "Federal Trade Commission", email: "foia@example.gov" },
        agencyKind: "federal-agency"
      }]
    });
    const draft = await draftElectedOfficialEscalation(dependencies(ledger), { prrRequestId: "prr_i4_ftc" });
    expect(draft.packet?.addressee).toBe("Congressional committee of jurisdiction");
    expect(draft.packet?.addressee).not.toMatch(/FOIA officer/);
  });

  it("rejects an unconfirmed appeal import before any ledger write and accepts the corrected retry", async () => {
    const ledger = new InMemoryEventLedger();
    const appeal = {
      appealId: "appeal_pinellas",
      correspondenceId: "corr_appeal",
      filedAt: "2026-06-01T12:00:00.000Z"
    };
    const rejected = await importSubmittedRequests(dependencies(ledger), {
      requests: [{ ...submittedRequest("prr_i4_appeal"), status: "appealed", appeal }]
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.committedEventIds).toEqual([]);
    expect(await ledger.readAll()).toHaveLength(0);

    const retried = await importSubmittedRequests(dependencies(ledger), {
      requests: [{ ...submittedRequest("prr_i4_appeal"), status: "appealed", appeal, confirmHumanRecord: true }]
    });
    expect(retried.ok).toBe(true);
    expect(retried.projectedStatus).toBe("appealed");
  });

  it("rejects a denied import with a malformed denial id before any append and accepts the corrected retry", async () => {
    const ledger = new InMemoryEventLedger();
    const denial = {
      receivedAt: "2026-05-20T15:00:00.000Z",
      reason: "The custodian denied the request."
    };
    const rejected = await importSubmittedRequests(dependencies(ledger), {
      requests: [{ ...submittedRequest("prr_i4_bad_denial", "denied"), denial: { ...denial, denialId: "not-a-denial" } }]
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.committedEventIds).toEqual([]);
    expect(await ledger.readAll()).toHaveLength(0);

    const retried = await importSubmittedRequests(dependencies(ledger), {
      requests: [{ ...submittedRequest("prr_i4_bad_denial", "denied"), denial: { ...denial, denialId: "denial_pinellas" } }]
    });
    expect(retried.ok).toBe(true);
    expect(retried.projectedStatus).toBe("denied");
  });

  it("rejects an acknowledgement whose reply phone is shorter than 3 characters before any append", async () => {
    const ledger = new InMemoryEventLedger();
    const response = {
      correspondenceId: "corr_short_phone",
      provider: "himalaya",
      providerMessageId: "short-phone",
      subject: "Request received",
      from: { name: "Records clerk", phone: "12" },
      receivedAt: "2026-03-19T15:00:00.000Z"
    };
    const rejected = await importSubmittedRequests(dependencies(ledger), {
      requests: [{ ...submittedRequest("prr_i4_short_phone", "acknowledged"), response }]
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.committedEventIds).toEqual([]);
    expect(await ledger.readAll()).toHaveLength(0);

    const retried = await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_short_phone", "acknowledged"),
        response: { ...response, from: { name: "Records clerk", phone: "7275550100" } }
      }]
    });
    expect(retried.ok).toBe(true);
    expect(retried.projectedStatus).toBe("acknowledged");
  });

  it("rejects an import that reuses one correspondence id for the reply and the fee quote", async () => {
    const ledger = new InMemoryEventLedger();
    const reply = {
      correspondenceId: "corr_shared",
      provider: "himalaya",
      providerMessageId: "shared-reply",
      subject: "Request received",
      from: { name: "Records clerk" },
      receivedAt: "2026-03-19T15:00:00.000Z"
    };
    const rejected = await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_shared", "acknowledged"),
        response: reply,
        fee: {
          amountCents: 5000,
          basis: "statutory",
          currency: "USD",
          correspondence: { ...reply, providerMessageId: "shared-fee", subject: "Fee quote" }
        }
      }]
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.committedEventIds).toEqual([]);
    expect(await ledger.readAll()).toHaveLength(0);

    const retried = await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_shared", "acknowledged"),
        response: reply,
        fee: {
          amountCents: 5000,
          basis: "statutory",
          currency: "USD",
          correspondence: { ...reply, correspondenceId: "corr_shared_fee", providerMessageId: "shared-fee", subject: "Fee quote" }
        }
      }]
    });
    expect(retried.ok).toBe(true);
    expect(retried.projectedStatus).toBe("acknowledged");
  });

  it("rejects a status transition that reuses one correspondence id for the reply and the fee quote", async () => {
    const ledger = new InMemoryEventLedger();
    await importSubmittedRequests(dependencies(ledger), { requests: [submittedRequest("prr_i4_transition_shared")] });
    const before = await ledger.readAll();
    const reply = {
      correspondenceId: "corr_transition_shared",
      provider: "himalaya",
      providerMessageId: "transition-reply",
      subject: "Request received",
      from: { name: "Records clerk" },
      receivedAt: "2026-05-20T15:00:00.000Z"
    };
    const rejected = await recordStatusTransition(dependencies(ledger), {
      prrRequestId: "prr_i4_transition_shared",
      to: "acknowledged",
      response: reply,
      fee: {
        amountCents: 5000,
        basis: "statutory",
        currency: "USD",
        correspondence: { ...reply, providerMessageId: "transition-fee", subject: "Fee quote" }
      }
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.committedEventIds).toEqual([]);
    expect(await ledger.readAll()).toHaveLength(before.length);
    expect((await ledger.readAll()).some((event) => event.type === "prr.correspondence.received")).toBe(false);
    expect((await ledger.readAll()).some((event) => event.type === "prr.fee.estimated")).toBe(false);

    const retried = await recordStatusTransition(dependencies(ledger), {
      prrRequestId: "prr_i4_transition_shared",
      to: "acknowledged",
      response: reply,
      fee: {
        amountCents: 5000,
        basis: "statutory",
        currency: "USD",
        correspondence: { ...reply, correspondenceId: "corr_transition_fee", providerMessageId: "transition-fee", subject: "Fee quote" }
      }
    });
    expect(retried.ok).toBe(true);
    expect(retried.workspace.cards.find((card) => card.prrRequestId === "prr_i4_transition_shared")?.status).toBe("acknowledged");
    expect((await ledger.readAll()).filter((event) => event.type === "prr.correspondence.received")).toHaveLength(2);
    expect((await ledger.readAll()).some((event) => event.type === "prr.fee.estimated")).toBe(true);
  });

  it("rejects an acknowledgement with a non-email reply address before any append", async () => {
    const ledger = new InMemoryEventLedger();
    const rejected = await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_bad_email", "acknowledged"),
        response: {
          correspondenceId: "corr_bad_email",
          provider: "himalaya",
          providerMessageId: "bad-email",
          subject: "Request received",
          from: { name: "Records clerk", email: "not-an-email" },
          receivedAt: "2026-03-19T15:00:00.000Z"
        }
      }]
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.committedEventIds).toEqual([]);
    expect(await ledger.readAll()).toHaveLength(0);
  });

  it("rejects a closed transition with an invalid reason before recording the reply", async () => {
    const ledger = new InMemoryEventLedger();
    await importSubmittedRequests(dependencies(ledger), { requests: [submittedRequest("prr_i4_close")] });
    const rejected = await recordStatusTransition(dependencies(ledger), {
      prrRequestId: "prr_i4_close",
      to: "closed",
      response: {
        correspondenceId: "corr_close_reply",
        provider: "himalaya",
        providerMessageId: "close-reply",
        subject: "Final reply",
        from: { name: "Records clerk" },
        receivedAt: "2026-05-20T15:00:00.000Z"
      },
      closed: { closedAt: "2026-06-01T12:00:00.000Z", reason: "not-a-reason" }
    });
    expect(rejected.ok).toBe(false);
    expect((await ledger.readAll()).some((event) => event.type === "prr.correspondence.received")).toBe(false);
  });

  it("rejects a status that the supplied records would not project before any append", async () => {
    const ledger = new InMemoryEventLedger();
    const rejected = await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_status_mismatch"),
        status: "sent",
        response: {
          correspondenceId: "corr_mismatch",
          provider: "himalaya",
          providerMessageId: "mismatch",
          subject: "Request received",
          from: { name: "Records clerk" },
          receivedAt: "2026-05-06T15:00:00.000Z"
        }
      }]
    });
    expect(rejected.ok).toBe(false);
    expect(await ledger.readAll()).toHaveLength(0);
  });

  it("refuses fee-challenge approval on a closed request even when reopen is requested", async () => {
    const ledger = new InMemoryEventLedger();
    const evidenceId = await ingestQuote(ledger, "ev_closed_quote", "prr_i4_closed_reopen");
    await importSubmittedRequests(dependencies(ledger), {
      requests: [{
        ...submittedRequest("prr_i4_closed_reopen"),
        status: "closed",
        fee: { amountCents: 1000, basis: "statutory", currency: "USD", evidenceIds: [evidenceId] },
        closed: { closedAt: "2026-06-02T12:00:00.000Z", reason: "withdrawn" }
      }]
    });
    const draft = await draftFeeChallenge(dependencies(ledger), { prrRequestId: "prr_i4_closed_reopen" });
    const approved = await approveFeeChallenge(dependencies(ledger), {
      prrRequestId: "prr_i4_closed_reopen",
      draftId: draft.packet?.draftId,
      confirmApproval: true,
      reopenRequest: true
    });
    expect(approved.ok).toBe(false);
    expect(approved.committedEventIds).toEqual([]);
    expect((await ledger.readAll()).some((event) => event.type === "prr.fee.challenged")).toBe(false);
    expect((await ledger.readAll()).filter((event) => event.streamId === "prr_i4_closed_reopen").at(-1)?.type).toBe("prr.request.closed");
  });

  it("records two agency responses and two evidence productions on one request", async () => {
    const ledger = new InMemoryEventLedger();
    const evidenceId = await ingestQuote(ledger, "ev_pinellas_roll", "prr_i4_roll");
    await importSubmittedRequests(dependencies(ledger), { requests: [submittedRequest("prr_i4_roll")] });

    const first = await recordAgencyResponse(dependencies(ledger), {
      prrRequestId: "prr_i4_roll",
      correspondenceId: "corr_roll_first",
      provider: "himalaya",
      providerMessageId: "roll-msg-first",
      subject: "First agency email",
      from: { name: "Records clerk" },
      receivedAt: "2026-05-20T15:00:00.000Z",
      evidenceIds: []
    });
    const second = await recordAgencyResponse(dependencies(ledger), {
      prrRequestId: "prr_i4_roll",
      correspondenceId: "corr_roll_second",
      provider: "himalaya",
      providerMessageId: "roll-msg-second",
      subject: "Second agency email",
      from: { name: "Records clerk" },
      receivedAt: "2026-05-21T15:00:00.000Z",
      evidenceIds: []
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);

    const firstLink = await linkRequestEvidence(dependencies(ledger), {
      prrRequestId: "prr_i4_roll",
      productionId: "prod_roll_first",
      label: "First rolling production",
      receivedAt: "2026-06-01T15:00:00.000Z",
      evidenceIds: [evidenceId]
    });
    const secondLink = await linkRequestEvidence(dependencies(ledger), {
      prrRequestId: "prr_i4_roll",
      productionId: "prod_roll_second",
      label: "Second rolling production",
      receivedAt: "2026-06-02T15:00:00.000Z",
      evidenceIds: [evidenceId]
    });
    expect(firstLink.ok).toBe(true);
    expect(secondLink.ok).toBe(true);

    const events = await ledger.readAll();
    const responses = events.filter((event) => event.type === "prr.correspondence.received");
    const productions = events.filter((event) => event.type === "prr.production.received");
    expect(responses).toHaveLength(2);
    expect(new Set(responses.map((event) => event.type === "prr.correspondence.received" ? event.payload.correspondenceId : ""))).toEqual(new Set(["corr_roll_first", "corr_roll_second"]));
    expect(new Set(responses.map((event) => event.type === "prr.correspondence.received" ? event.payload.providerMessageId : ""))).toEqual(new Set(["roll-msg-first", "roll-msg-second"]));
    expect(productions).toHaveLength(2);
    expect(new Set(productions.map((event) => event.type === "prr.production.received" ? event.payload.productionId : ""))).toEqual(new Set(["prod_roll_first", "prod_roll_second"]));
    expect(secondLink.workspace.requestDetails.find((detail) => detail.prrRequestId === "prr_i4_roll")?.productionBatches).toHaveLength(2);
  });

  it("closes a request as fulfilled and requires explicit confirmation before an appeal", async () => {
    const ledger = new InMemoryEventLedger();
    await importSubmittedRequests(dependencies(ledger), { requests: [submittedRequest("prr_i4_close_fulfilled")] });
    const closed = await recordStatusTransition(dependencies(ledger), {
      prrRequestId: "prr_i4_close_fulfilled",
      to: "closed",
      closed: { closedAt: "2026-06-02T12:00:00.000Z", reason: "fulfilled" }
    });
    expect(closed.ok).toBe(true);
    expect(closed.autonomousSend).toBe(false);
    expect(closed.externalEffect).toBe("none");
    expect(closed.workspace.cards.find((card) => card.prrRequestId === "prr_i4_close_fulfilled")?.status).toBe("closed");
    const closedEvent = (await ledger.readAll()).find((event) => event.type === "prr.request.closed");
    expect(closedEvent?.type === "prr.request.closed" ? closedEvent.payload.reason : undefined).toBe("fulfilled");

    await importSubmittedRequests(dependencies(ledger), { requests: [submittedRequest("prr_i4_appeal_gate")] });
    const before = (await ledger.readAll()).length;
    const unconfirmed = await recordStatusTransition(dependencies(ledger), {
      prrRequestId: "prr_i4_appeal_gate",
      to: "appealed",
      appeal: {
        appealId: "appeal_gate",
        correspondenceId: "corr_appeal_gate",
        filedAt: "2026-06-03T12:00:00.000Z"
      }
    });
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.diagnostic?.message).toMatch(/explicit human confirmation/i);
    expect(await ledger.readAll()).toHaveLength(before);
    expect((await ledger.readAll()).some((event) => event.type === "prr.appeal.created")).toBe(false);

    const confirmed = await recordStatusTransition(dependencies(ledger), {
      prrRequestId: "prr_i4_appeal_gate",
      to: "appealed",
      confirmHumanRecord: true,
      appeal: {
        appealId: "appeal_gate",
        correspondenceId: "corr_appeal_gate",
        filedAt: "2026-06-03T12:00:00.000Z"
      }
    });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.autonomousSend).toBe(false);
    expect(confirmed.workspace.cards.find((card) => card.prrRequestId === "prr_i4_appeal_gate")?.status).toBe("appealed");
  });

  it("refuses a mixed import before any request is appended", async () => {
    const ledger = new InMemoryEventLedger();
    const rejected = await importSubmittedRequests(dependencies(ledger), {
      requests: [
        submittedRequest("prr_i4_partial_ok"),
        submittedRequest("prr_i4_partial_bad", "produced")
      ]
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.diagnostic?.message).toContain("awaitingProduction");
    expect(rejected.committedEventIds).toEqual([]);
    expect(await ledger.readAll()).toHaveLength(0);

    const retried = await importSubmittedRequests(dependencies(ledger), {
      requests: [submittedRequest("prr_i4_partial_ok")]
    });
    expect(retried.ok).toBe(true);
    expect(retried.workspace.cards.map((card) => card.prrRequestId)).toEqual(["prr_i4_partial_ok"]);
  });

  it("rejects a creation that lost the preflight sequence before any further event is stored", async () => {
    const ledger = new RacedCreationLedger("prr_i4_race");
    const rejected = await importSubmittedRequests(dependencies(ledger), {
      requests: [submittedRequest("prr_i4_race")]
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.committedEventIds).toEqual([]);
    const events = await ledger.readAll();
    expect(events.filter((event) => event.type === "prr.request.created")).toHaveLength(1);
    expect(events.some((event) => event.type === "prr.deadline.confirmed")).toBe(false);
    expect(events.some((event) => event.type === "prr.request.sent")).toBe(false);
  });
});

class RacedCreationLedger extends InMemoryEventLedger {
  private armed = false;
  private inserted = false;

  constructor(private readonly requestId: string) {
    super();
  }

  override async readStream(streamId: string) {
    const events = await super.readStream(streamId);
    if (streamId === this.requestId && events.length === 0) this.armed = true;
    return events;
  }

  override async readAll() {
    if (this.armed && !this.inserted) {
      this.inserted = true;
      this.armed = false;
      await super.append(racingCreation(this.requestId), {});
    }
    return super.readAll();
  }
}

function racingCreation(prrRequestId: string): AppendableKnowledgeEvent<"prr.request.created"> {
  return {
    type: "prr.request.created",
    version: 1,
    streamId: prrRequestId,
    context: {
      actor,
      occurredAt: now,
      correlationId: "corr_race_creation",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", "florida-public-records": "0.1.0" }
    },
    payload: {
      prrRequestId,
      jurisdictionPack: florida,
      agency: { name: "Pinellas County Sheriff", email: "records@example.gov" },
      requester: { name: "Avery Investigator", email: "avery@example.org" },
      requestText: "Detention transportation invoices for February through May 2026.",
      status: "draft",
      agencyKind: "florida-sheriff"
    }
  };
}

function context() {
  return {
    actor,
    occurredAt: now,
    correlationId: "corr_quote_fact",
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0" }
  };
}

async function ingestQuote(ledger: InMemoryEventLedger, evidenceId = "ev_pinellas_quote", prrRequestId = "prr_i4_pinellas"): Promise<string> {
  const bridge = new PrrEvidenceBridge({
    ledger,
    blobStore: new FileBlobStore(join(mkdtempSync(join(tmpdir(), "prr-quote-")), "blobs")),
    actor
  });
  const ingested = await bridge.ingestProductionArtifact({
    prrRequestId,
    evidenceId,
    filename: "pinellas-quote.pdf",
    mediaType: "application/pdf",
    content: Buffer.from("quote bytes")
  });
  return ingested.payload.evidenceId;
}
