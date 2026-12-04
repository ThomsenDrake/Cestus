import { expect, it } from "vitest";
import { handleInvestigationHttpRoute } from "../src/investigation-http-routes.js";

const hash = `sha256:${"cd".repeat(32)}`;

it("runs the investigative brief on the mounted route without appending the ledger", async () => {
  let appended = false;
  const workspace = {
    capabilities: { canReadLedger: true, canAppendLedger: true },
    ledger: {
      readAll: async () => { throw new Error("ledger read"); },
      append: async () => { appended = true; }
    }
  };
  const response = await handleInvestigationHttpRoute({
    request: {
      method: "POST",
      url: "/api/investigation/intelligence",
      body: JSON.stringify({
        investigationId: "route_case",
        jurisdictionId: "florida-public-records",
        agency: { name: "Example County", kind: "florida-county-department" },
        asOf: "2026-03-02",
        evidence: [{
          evidenceId: "ev_route_1",
          eventIds: ["evt_route_1"],
          contentHash: hash,
          recordClass: "payment",
          summary: "Check 100 to a vendor with no contract in the file.",
          entities: ["Route Vendor"]
        }],
        timeline: [],
        contradictions: [],
        graph: [],
        correspondence: []
      })
    },
    workspace,
    processing: {},
    actor: { id: "human", kind: "human", label: "Reviewer" }
  } as never);
  expect(response.status).toBe(200);
  const body = JSON.parse(response.body ?? "{}") as { gaps: { code: string }[]; gates: { ledgerAppend: boolean; prrSend: { status: string } } };
  expect(body.gaps.map((gap) => gap.code)).toContain("payment-without-instrument");
  expect(body.gates.ledgerAppend).toBe(false);
  expect(body.gates.prrSend.status).toBe("blocked");
  expect(appended).toBe(false);
});

it("refuses the investigative route to a non-human actor", async () => {
  const response = await handleInvestigationHttpRoute({
    request: { method: "GET", url: "/api/investigation/rulebooks" },
    workspace: { capabilities: { canReadLedger: true, canAppendLedger: true }, ledger: { readAll: async () => [], append: async () => undefined } },
    processing: {},
    actor: { id: "agent", kind: "agent", label: "Resident" }
  } as never);
  expect(response.status).toBe(503);
});
