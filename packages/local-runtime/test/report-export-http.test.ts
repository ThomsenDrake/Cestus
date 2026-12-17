import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  publicReportEvents,
  publicReportPacket,
  reportExportActor,
  seededLedger
} from "../../agent/test/support/report-export-fixture.js";
import { resolveLocalRuntimeConfig } from "../src/config.js";
import { registerReportExportRoutes } from "../src/report-export-http-routes.js";
import { createAuthenticatedTestHandler } from "./support/authenticated-handler.js";

const statement = "I attest the redaction review and approve publication of this exact report packet.";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("report export HTTP routes", () => {
  it("keeps preview, checklist, and artifact generation in causal order", async () => {
    const events = publicReportEvents();
    const packet = publicReportPacket(events);
    const ledger = seededLedger(events);
    const handle = registerReportExportRoutes({ ledger, actor: reportExportActor });

    const preview = await handle({
      method: "POST",
      url: "/api/reports/export/preview",
      body: JSON.stringify({ packet })
    });
    expect(preview?.status).toBe(200);
    const previewBody = JSON.parse(preview!.body);
    expect(previewBody).toMatchObject({ publishable: false, status: "preview" });
    expect(previewBody.markdown).toContain("document: Published council agenda");
    expect((await ledger.readAll()).some((event) => event.type === "report.generated")).toBe(false);

    const early = await handle({
      method: "POST",
      url: "/api/reports/export",
      body: JSON.stringify({ packet, checklistId: "chk_http_report_001" })
    });
    expect(early?.status).toBe(409);
    expect(early!.body).not.toContain("Published council agenda");
    expect((await ledger.readAll()).some((event) => event.type === "report.generated")).toBe(false);

    const checklist = await handle({
      method: "POST",
      url: "/api/reports/export/checklist",
      body: JSON.stringify({
        packet,
        checklistId: "chk_http_report_001",
        statement,
        redactionAttested: true,
        publicationApproved: true
      })
    });
    expect(checklist?.status).toBe(200);
    expect(checklist!.body).not.toContain("The public agenda records the meeting date.");
    const afterChecklist = await ledger.readAll();
    expect(afterChecklist.at(-1)?.type).toBe("report.export.checklist.recorded");

    const exported = await handle({
      method: "POST",
      url: "/api/reports/export",
      body: JSON.stringify({ packet, checklistId: "chk_http_report_001" })
    });
    expect(exported?.status).toBe(200);
    const exportedBody = JSON.parse(exported!.body);
    expect(exportedBody.publishable).toBe(true);
    expect(exportedBody.markdown).toContain("passage: passage_report_public_001");
    expect(exportedBody.html).toContain("<style>");
    expect(exportedBody.html).not.toMatch(/<script/i);
    const finalEvents = await ledger.readAll();
    expect(finalEvents.findIndex((event) => event.type === "report.generated"))
      .toBeGreaterThan(finalEvents.findIndex((event) => event.type === "report.export.checklist.recorded"));
  });

  it("is mounted on the local runtime handler and does not publish by itself", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cestus-report-export-"));
    dirs.push(cwd);
    const handler = createAuthenticatedTestHandler({
      config: resolveLocalRuntimeConfig({ cwd, env: {} }),
      actor: reportExportActor,
      now: () => "2026-08-04T12:00:00.000Z"
    });
    try {
      const response = await handler({
        method: "POST",
        url: "/api/reports/export/preview",
        body: JSON.stringify({})
      });
      expect(response.status).toBe(400);
      expect(response.body).not.toContain("report.generated");
    } finally {
      await handler.close();
    }
  });
});
