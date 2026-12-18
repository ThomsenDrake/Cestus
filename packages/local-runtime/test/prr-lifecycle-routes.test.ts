import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveLocalRuntimeConfig } from "../src/config.js";
import type { LocalRuntimeRequest, LocalRuntimeResponse } from "../src/http-handler.js";
import { createAuthenticatedTestHandler } from "./support/authenticated-handler.js";
import { createHttpRequestsAdapter } from "../../ui/src/requests/request-adapter.js";

const actor = { id: "actor_route_test", kind: "human" as const, label: "Route Test" };
const now = "2026-07-03T12:00:00.000Z";
const tempDirs: string[] = [];
const handlers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const handler of handlers.splice(0)) {
    await handler.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PRR lifecycle routes", () => {
  it("records a submitted request through the HTTP route and the UI adapter", async () => {
    const handler = openHandler();
    const direct = await handler({
      method: "POST",
      url: "/api/requests/lifecycle/import",
      body: JSON.stringify({
        requests: [{
          prrRequestId: "prr_i4_orange",
          jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
          agency: { name: "Orange County", email: "records@example.gov" },
          agencyKind: "florida-county-department",
          requester: { name: "Avery Investigator", email: "avery@example.org" },
          requestText: "ICE detention invoices.",
          submissionDate: "2026-03-02",
          statutoryDeadline: "2026-03-12",
          trackingId: "OC-2026-0302",
          provider: "imap-smtp",
          status: "sent"
        }]
      })
    });
    expect(direct.status).toBe(200);
    const directBody = JSON.parse(direct.body) as { ok: boolean; autonomousSend: boolean; externalEffect: string };
    expect(directBody).toMatchObject({ ok: true, autonomousSend: false, externalEffect: "none" });

    const adapter = createHttpRequestsAdapter({ fetcher: fetcherFor(handler) });
    const imported = await adapter.importSubmittedRequests({
      requests: [{
        prrRequestId: "prr_i4_seminole",
        jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
        agency: { name: "Seminole County Sheriff", email: "records@example.gov" },
        agencyKind: "florida-sheriff",
        requester: { name: "Avery Investigator", email: "avery@example.org" },
        requestText: "Booking logs for the corridor.",
        submissionDate: "2026-02-11",
        statutoryDeadline: "2026-02-21",
        trackingId: "SC-2026-0211",
        provider: "himalaya",
        status: "sent"
      }]
    });
    expect(imported.ok).toBe(true);
    expect(imported.autonomousSend).toBe(false);
    const workspace = await adapter.loadRequestsWorkspace();
    expect(workspace.cards.map((card) => card.agencyName).sort()).toEqual([
      "Orange County",
      "Seminole County Sheriff"
    ]);
    const sent = workspace.timeline.find((entry) => entry.type === "prr.request.sent" && entry.prrRequestId === "prr_i4_seminole");
    expect(sent?.payload).toMatchObject({ rawMetadata: { trackingId: "SC-2026-0211" } });

    for (const url of ["/api/requests/send", "/api/requests/legal-escalation"]) {
      expect((await handler({ method: "POST", url })).status).toBe(404);
    }
  });

  it("records two responses, a fulfilled close, and a confirmed appeal through the adapter", async () => {
    const handler = openHandler();
    const adapter = createHttpRequestsAdapter({ fetcher: fetcherFor(handler) });
    const imported = await adapter.importSubmittedRequests({
      requests: [routeRequest("prr_i4_sequence"), routeRequest("prr_i4_appeal_route")]
    });
    expect(imported.ok).toBe(true);

    const first = await adapter.recordAgencyResponse({
      prrRequestId: "prr_i4_sequence",
      correspondenceId: "corr_sequence_first",
      provider: "himalaya",
      providerMessageId: "sequence-msg-first",
      subject: "First agency email",
      from: { name: "Records clerk" },
      receivedAt: "2026-05-20",
      evidenceIds: []
    });
    const second = await adapter.recordAgencyResponse({
      prrRequestId: "prr_i4_sequence",
      correspondenceId: "corr_sequence_second",
      provider: "himalaya",
      providerMessageId: "sequence-msg-second",
      subject: "Second agency email",
      from: { name: "Records clerk" },
      receivedAt: "2026-05-21",
      evidenceIds: []
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.autonomousSend).toBe(false);

    const closed = await adapter.recordStatusTransition({
      prrRequestId: "prr_i4_sequence",
      to: "closed",
      closed: { closedAt: "2026-06-02", reason: "fulfilled" }
    });
    expect(closed.ok).toBe(true);
    expect(closed.externalEffect).toBe("none");
    expect(closed.workspace.cards.find((card) => card.prrRequestId === "prr_i4_sequence")?.status).toBe("closed");

    const unconfirmed = await adapter.recordStatusTransition({
      prrRequestId: "prr_i4_appeal_route",
      to: "appealed",
      appeal: {
        appealId: "appeal_route",
        correspondenceId: "corr_appeal_route",
        filedAt: "2026-06-03"
      }
    });
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.diagnostic?.message).toMatch(/explicit human confirmation/i);
    expect(unconfirmed.workspace.cards.find((card) => card.prrRequestId === "prr_i4_appeal_route")?.status).not.toBe("appealed");

    const confirmed = await adapter.recordStatusTransition({
      prrRequestId: "prr_i4_appeal_route",
      to: "appealed",
      confirmHumanRecord: true,
      appeal: {
        appealId: "appeal_route",
        correspondenceId: "corr_appeal_route",
        filedAt: "2026-06-03"
      }
    });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.autonomousSend).toBe(false);
    expect(confirmed.workspace.cards.find((card) => card.prrRequestId === "prr_i4_appeal_route")?.status).toBe("appealed");
  });
});

function routeRequest(prrRequestId: string) {
  return {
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
  };
}

function openHandler() {
  const cwd = mkdtempSync(join(tmpdir(), "cestus-prr-lifecycle-"));
  tempDirs.push(cwd);
  const handler = createAuthenticatedTestHandler({
    config: resolveLocalRuntimeConfig({ cwd, env: {} }),
    actor,
    now
  });
  handlers.push(handler);
  return handler;
}

function fetcherFor(handler: (request: LocalRuntimeRequest) => Promise<LocalRuntimeResponse>): typeof fetch {
  return (async (input, init) => {
    const response = await handler({
      method: init?.method ?? "GET",
      url: String(input),
      headers: headerRecord(init?.headers),
      ...(typeof init?.body === "string" ? { body: init.body } : {})
    });
    return new Response(response.body, { status: response.status, headers: response.headers });
  }) as typeof fetch;
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (headers === undefined) {
    return {};
  }
  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }
  return Object.fromEntries(Object.entries(headers).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]));
}
