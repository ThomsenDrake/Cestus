/** @vitest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";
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

    render(
      <RequestLifecyclePanel
        prrRequestId="prr_i4_pinellas"
        draftFeeChallenge={async () => draft}
        draftElectedOfficialEscalation={async () => draft}
        approveFeeChallenge={approveFeeChallenge}
        approveElectedOfficialEscalation={async () => draft}
        onWorkspace={() => undefined}
      />
    );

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
