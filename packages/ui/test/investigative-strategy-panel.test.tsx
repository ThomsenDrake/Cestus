/** @vitest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { prepareInvestigativeBrief } from "../../prr/src/investigative-brief.js";
import { InvestigativeStrategyPanel } from "../src/agent/InvestigativeStrategyPanel.js";
import { AgentRunCockpit } from "../src/agent/AgentRunCockpit.js";
import type { AgentCockpitDto } from "../src/agent/agent-types.js";

const hash = `sha256:${"ef".repeat(32)}`;

describe("records strategy surface", () => {
  it("shows a Florida oversight memo and a blocked send gate", () => {
    const brief = prepareInvestigativeBrief({
      investigationId: "panel_case",
      jurisdictionId: "florida-public-records",
      agency: { name: "Example County Sheriff", kind: "florida-sheriff" },
      asOf: "2026-03-02",
      evidence: [{
        evidenceId: "ev_panel_1",
        eventIds: ["evt_panel_1"],
        contentHash: hash,
        recordClass: "fee-quote",
        summary: "The sheriff refused the fee discussion.",
        entities: []
      }],
      timeline: [],
      contradictions: [],
      graph: [],
      correspondence: [{
        roundId: "round_panel",
        direction: "inbound",
        occurredOn: "2026-02-02",
        posture: "refusal",
        summary: "The sheriff refused to revise the quote.",
        evidenceIds: ["ev_panel_1"]
      }],
      feeQuote: {
        amountCents: 1_800_000,
        requesterCategory: "other",
        claimedReviewHours: 120,
        emailsReviewed: 6000,
        rateRole: "general-counsel",
        format: "email-body-review",
        extensiveUseAsserted: true,
        itemized: true,
        recordSensitivity: "unstructured-high-exemption",
        evidenceIds: ["ev_panel_1"]
      }
    });
    render(<InvestigativeStrategyPanel brief={brief as never} />);
    expect(screen.getByText(/two-stage-header-log/)).toBeInTheDocument();
    expect(screen.getAllByText(/does not remove the sheriff/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Send status: blocked/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /send/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText(/Chapter 119 draft/));
    expect(document.body.textContent).toMatch(/Not sent/);
  });

  it("opens the strategy tab in the agent cockpit", () => {
    render(<AgentRunCockpit cockpit={{
      taskQueue: [],
      runQueue: [],
      needs: [],
      memorySnippets: [],
      specialists: { readiness: [], registry: { descriptors: [] } }
    } as unknown as AgentCockpitDto} />);
    fireEvent.click(screen.getByRole("tab", { name: "Strategy" }));
    expect(screen.getByRole("region", { name: "Records strategy" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "US Federal FOIA" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Florida Chapter 119/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /send/i })).not.toBeInTheDocument();
  });
});
