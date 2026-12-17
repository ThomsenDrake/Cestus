import { describe, expect, it } from "vitest";
import { validateKnowledgeEvent } from "../../ontology/src/contracts.js";
import {
  evaluateReportExport,
  renderReportHtml,
  renderReportMarkdown
} from "../src/report-export.js";
import {
  generatePublishableReportExport,
  previewReportExport,
  recordReportExportChecklist
} from "../src/report-export-service.js";
import {
  mixedReportPacket,
  piiOptIn,
  piiReportEvents,
  piiReportPacket,
  publicReportEvents,
  publicReportPacket,
  reportExportActor,
  seededLedger
} from "./support/report-export-fixture.js";

const statement = "I attest the redaction review and approve publication of this exact report packet.";

describe("report export gates", () => {
  it("renders deterministic markdown and html with findings, timeline, uncertainty, and canonical citations", () => {
    const packet = publicReportPacket();
    const events = publicReportEvents();
    const markdown = renderReportMarkdown(packet, events);
    const html = renderReportHtml(packet, events);

    expect(markdown).toBe(renderReportMarkdown(packet, events));
    expect(html).toBe(renderReportHtml(packet, events));
    expect(markdown).toContain("## Findings");
    expect(markdown).toContain("## Timeline and contradictions");
    expect(markdown).toContain("## Uncertainty");
    expect(markdown).toContain("The agenda date and the later roster date are not the same day.");
    expect(markdown).toContain("The meeting date is recorded, and the follow-up date is still open.");
    expect(markdown).toContain(
      '[1] document: Published council agenda; passage: passage_report_public_001; quote: "The public agenda records the meeting date."'
    );
    expect(html).toContain("<style>");
    expect(html).toContain("document: Published council agenda");
    expect(html).toContain("passage: passage_report_public_001");
    expect(html).toContain("The public agenda records the meeting date.");
    expect(html).not.toMatch(/<script|src=|example\.gov/i);
    expect(markdown).toContain("It was not sent or published.");
  });

  it("blocks unreviewed assertions, quarantined sources, and scanner hits without returning the rendered body", () => {
    const packet = publicReportPacket();
    const unreviewed = evaluateReportExport({
      packet,
      events: publicReportEvents().filter((event) => event.id !== "evt_assertion_report_accepted_001"),
      actorId: reportExportActor.id
    });
    expect(unreviewed.status).toBe("blocked");
    expect(unreviewed.markdown).toBeUndefined();
    expect(unreviewed.reasons.join(" ")).toMatch(/not an accepted human review/);

    const mixed = evaluateReportExport({
      packet: mixedReportPacket(),
      events: publicReportEvents(),
      actorId: reportExportActor.id,
      checklist: {
        checklistId: "chk_mixed_001",
        packetHash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        signedBy: reportExportActor.id,
        signerKind: "human",
        redactionAttested: true,
        publicationApproved: true,
        includedEvidenceIds: ["ev_source_private", "ev_source_public"],
        sensitiveOptIns: [{
          evidenceId: "ev_source_private",
          category: "private",
          approvalId: "human-approve-private-evidence-inclusion",
          rationale: "This opt-in cannot release a quarantine."
        }],
        statement
      }
    });
    expect(JSON.stringify(mixed)).not.toContain("disputed response date");
    expect(mixed.reasons.join(" ")).toMatch(/quarantined, tombstoned, or otherwise unavailable/);

    const flagged = ["pass", "word"].join("");
    const scanned = evaluateReportExport({
      packet,
      actorId: reportExportActor.id,
      events: publicReportEvents().map((event) => event.type === "evidence.ingested" && event.payload.evidenceId === "ev_source_public"
        ? {
          ...event,
          payload: {
            ...event.payload,
            source: { ...event.payload.source, label: `Agenda ${flagged} note` }
          }
        }
        : event)
    });
    expect(scanned.status).toBe("blocked");
    expect(scanned.markdown).toBeUndefined();
    expect(JSON.stringify(scanned)).not.toContain(flagged);
    expect(scanned.reasons).toContain("The rendered report failed the safety scan.");
  });

  it("requires a ledger checklist before a publishable export and rechecks it on generation", async () => {
    const events = publicReportEvents();
    const packet = publicReportPacket(events);
    const ledger = seededLedger(events);
    const before = await ledger.readAll();

    const preview = await previewReportExport({ ledger, actor: reportExportActor, packet });
    expect(preview.evaluation.status).toBe("preview");
    expect(preview.evaluation.publishable).toBe(false);
    expect(preview.evaluation.markdown).toContain("Published council agenda");
    expect(await ledger.readAll()).toHaveLength(before.length);

    const early = await generatePublishableReportExport({
      ledger,
      actor: reportExportActor,
      packet,
      checklistId: "chk_public_report_001"
    });
    expect(early.ok).toBe(false);
    expect(early.evaluation.markdown).toBeUndefined();
    expect((await ledger.readAll()).some((event) => event.type === "report.generated")).toBe(false);

    const recorded = await recordReportExportChecklist({
      ledger,
      actor: reportExportActor,
      checklistId: "chk_public_report_001",
      packet,
      statement,
      redactionAttested: true,
      publicationApproved: true
    });
    expect(recorded.ok).toBe(true);
    expect(recorded.evaluation.markdown).toBeUndefined();
    const afterChecklist = await ledger.readAll();
    expect(afterChecklist.at(-1)?.type).toBe("report.export.checklist.recorded");
    expect(afterChecklist.some((event) => event.type === "report.generated")).toBe(false);

    const generated = await generatePublishableReportExport({
      ledger,
      actor: reportExportActor,
      packet,
      checklistId: "chk_public_report_001"
    });
    expect(generated.ok).toBe(true);
    expect(generated.evaluation.publishable).toBe(true);
    expect(generated.evaluation.markdown).toContain("passage: passage_report_public_001");
    const finalEvents = await ledger.readAll();
    const checklistAt = finalEvents.findIndex((event) => event.type === "report.export.checklist.recorded");
    const reportAt = finalEvents.findIndex((event) => event.type === "report.generated");
    expect(checklistAt).toBeGreaterThanOrEqual(0);
    expect(reportAt).toBeGreaterThan(checklistAt);
    expect(finalEvents.filter((event) => event.type === "report.generated")).toHaveLength(1);

    await generatePublishableReportExport({
      ledger,
      actor: reportExportActor,
      packet,
      checklistId: "chk_public_report_001"
    });
    expect((await ledger.readAll()).filter((event) => event.type === "report.generated")).toHaveLength(1);
  });

  it("refuses a non-human signer and restricted evidence that lacks an explicit opt-in", async () => {
    const events = piiReportEvents();
    const packet = piiReportPacket(events);
    const ledger = seededLedger(events);
    const blocked = await previewReportExport({ ledger, actor: reportExportActor, packet });
    expect(blocked.evaluation.status).toBe("blocked");
    expect(JSON.stringify(blocked)).not.toContain("residential address");

    const systemActor = { id: "actor_system_export", kind: "system" as const, label: "System export" };
    const refused = await recordReportExportChecklist({
      ledger,
      actor: systemActor,
      checklistId: "chk_pii_001",
      packet,
      statement,
      redactionAttested: true,
      publicationApproved: true,
      sensitiveOptIns: [piiOptIn()]
    });
    expect(refused.ok).toBe(false);
    expect((await ledger.readAll()).some((event) => event.type === "report.export.checklist.recorded")).toBe(false);

    const recorded = await recordReportExportChecklist({
      ledger,
      actor: reportExportActor,
      checklistId: "chk_pii_001",
      packet,
      statement,
      redactionAttested: true,
      publicationApproved: true,
      sensitiveOptIns: [piiOptIn()]
    });
    expect(recorded.checklistEventId).toBeDefined();
    const generated = await generatePublishableReportExport({
      ledger,
      actor: reportExportActor,
      packet,
      checklistId: "chk_pii_001"
    });
    expect(generated.evaluation.markdown).toContain("document: County filing excerpt");
    expect(generated.evaluation.markdown).toContain("passage: passage_pii_optin");
    expect(generated.evaluation.html).not.toMatch(/<script/i);

    expect(validateKnowledgeEvent({
      id: "evt_checklist_non_human",
      type: "report.export.checklist.recorded",
      version: 1,
      streamId: "report_export_checklist_chk_non_human",
      sequence: 1,
      context: {
        actor: systemActor,
        occurredAt: "2026-08-04T12:00:00.000Z",
        correlationId: "corr_chk_non_human",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        checklistId: "chk_non_human",
        packetHash: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        runId: "run_report_export_001",
        taskId: "task_report_export_001",
        signedBy: systemActor.id,
        redactionAttested: true,
        publicationApproved: true,
        includedEvidenceIds: ["ev_source_public"],
        sensitiveOptIns: [],
        statement
      }
    }).success).toBe(false);
  });
});
