import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import {
  publicReportEvents,
  publicReportPacket,
  reportExportActor,
  seededLedger
} from "../../agent/test/support/report-export-fixture.js";
import { createWorkspaceOpsEnvelope } from "../src/contracts.js";
import { runWorkspaceOpsCli } from "../src/cli.js";
import { executeWorkspaceReportExport } from "../src/report-export-command.js";

const statement = "I attest the redaction review and approve publication of this exact report packet.";

describe("report export command", () => {
  it("dispatches report export and writes an artifact only after the checklist", async () => {
    const lines: string[] = [];
    const exitCode = await runWorkspaceOpsCli(["report", "export", "--root", "/workspace"], {
      stdout: (line) => lines.push(line),
      operations: {
        reportExport: async () => createWorkspaceOpsEnvelope({
          command: "report export",
          status: "blocked",
          payload: {
            schemaVersion: "report-export.v1",
            mode: "preview",
            publishable: false,
            packetHash: `sha256:${"0".repeat(64)}`,
            reasons: ["Report export requires --packet."]
          }
        })
      }
    });
    expect(exitCode).toBe(3);
    expect(JSON.parse(lines.join(""))).toMatchObject({ command: "report export", status: "blocked" });

    const events = publicReportEvents();
    const packet = publicReportPacket(events);
    const ledger = seededLedger(events);
    const root = mkdtempSync(join(tmpdir(), "cestus-report-export-cmd-"));
    const packetPath = join(root, "packet.json");
    const outDir = join(root, "out");
    await writeFile(packetPath, JSON.stringify(packet));
    try {
      const preview = await executeWorkspaceReportExport({
        ledger,
        packetPath,
        outDir,
        attestRedaction: false,
        approvePublication: false
      });
      expect(preview.status).toBe("degraded");
      expect(preview.payload).toMatchObject({ mode: "preview", publishable: false });
      expect((await ledger.readAll()).some((event) => event.type === "report.generated")).toBe(false);

      const artifact = await executeWorkspaceReportExport({
        ledger,
        packetPath,
        outDir,
        checklistId: "chk_cli_report_001",
        statement,
        actorId: reportExportActor.id,
        actorLabel: reportExportActor.label,
        attestRedaction: true,
        approvePublication: true
      });
      expect(artifact.status).toBe("ready");
      expect(artifact.payload).toMatchObject({ mode: "artifact", publishable: true, markdownPath: "report.md", htmlPath: "report.html" });
      const markdown = readFileSync(join(outDir, "report.md"), "utf8");
      expect(markdown).toContain("document: Published council agenda");
      expect(markdown).toContain("passage: passage_report_public_001");
      expect(readFileSync(join(outDir, "report.html"), "utf8")).toContain("<style>");
      const finalEvents = await ledger.readAll();
      expect(finalEvents.findIndex((event) => event.type === "report.generated"))
        .toBeGreaterThan(finalEvents.findIndex((event) => event.type === "report.export.checklist.recorded"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
