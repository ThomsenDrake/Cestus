import { expect, it } from "vitest";
import { handleInvestigationHttpRoute } from "../src/investigation-http-routes.js";

it("lists statutory rulebooks without appending the ledger", async () => {
  let appended = false;
  const response = await handleInvestigationHttpRoute({
    request: { method: "GET", url: "/api/investigation/rulebooks" },
    workspace: {
      capabilities: { canReadLedger: true, canAppendLedger: true },
      ledger: {
        readAll: async () => { throw new Error("ledger read"); },
        append: async () => { appended = true; }
      }
    },
    processing: {},
    actor: { id: "human", kind: "human", label: "Reviewer" }
  } as never);
  expect(response.status).toBe(200);
  const body = JSON.parse(response.body ?? "{}") as { rulebooks: { id: string }[] };
  expect(body.rulebooks.map((book) => book.id).sort()).toEqual([
    "florida-public-records",
    "us-federal-foia"
  ]);
  expect(appended).toBe(false);
});

it("does not serve a stateless intelligence brief outside the resident agent", async () => {
  const response = await handleInvestigationHttpRoute({
    request: { method: "POST", url: "/api/investigation/intelligence", body: "{}" },
    workspace: {
      capabilities: { canReadLedger: true, canAppendLedger: true },
      ledger: { readAll: async () => [], append: async () => undefined }
    },
    processing: {},
    actor: { id: "human", kind: "human", label: "Reviewer" }
  } as never);
  expect(response.status).toBe(404);
});
