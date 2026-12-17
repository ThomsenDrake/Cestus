import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import type { AppendableKnowledgeEvent, KnowledgeEvent } from "../../ontology/src/contracts.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { assembleLocalReportPacket } from "../src/report-builder-workflow.js";
import { hashReportPacket } from "../src/report-export.js";
import {
  generatePublishableReportExport,
  previewReportExport,
  recordReportExportChecklist
} from "../src/report-export-service.js";
import { executeWorkspaceReportExport } from "../../workspace-ops/src/report-export-command.js";
import { registerReportExportRoutes } from "../../local-runtime/src/report-export-http-routes.js";
import {
  hashChar,
  piiOptIn,
  piiReportEvents,
  piiReportPacket,
  publicReportEvents,
  publicReportPacket,
  reportExportActor,
  seededLedger
} from "./support/report-export-fixture.js";

const statement = "I attest the redaction review and approve publication of this exact report packet.";
const sourceQuote = "The council met on 4 August 2026.";

describe("report export review gaps", () => {
  it("cites the ledger quote and locator and refuses a legacy source that has neither", async () => {
    const events = groundedPublicEvents();
    const packet = publicReportPacket(events);
    const ledger = seededLedger(events);
    await recordReportExportChecklist({
      ledger, actor: reportExportActor, checklistId: "chk_grounded_001", packet, statement,
      redactionAttested: true, publicationApproved: true
    });
    const generated = await generatePublishableReportExport({
      ledger, actor: reportExportActor, packet, checklistId: "chk_grounded_001"
    });
    const markdown = generated.evaluation.markdown ?? "";
    expect(markdown).toContain(`document: Published council agenda`);
    expect(markdown).toContain(`locator: utf16:0-${sourceQuote.length}`);
    expect(markdown).toContain(`quote: ${JSON.stringify(sourceQuote)}`);
    expect(markdown).not.toContain("passage_report_public_001");
    expect(markdown).not.toContain(`quote: ${JSON.stringify("The public agenda records the meeting date.")}`);

    const legacyEvents = publicReportEvents().map((event) => {
      if (event.type !== "assertion.proposed") return event;
      const payload = { ...event.payload };
      delete payload.grounding;
      return { ...event, payload };
    });
    const legacy = publicReportPacket(legacyEvents);
    const legacyLedger = seededLedger(legacyEvents);
    await recordReportExportChecklist({
      ledger: legacyLedger, actor: reportExportActor, checklistId: "chk_legacy_001", packet: legacy, statement,
      redactionAttested: true, publicationApproved: true
    });
    const refused = await generatePublishableReportExport({
      ledger: legacyLedger, actor: reportExportActor, packet: legacy, checklistId: "chk_legacy_001"
    });
    expect(refused.evaluation.publishable).toBe(false);
    expect(refused.evaluation.markdown).toBeUndefined();
    expect(refused.evaluation.reasons.join(" ")).toMatch(/quote or locator/i);
    expect((await legacyLedger.readAll()).some((event) => event.type === "report.generated")).toBe(false);
  });

  it("rejects a packet that cites a public evidence id for quarantined evidence", async () => {
    const quote = "The restricted filing names a response date.";
    const events = groundedPrivateEvents(quote);
    const packet = assembleLocalReportPacket({
      runId: "run_report_export_001",
      taskId: "task_report_export_001",
      generatedAt: "2026-08-04T12:00:00.000Z",
      governanceEvents: events,
      requestedEvidenceIds: ["ev_source_private"],
      acceptedAssertions: [{
        assertionId: "as_report_public_001",
        evidenceId: "ev_source_private",
        evidenceContentHash: hashChar("2"),
        proposedByEventId: "evt_assertion_report_proposed_001",
        acceptedByEventId: "evt_assertion_report_accepted_001",
        sourceEventIds: [
          "evt_assertion_report_accepted_001",
          "evt_assertion_report_proposed_001",
          "evt_ingest_governance_private"
        ],
        safeStatement: "A reviewed note records the response date."
      }],
      reviewedClaims: [],
      passages: [{
        passageId: "passage_report_private_swap_001",
        sectionId: "section_findings",
        sectionTitle: "Findings",
        text: "A reviewed note records the response date.",
        sourceRefs: ["as_report_public_001"]
      }],
      uncertaintyNotes: [],
      contradictionCandidates: []
    });
    const swapped = JSON.parse(JSON.stringify(packet)) as {
      citationMap: Array<{ evidenceCitations: Array<{ evidenceId: string; contentHash: `sha256:${string}` }> }>;
    };
    swapped.citationMap[0]!.evidenceCitations = [{ evidenceId: "ev_source_public", contentHash: hashChar("1") }];
    const evaluation = (await previewReportExport({ ledger: seededLedger(events), actor: reportExportActor, packet: swapped })).evaluation;
    expect(evaluation.status).toBe("blocked");
    expect(evaluation.markdown).toBeUndefined();
    expect(JSON.stringify(evaluation)).not.toContain(quote);
  });

  it("rechecks acceptance before committing the generated report", async () => {
    const events = groundedPublicEvents();
    const packet = publicReportPacket(events);
    const prepared = seededLedger(events);
    await recordReportExportChecklist({
      ledger: prepared, actor: reportExportActor, checklistId: "chk_revoke_001", packet, statement,
      redactionAttested: true, publicationApproved: true
    });
    const accepted = await prepared.readAll();
    const revoked = accepted.filter((event) => event.id !== "evt_assertion_report_accepted_001");
    const appended: AppendableKnowledgeEvent[] = [];
    let reads = 0;
    const ledger: EventLedger = {
      async readAll() {
        reads += 1;
        return reads === 1 ? accepted : revoked;
      },
      async readStream(streamId) {
        return (await this.readAll()).filter((event) => event.streamId === streamId);
      },
      async append(event) {
        appended.push(event);
        return { ...event, id: "evt_should_not_exist", sequence: 1 } as KnowledgeEvent;
      }
    };
    const generated = await generatePublishableReportExport({
      ledger, actor: reportExportActor, packet, checklistId: "chk_revoke_001"
    });
    expect(generated.ok).toBe(false);
    expect(appended.some((event) => event.type === "report.generated")).toBe(false);
    expect(reads).toBeGreaterThan(1);
  });

  it("matches a checklist retry by opt-in value and keeps each category rationale", async () => {
    const events = twoCategoryEvents();
    const packet = piiReportPacket(events);
    const ledger = seededLedger(events);
    const first = reorderedOptIn(piiOptIn());
    const recorded = await recordReportExportChecklist({
      ledger, actor: reportExportActor, checklistId: "chk_optin_order_001", packet, statement,
      redactionAttested: true, publicationApproved: true,
      sensitiveOptIns: [first, sourceOptIn()]
    });
    expect(recorded.ok).toBe(true);
    const retried = await recordReportExportChecklist({
      ledger, actor: reportExportActor, checklistId: "chk_optin_order_001", packet, statement,
      redactionAttested: true, publicationApproved: true,
      sensitiveOptIns: [sourceOptIn(), reorderedOptIn(piiOptIn())]
    });
    expect(retried.ok).toBe(true);
    expect((await ledger.readAll()).filter((event) => event.type === "report.export.checklist.recorded")).toHaveLength(1);

    const generated = await generatePublishableReportExport({
      ledger, actor: reportExportActor, packet, checklistId: "chk_optin_order_001"
    });
    const report = (await ledger.readAll()).find((event) => event.type === "report.generated");
    expect(generated.ok).toBe(true);
    expect(report?.type).toBe("report.generated");
    if (report?.type !== "report.generated") return;
    expect(report.payload.sensitiveOptIns).toEqual(expect.arrayContaining([
      expect.objectContaining({ tag: "contains_pii", rationale: piiOptIn().rationale }),
      expect.objectContaining({ tag: "source_identity", rationale: sourceOptIn().rationale })
    ]));
    expect(report.payload.sensitiveOptIns.find((optIn) => optIn.tag === "source_identity")?.rationale)
      .not.toBe(piiOptIn().rationale);
  });

  it("does not append a generated report when the output path cannot be written or already exists", async () => {
    const events = groundedPublicEvents();
    const packet = publicReportPacket(events);
    const root = mkdtempSync(join(tmpdir(), "cestus-report-out-"));
    const packetPath = join(root, "packet.json");
    const blockedOut = join(root, "not-a-directory");
    writeFileSync(blockedOut, "occupied");
    await writeFile(packetPath, JSON.stringify(packet));
    const ledger = seededLedger(events);
    try {
      const blocked = await executeWorkspaceReportExport({
        ledger, packetPath, outDir: blockedOut, checklistId: "chk_bad_out_001", statement,
        actorId: reportExportActor.id, actorLabel: reportExportActor.label,
        attestRedaction: true, approvePublication: true
      });
      expect(blocked.status).toBe("blocked");
      expect((await ledger.readAll()).some((event) => event.type === "report.generated")).toBe(false);

      const outDir = join(root, "out");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(outDir);
      writeFileSync(join(outDir, "report.md"), "keep this file");
      const occupied = await executeWorkspaceReportExport({
        ledger, packetPath, outDir, checklistId: "chk_occupied_001", statement,
        actorId: reportExportActor.id, actorLabel: reportExportActor.label,
        attestRedaction: true, approvePublication: true
      });
      expect(occupied.status).toBe("blocked");
      expect(readFileSync(join(outDir, "report.md"), "utf8")).toBe("keep this file");
      expect((await ledger.readAll()).some((event) => event.type === "report.generated")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("report export HTTP review gaps", () => {
  it("returns the preview status for a malformed packet and syncs only after an append", async () => {
    const events = groundedPublicEvents();
    const packet = publicReportPacket(events);
    const ledger = seededLedger(events);
    const syncs: string[] = [];
    const handle = registerReportExportRoutes({
      ledger,
      actor: reportExportActor,
      syncAfterCommit: async () => {
        syncs.push("sync");
        return { ok: true as const };
      }
    });
    const malformed = await handle({
      method: "POST",
      url: "/api/reports/export/preview",
      body: JSON.stringify({ packet: { schemaVersion: "not-a-packet" } })
    });
    expect(malformed?.status).toBe(400);
    expect(syncs).toEqual([]);

    const preview = await handle({
      method: "POST",
      url: "/api/reports/export/preview",
      body: JSON.stringify({ packet })
    });
    expect(preview?.status).toBe(200);
    expect(syncs).toEqual([]);
    expect((await ledger.readAll()).some((event) => event.type === "report.export.checklist.recorded")).toBe(false);

    const checklist = await handle({
      method: "POST",
      url: "/api/reports/export/checklist",
      body: JSON.stringify({
        packet, checklistId: "chk_sync_001", statement,
        redactionAttested: true, publicationApproved: true
      })
    });
    expect(checklist?.status).toBe(200);
    expect(syncs).toEqual(["sync"]);
    expect(hashReportPacket(packet)).toMatch(/^sha256:/);
  });
});

function groundedPublicEvents(): KnowledgeEvent[] {
  return publicReportEvents().map((event) => {
    if (event.type !== "assertion.proposed" || event.payload.assertionId !== "as_report_public_001") return event;
    return {
      ...event,
      payload: {
        ...event.payload,
        grounding: {
          claimKind: "documented-fact" as const,
          sourceActor: null,
          asOfDate: null,
          quote: sourceQuote,
          startUtf16: 0,
          endUtf16: sourceQuote.length
        }
      }
    };
  });
}

function groundedPrivateEvents(quote: string): KnowledgeEvent[] {
  return publicReportEvents().map((event) => {
    if (event.type === "assertion.proposed" && event.payload.assertionId === "as_report_public_001") {
      return {
        ...event,
        context: { ...event.context, causationId: "evt_ingest_governance_private" },
        payload: {
          ...event.payload,
          evidenceId: "ev_source_private",
          grounding: {
            claimKind: "documented-fact" as const,
            sourceActor: null,
            asOfDate: null,
            quote,
            startUtf16: 0,
            endUtf16: quote.length
          }
        }
      };
    }
    if (event.type === "assertion.accepted" && event.payload.assertionId === "as_report_public_001") {
      return event;
    }
    return event;
  }).concat();
}

function twoCategoryEvents(): KnowledgeEvent[] {
  return piiReportEvents().map((event) => {
    if (event.id !== "evt_review_pii_optin" || event.type !== "evidence.governance.reviewed") return event;
    return {
      ...event,
      payload: {
        ...event.payload,
        decisions: [
          ...event.payload.decisions,
          { tag: "source_identity" as const, action: "add" as const, rationale: "The filing also identifies a person." }
        ]
      }
    };
  });
}

function sourceOptIn() {
  return {
    evidenceId: "ev_source_pii_optin",
    category: "source-identity" as const,
    approvalId: "human-approve-source-identity-inclusion" as const,
    rationale: "The person approved naming the source for this filing."
  };
}

function reorderedOptIn(optIn: ReturnType<typeof piiOptIn>) {
  return JSON.parse(`{"rationale":${JSON.stringify(optIn.rationale)},"approvalId":${JSON.stringify(optIn.approvalId)},"category":${JSON.stringify(optIn.category)},"evidenceId":${JSON.stringify(optIn.evidenceId)}}`) as ReturnType<typeof piiOptIn>;
}
