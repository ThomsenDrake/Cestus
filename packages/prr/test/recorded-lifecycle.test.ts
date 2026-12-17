import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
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
});

function context() {
  return {
    actor,
    occurredAt: now,
    correlationId: "corr_quote_fact",
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0" }
  };
}

async function ingestQuote(ledger: InMemoryEventLedger): Promise<string> {
  const bridge = new PrrEvidenceBridge({
    ledger,
    blobStore: new FileBlobStore(join(mkdtempSync(join(tmpdir(), "prr-quote-")), "blobs")),
    actor
  });
  const ingested = await bridge.ingestProductionArtifact({
    prrRequestId: "prr_i4_pinellas",
    evidenceId: "ev_pinellas_quote",
    filename: "pinellas-quote.pdf",
    mediaType: "application/pdf",
    content: Buffer.from("quote bytes")
  });
  return ingested.payload.evidenceId;
}
