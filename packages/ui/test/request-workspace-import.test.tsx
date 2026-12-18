/** @vitest-environment jsdom */
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { buildPrrProjection } from "../../prr/src/projection.js";
import { buildPrrWorkspaceDto } from "../../prr/src/read-api.js";
import { createLocalReplayRequestsAdapter, type LocalReplayRequestsAdapter } from "../src/requests/request-adapter.js";
import { RequestWorkspace } from "../src/requests/RequestWorkspace.js";
import type { PrrWorkspaceData } from "../src/requests/request-types.js";

describe("RequestWorkspace import", () => {
  it("imports requests from an empty workspace and keeps a refused batch unapplied", async () => {
    const adapter = createLocalReplayRequestsAdapter([], { now: () => "2026-07-03T12:00:00.000Z" });
    render(<EmptyWorkspace adapter={adapter} />);

    expect(adapter.readEventsForTest()).toHaveLength(0);
    expect(screen.queryByText("Orange County")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Import requests" }));

    fireEvent.change(screen.getByLabelText("Bulk import requests"), { target: { value: "not json" } });
    fireEvent.click(screen.getByRole("button", { name: "Import submitted requests" }));
    expect(await screen.findByText(/could not be parsed/i)).toBeInTheDocument();
    expect(adapter.readEventsForTest()).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Bulk import requests"), {
      target: {
        value: JSON.stringify({
          requests: [submittedRequest("prr_i4_partial_ok", "Orange County"), submittedRequest("prr_i4_partial_bad", "Should Not Appear", "produced")]
        })
      }
    });
    fireEvent.click(screen.getByRole("button", { name: "Import submitted requests" }));
    expect(await screen.findByText(/awaitingProduction/)).toBeInTheDocument();
    expect(adapter.readEventsForTest()).toHaveLength(0);
    expect(screen.queryByText("Orange County")).not.toBeInTheDocument();
    expect(screen.queryByText("Should Not Appear")).not.toBeInTheDocument();

    const file = new File([JSON.stringify({ requests: [submittedRequest("prr_i4_empty", "Orange County")] })], "requests.json", {
      type: "application/json"
    });
    fireEvent.change(screen.getByLabelText("Bulk import JSON file"), { target: { files: [file] } });
    await screen.findByDisplayValue(/prr_i4_empty/);
    fireEvent.click(screen.getByRole("button", { name: "Import submitted requests" }));
    expect(await screen.findByText("Orange County")).toBeInTheDocument();
    expect(adapter.readEventsForTest().some((event) => event.type === "prr.request.created" && event.streamId === "prr_i4_empty")).toBe(true);
    expect(screen.queryByRole("button", { name: /send/i })).not.toBeInTheDocument();
  });
});

function EmptyWorkspace({ adapter }: { readonly adapter: LocalReplayRequestsAdapter }) {
  const [workspace, setWorkspace] = useState<PrrWorkspaceData>(() => buildPrrWorkspaceDto(buildPrrProjection([]), {
    now: "2026-07-03T12:00:00.000Z"
  }));
  return (
    <RequestWorkspace
      workspace={workspace}
      selectedRequestId={undefined}
      onOpenBuilder={() => undefined}
      onOpenRequestDetail={() => undefined}
      onSelectRequest={() => undefined}
      importSubmittedRequests={(input) => adapter.importSubmittedRequests(input)}
      onImportedWorkspace={setWorkspace}
    />
  );
}

function submittedRequest(prrRequestId: string, agencyName: string, status = "sent") {
  return {
    prrRequestId,
    jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
    agency: { name: agencyName, email: "records@example.gov" },
    agencyKind: "florida-county-department",
    requester: { name: "Avery Investigator", email: "avery@example.org" },
    requestText: "ICE detention invoices.",
    submissionDate: "2026-03-02",
    statutoryDeadline: "2026-03-12",
    trackingId: `track-${prrRequestId}`,
    provider: "imap-smtp",
    status
  };
}
