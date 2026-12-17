/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PrrLifecycleActionResult } from "../../prr/src/recorded-lifecycle.js";
import { buildPrrProjection } from "../../prr/src/projection.js";
import { buildPrrWorkspaceDto } from "../../prr/src/read-api.js";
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

    const importSubmittedRequests = vi.fn(async () => lifecycleResult({ action: "import", ok: true, approvalRequired: false }));
    const recordAgencyResponse = vi.fn(async () => lifecycleResult({ action: "response", ok: true, approvalRequired: false }));
    const recordFeeEstimate = vi.fn(async () => lifecycleResult({ action: "fee", ok: true, approvalRequired: false }));
    const linkRequestEvidence = vi.fn(async () => lifecycleResult({ action: "link-evidence", ok: true, approvalRequired: false }));

    render(
      <RequestLifecyclePanel
        prrRequestId="prr_i4_pinellas"
        importSubmittedRequests={importSubmittedRequests}
        recordAgencyResponse={recordAgencyResponse}
        recordFeeEstimate={recordFeeEstimate}
        linkRequestEvidence={linkRequestEvidence}
        draftFeeChallenge={async () => draft}
        draftElectedOfficialEscalation={async () => draft}
        approveFeeChallenge={approveFeeChallenge}
        approveElectedOfficialEscalation={async () => draft}
        onWorkspace={() => undefined}
      />
    );

    fireEvent.change(screen.getByLabelText("Bulk import requests"), { target: { value: JSON.stringify([{ prrRequestId: "prr_i4_new" }]) } });
    fireEvent.click(screen.getByRole("button", { name: "Import requests" }));
    await waitFor(() => expect(importSubmittedRequests).toHaveBeenCalled());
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
    expect(importSubmittedRequests).toHaveBeenCalledWith({ requests: [{ prrRequestId: "prr_i4_new" }] });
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
});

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
