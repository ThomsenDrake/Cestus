/** @vitest-environment jsdom */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import type { PrrLifecycleActionResult } from "../../prr/src/recorded-lifecycle.js";
import { importSubmittedRequests } from "../../prr/src/recorded-lifecycle.js";
import { PrrEvidenceBridge } from "../../prr/src/evidence-bridge.js";
import { buildPrrProjection } from "../../prr/src/projection.js";
import { buildPrrWorkspaceDto } from "../../prr/src/read-api.js";
import { createLocalReplayRequestsAdapter, type LocalReplayRequestsAdapter } from "../src/requests/request-adapter.js";
import { RequestLifecyclePanel } from "../src/requests/RequestLifecyclePanel.js";

const workspace = buildPrrWorkspaceDto(buildPrrProjection([]), { now: "2026-07-03T12:00:00.000Z" });

describe("RequestLifecyclePanel", () => {
  it("requires an explicit approval before recording a local draft and never offers send", async () => {
    const approveFeeChallenge = vi.fn(async (draftId: string): Promise<PrrLifecycleActionResult> => ({
      ok: true,
      action: "approve-fee-challenge",
      externalEffect: "none",
      autonomousSend: false,
      approvalRequired: false,
      committedEventIds: ["evt_fee_challenge"],
      workspace
    }));
    const draft = lifecycleResult({
      action: "draft-fee-challenge",
      packet: {
        packetKind: "fee-challenge",
        draftId: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        prrRequestId: "prr_i4_pinellas",
        title: "Fee challenge draft",
        addressee: "Custodian of public records, Pinellas County Sheriff",
        body: "Draft fee challenge for human review. It has not been sent.",
        citations: [],
        evidenceIds: ["ev_pinellas_quote"],
        acceptedFactIds: [],
        eventIds: [],
        status: "draft-for-human-review",
        externalEffect: "none",
        approvalRequired: true,
        sent: false,
        gate: { ready: false, missing: ["humanApproval"] }
      }
    });

    const recordAgencyResponse = vi.fn(async () => lifecycleResult({ action: "response", ok: true, approvalRequired: false }));
    const recordFeeEstimate = vi.fn(async () => lifecycleResult({ action: "fee", ok: true, approvalRequired: false }));
    const linkRequestEvidence = vi.fn(async () => lifecycleResult({ action: "link-evidence", ok: true, approvalRequired: false }));
    const recordStatusTransition = vi.fn(async () => lifecycleResult({ action: "transition", ok: true, approvalRequired: false }));

    render(
      <RequestLifecyclePanel
        prrRequestId="prr_i4_pinellas"
        recordAgencyResponse={recordAgencyResponse}
        recordFeeEstimate={recordFeeEstimate}
        linkRequestEvidence={linkRequestEvidence}
        recordStatusTransition={recordStatusTransition}
        draftFeeChallenge={async () => draft}
        draftElectedOfficialEscalation={async () => draft}
        approveFeeChallenge={approveFeeChallenge}
        approveElectedOfficialEscalation={async () => draft}
        onWorkspace={() => undefined}
      />
    );

    expect(screen.queryByLabelText("Bulk import requests")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Response subject"), { target: { value: "Received" } });
    fireEvent.change(screen.getByLabelText("Response from"), { target: { value: "Clerk" } });
    fireEvent.change(screen.getByLabelText("Response date"), { target: { value: "2026-03-19" } });
    fireEvent.click(screen.getByRole("button", { name: "Record agency response" }));
    await waitFor(() => expect(recordAgencyResponse).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("Fee amount"), { target: { value: "10.00" } });
    fireEvent.change(screen.getByLabelText("Fee basis"), { target: { value: "line-item" } });
    fireEvent.change(screen.getByLabelText("Fee search hours"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Record fee estimate" }));
    await waitFor(() => expect(recordFeeEstimate).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("Evidence link label"), { target: { value: "Quote" } });
    fireEvent.change(screen.getByLabelText("Evidence link date"), { target: { value: "2026-06-01" } });
    fireEvent.change(screen.getByLabelText("Linked evidence ids"), { target: { value: "ev_pinellas_quote" } });
    fireEvent.click(screen.getByRole("button", { name: "Link evidence" }));
    await waitFor(() => expect(linkRequestEvidence).toHaveBeenCalled());
    expect(recordAgencyResponse).toHaveBeenCalledWith(expect.objectContaining({ prrRequestId: "prr_i4_pinellas", subject: "Received" }));
    expect(recordFeeEstimate).toHaveBeenCalledWith(expect.objectContaining({
      prrRequestId: "prr_i4_pinellas",
      amountDollars: "10.00",
      basis: "line-item",
      searchHours: 2
    }));
    expect(linkRequestEvidence).toHaveBeenCalledWith(expect.objectContaining({ prrRequestId: "prr_i4_pinellas", evidenceIds: ["ev_pinellas_quote"] }));

    expect(screen.queryByRole("button", { name: /send/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Draft fee challenge" }));
    expect(await screen.findByText(/has not been sent/)).toBeInTheDocument();
    const approve = screen.getByRole("button", { name: "Approve local draft" });
    expect(approve).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /I approve this local draft/ }));
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    expect(approveFeeChallenge).toHaveBeenCalledWith(draft.packet?.draftId);
  });

  it("records two agency responses and two evidence productions with fresh ids", async () => {
    const adapter = await seededAdapter();
    render(panelFor(adapter, "prr_i4_roll"));

    fireEvent.change(screen.getByLabelText("Response correspondence id"), { target: { value: "corr_roll_override" } });
    fireEvent.change(screen.getByLabelText("Response provider message id"), { target: { value: "roll-override-msg" } });
    fireEvent.change(screen.getByLabelText("Response subject"), { target: { value: "First agency email" } });
    fireEvent.change(screen.getByLabelText("Response from"), { target: { value: "Records clerk" } });
    fireEvent.change(screen.getByLabelText("Response date"), { target: { value: "2026-05-20" } });
    fireEvent.click(screen.getByRole("button", { name: "Record agency response" }));
    expect(await screen.findByText("Recorded locally. Nothing was sent.")).toBeInTheDocument();
    expect(screen.getByLabelText("Response subject")).toHaveValue("");
    expect(screen.getByLabelText("Response correspondence id")).toHaveValue("");
    expect(screen.getByLabelText("Response provider message id")).toHaveValue("");

    fireEvent.change(screen.getByLabelText("Response subject"), { target: { value: "Second agency email" } });
    fireEvent.change(screen.getByLabelText("Response from"), { target: { value: "Records clerk" } });
    fireEvent.change(screen.getByLabelText("Response date"), { target: { value: "2026-05-21" } });
    fireEvent.click(screen.getByRole("button", { name: "Record agency response" }));
    expect(await screen.findByText("Recorded locally. Nothing was sent.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Production id"), { target: { value: "prod_roll_override" } });
    fireEvent.change(screen.getByLabelText("Evidence link label"), { target: { value: "First rolling production" } });
    fireEvent.change(screen.getByLabelText("Evidence link date"), { target: { value: "2026-06-01" } });
    fireEvent.change(screen.getByLabelText("Linked evidence ids"), { target: { value: "ev_pinellas_roll" } });
    fireEvent.click(screen.getByRole("button", { name: "Link evidence" }));
    expect(await screen.findByText("Recorded locally. Nothing was sent.")).toBeInTheDocument();
    expect(screen.getByLabelText("Evidence link label")).toHaveValue("");
    expect(screen.getByLabelText("Production id")).toHaveValue("");

    fireEvent.change(screen.getByLabelText("Evidence link label"), { target: { value: "Second rolling production" } });
    fireEvent.change(screen.getByLabelText("Evidence link date"), { target: { value: "2026-06-02" } });
    fireEvent.change(screen.getByLabelText("Linked evidence ids"), { target: { value: "ev_pinellas_roll" } });
    fireEvent.click(screen.getByRole("button", { name: "Link evidence" }));
    expect(await screen.findByText("Recorded locally. Nothing was sent.")).toBeInTheDocument();

    const events = adapter.readEventsForTest();
    const responses = events.filter((event) => event.type === "prr.correspondence.received");
    const productions = events.filter((event) => event.type === "prr.production.received");
    expect(responses.map((event) => event.type === "prr.correspondence.received" ? event.payload.subject : "")).toEqual([
      "First agency email",
      "Second agency email"
    ]);
    const correspondenceIds = responses.map((event) => event.type === "prr.correspondence.received" ? event.payload.correspondenceId : "");
    const providerMessageIds = responses.map((event) => event.type === "prr.correspondence.received" ? event.payload.providerMessageId : "");
    expect(correspondenceIds[0]).toBe("corr_roll_override");
    expect(providerMessageIds[0]).toBe("roll-override-msg");
    expect(new Set(correspondenceIds).size).toBe(2);
    expect(new Set(providerMessageIds).size).toBe(2);
    expect(correspondenceIds.every((id) => /^corr_[a-zA-Z0-9_-]+$/.test(id))).toBe(true);
    expect(productions.map((event) => event.type === "prr.production.received" ? event.payload.label : "")).toEqual([
      "First rolling production",
      "Second rolling production"
    ]);
    const productionIds = productions.map((event) => event.type === "prr.production.received" ? event.payload.productionId : "");
    expect(productionIds[0]).toBe("prod_roll_override");
    expect(new Set(productionIds).size).toBe(2);
    expect(productionIds.every((id) => /^prod_[a-zA-Z0-9_-]+$/.test(id))).toBe(true);
    expect(screen.queryByRole("button", { name: /send/i })).not.toBeInTheDocument();
  });

  it("records a fulfilled close and blocks an appeal until the human confirms it", async () => {
    const closedAdapter = await seededAdapter("prr_i4_close_ui");
    const closedView = render(panelFor(closedAdapter, "prr_i4_close_ui"));
    fireEvent.change(screen.getByLabelText("Status transition"), { target: { value: "closed" } });
    fireEvent.change(screen.getByLabelText("Closed reason"), { target: { value: "fulfilled" } });
    fireEvent.change(screen.getByLabelText("Closed date"), { target: { value: "2026-06-02" } });
    fireEvent.click(screen.getByRole("button", { name: "Record status" }));
    expect(await screen.findByText("Recorded locally. Nothing was sent.")).toBeInTheDocument();
    const closed = closedAdapter.readEventsForTest().find((event) => event.type === "prr.request.closed");
    expect(closed?.type === "prr.request.closed" ? closed.payload.reason : undefined).toBe("fulfilled");
    expect(screen.queryByRole("button", { name: /send/i })).not.toBeInTheDocument();
    closedView.unmount();

    const appealAdapter = await seededAdapter("prr_i4_appeal_ui");
    render(panelFor(appealAdapter, "prr_i4_appeal_ui"));
    fireEvent.change(screen.getByLabelText("Status transition"), { target: { value: "appealed" } });
    fireEvent.change(screen.getByLabelText("Appeal filed date"), { target: { value: "2026-06-03" } });
    const recordStatus = screen.getByRole("button", { name: "Record status" });
    expect(recordStatus).toBeDisabled();
    fireEvent.click(recordStatus);
    expect(appealAdapter.readEventsForTest().some((event) => event.type === "prr.appeal.created")).toBe(false);

    fireEvent.click(screen.getByRole("checkbox", { name: /I confirm this appeal record/ }));
    expect(recordStatus).toBeEnabled();
    fireEvent.click(recordStatus);
    expect(await screen.findByText("Recorded locally. Nothing was sent.")).toBeInTheDocument();
    expect(appealAdapter.readEventsForTest().some((event) => event.type === "prr.appeal.created")).toBe(true);
    expect(screen.queryByRole("button", { name: /send/i })).not.toBeInTheDocument();
  });

  it("does not record a close until the operator chooses a reason", async () => {
    const adapter = await seededAdapter("prr_i4_close_reason");
    render(panelFor(adapter, "prr_i4_close_reason"));
    fireEvent.change(screen.getByLabelText("Status transition"), { target: { value: "closed" } });
    expect(screen.getByLabelText("Closed reason")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Closed date"), { target: { value: "2026-06-02" } });
    const recordStatus = screen.getByRole("button", { name: "Record status" });
    expect(recordStatus).toBeDisabled();
    fireEvent.click(recordStatus);
    expect(adapter.readEventsForTest().some((event) => event.type === "prr.request.closed")).toBe(false);

    fireEvent.change(screen.getByLabelText("Closed reason"), { target: { value: "fulfilled" } });
    expect(recordStatus).toBeEnabled();
    fireEvent.click(recordStatus);
    expect(await screen.findByText("Recorded locally. Nothing was sent.")).toBeInTheDocument();
    const closed = adapter.readEventsForTest().find((event) => event.type === "prr.request.closed");
    expect(closed?.type === "prr.request.closed" ? closed.payload.reason : undefined).toBe("fulfilled");
    expect(screen.getByLabelText("Closed reason")).toHaveValue("");
    expect(screen.queryByRole("button", { name: /send/i })).not.toBeInTheDocument();
  });
});

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function panelFor(adapter: LocalReplayRequestsAdapter, prrRequestId: string) {
  return (
    <RequestLifecyclePanel
      prrRequestId={prrRequestId}
      recordAgencyResponse={(input) => adapter.recordAgencyResponse(input)}
      recordFeeEstimate={(input) => adapter.recordFeeEstimate(input)}
      linkRequestEvidence={(input) => adapter.linkRequestEvidence(input)}
      recordStatusTransition={(input) => adapter.recordStatusTransition(input)}
      draftFeeChallenge={() => adapter.draftFeeChallenge({ prrRequestId })}
      draftElectedOfficialEscalation={() => adapter.draftElectedOfficialEscalation({ prrRequestId })}
      approveFeeChallenge={(draftId) => adapter.approveFeeChallenge({ prrRequestId, draftId, confirmApproval: true })}
      approveElectedOfficialEscalation={(draftId) => adapter.approveElectedOfficialEscalation({ prrRequestId, draftId, confirmApproval: true })}
      onWorkspace={() => undefined}
    />
  );
}

async function seededAdapter(prrRequestId = "prr_i4_roll"): Promise<LocalReplayRequestsAdapter> {
  const ledger = new InMemoryEventLedger();
  const actor = { id: "actor_ui_local", kind: "human" as const, label: "Local UI user" };
  const now = "2026-07-03T12:00:00.000Z";
  const root = mkdtempSync(join(tmpdir(), "cestus-prr-ui-"));
  tempDirs.push(root);
  const bridge = new PrrEvidenceBridge({
    ledger,
    blobStore: new FileBlobStore(join(root, "blobs")),
    actor
  });
  await bridge.ingestProductionArtifact({
    prrRequestId,
    evidenceId: "ev_pinellas_roll",
    filename: "roll.pdf",
    mediaType: "application/pdf",
    content: Buffer.from("roll bytes")
  });
  const imported = await importSubmittedRequests({ ledger, actor, now }, {
    requests: [{
      prrRequestId,
      jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
      agency: { name: "Pinellas County Sheriff", email: "records@example.gov" },
      agencyKind: "florida-sheriff",
      requester: { name: "Avery Investigator", email: "avery@example.org" },
      requestText: "Detention transportation invoices.",
      submissionDate: "2026-05-04",
      statutoryDeadline: "2026-05-14",
      trackingId: `track-${prrRequestId}`,
      provider: "himalaya",
      status: "sent"
    }]
  });
  if (!imported.ok) throw new Error(imported.diagnostic?.message ?? "seed import failed");
  return createLocalReplayRequestsAdapter(await ledger.readAll(), {
    actor,
    now: () => now
  });
}

function lifecycleResult(overrides: Partial<PrrLifecycleActionResult> & Pick<PrrLifecycleActionResult, "action">): PrrLifecycleActionResult {
  return {
    ok: true,
    externalEffect: "none",
    autonomousSend: false,
    approvalRequired: true,
    committedEventIds: [],
    workspace,
    ...overrides
  };
}
