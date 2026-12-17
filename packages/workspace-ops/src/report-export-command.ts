import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ActorRef } from "../../ontology/src/contracts.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { openReadOnlyEventLedger, SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import {
  createWorkspaceOpsEnvelope,
  type ReportExportDto,
  type WorkspaceOpsEnvelope,
  type WorkspaceRefDto
} from "./contracts.js";
import type { ReportExportOptIn } from "../../agent/src/report-export.js";
import {
  generatePublishableReportExport,
  previewReportExport,
  recordReportExportChecklist
} from "../../agent/src/report-export-service.js";

const emptyHash = `sha256:${"0".repeat(64)}` as const;

export interface ExecuteWorkspaceReportExportInput {
  readonly ledger?: EventLedger;
  readonly ledgerPath?: string;
  readonly workspace?: WorkspaceRefDto;
  readonly packetPath?: string;
  readonly outDir?: string;
  readonly checklistId?: string;
  readonly statement?: string;
  readonly actorId?: string;
  readonly actorLabel?: string;
  readonly optInsPath?: string;
  readonly attestRedaction: boolean;
  readonly approvePublication: boolean;
  readonly overwrite?: boolean;
}

export async function executeWorkspaceReportExport(
  input: ExecuteWorkspaceReportExportInput
): Promise<WorkspaceOpsEnvelope<ReportExportDto>> {
  const recording = input.attestRedaction || input.approvePublication;
  if (input.packetPath === undefined) {
    return envelope(input.workspace, blockedPayload(["Report export requires --packet."]));
  }
  let packet: unknown;
  try {
    packet = JSON.parse(await readFile(input.packetPath, "utf8")) as unknown;
  } catch {
    return envelope(input.workspace, blockedPayload(["The report packet could not be read."]));
  }
  const actor = recording ? actorFrom(input) : previewActor(input);
  if (recording && actor === undefined) {
    return envelope(input.workspace, blockedPayload(["A publishable export requires a human actor id and label."]));
  }
  if (recording && (input.attestRedaction !== true || input.approvePublication !== true || input.checklistId === undefined || input.statement === undefined || input.outDir === undefined)) {
    return envelope(input.workspace, blockedPayload(["A publishable export requires redaction attestation, publication approval, a checklist id, a statement, and --out."]));
  }
  const optIns = await readOptIns(input.optInsPath);
  if (!optIns.ok) return envelope(input.workspace, blockedPayload([optIns.reason]));
  if (recording) {
    const outputProblem = await outputAvailability(input.outDir, input.overwrite === true);
    if (outputProblem !== undefined) return envelope(input.workspace, blockedPayload([outputProblem]));
  }

  const opened = await openLedger(input, recording);
  if (!opened.ok) return envelope(input.workspace, blockedPayload(["The workspace ledger could not be read."]));
  try {
    if (!recording) {
      const preview = await previewReportExport({
        ledger: opened.ledger,
        actor: actor ?? previewActor(input)!,
        packet
      });
      return envelope(input.workspace, {
        schemaVersion: "report-export.v1",
        mode: "preview",
        publishable: false,
        packetHash: preview.evaluation.packetHash,
        reasons: safeReasons(preview.evaluation.reasons)
      }, preview.evaluation.status === "blocked" ? "blocked" : "degraded");
    }
    const signed = actor as ActorRef;
    const recorded = await recordReportExportChecklist({
      ledger: opened.ledger,
      actor: signed,
      checklistId: input.checklistId!,
      packet,
      statement: input.statement!,
      redactionAttested: true,
      publicationApproved: true,
      ...(optIns.value.length === 0 ? {} : { sensitiveOptIns: optIns.value })
    });
    if (recorded.checklistEventId === undefined) {
      return envelope(input.workspace, {
        schemaVersion: "report-export.v1",
        mode: "preview",
        publishable: false,
        packetHash: recorded.evaluation.packetHash,
        reasons: safeReasons(recorded.evaluation.reasons)
      }, "blocked");
    }
    const generated = await previewReportExport({
      ledger: opened.ledger,
      actor: signed,
      packet
    });
    if (!generated.evaluation.publishable || generated.evaluation.markdown === undefined || generated.evaluation.html === undefined) {
      return envelope(input.workspace, {
        schemaVersion: "report-export.v1",
        mode: "preview",
        publishable: false,
        packetHash: generated.evaluation.packetHash,
        reasons: safeReasons(generated.evaluation.reasons),
        ...(recorded.checklistEventId === undefined ? {} : { checklistEventId: recorded.checklistEventId })
      }, "blocked");
    }
    const markdownPath = join(input.outDir!, "report.md");
    const htmlPath = join(input.outDir!, "report.html");
    const flag = input.overwrite === true ? "w" : "wx";
    try {
      await writeFile(markdownPath, generated.evaluation.markdown, { flag });
      await writeFile(htmlPath, generated.evaluation.html, { flag });
    } catch {
      await rm(markdownPath, { force: true });
      await rm(htmlPath, { force: true });
      return envelope(input.workspace, blockedPayload(["The report output path cannot be written."]));
    }
    const committed = await generatePublishableReportExport({
      ledger: opened.ledger,
      actor: signed,
      packet,
      checklistId: input.checklistId!
    });
    if (!committed.ok || committed.reportEventId === undefined) {
      await rm(markdownPath, { force: true });
      await rm(htmlPath, { force: true });
      return envelope(input.workspace, {
        schemaVersion: "report-export.v1",
        mode: "preview",
        publishable: false,
        packetHash: committed.evaluation.packetHash,
        reasons: safeReasons(committed.evaluation.reasons),
        ...(recorded.checklistEventId === undefined ? {} : { checklistEventId: recorded.checklistEventId })
      }, "blocked");
    }
    if (committed.evaluation.markdown !== undefined && committed.evaluation.html !== undefined &&
      (committed.evaluation.markdown !== generated.evaluation.markdown || committed.evaluation.html !== generated.evaluation.html)) {
      await writeFile(markdownPath, committed.evaluation.markdown);
      await writeFile(htmlPath, committed.evaluation.html);
    }
    return envelope(input.workspace, {
      schemaVersion: "report-export.v1",
      mode: "artifact",
      publishable: true,
      packetHash: committed.evaluation.packetHash,
      reasons: safeReasons(committed.evaluation.reasons),
      ...(recorded.checklistEventId === undefined ? {} : { checklistEventId: recorded.checklistEventId }),
      ...(committed.reportEventId === undefined ? {} : { reportEventId: committed.reportEventId }),
      markdownPath: "report.md",
      htmlPath: "report.html"
    }, "ready");
  } catch {
    return envelope(input.workspace, blockedPayload(["The report export could not be completed."]));
  } finally {
    opened.close();
  }
}

async function outputAvailability(outDir: string | undefined, overwrite: boolean): Promise<string | undefined> {
  if (outDir === undefined) return "A publishable export requires redaction attestation, publication approval, a checklist id, a statement, and --out.";
  try {
    const existing = await stat(outDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (existing !== undefined && !existing.isDirectory()) return "The report output path is not a directory.";
    if (existing === undefined) await mkdir(outDir, { recursive: true });
    for (const name of ["report.md", "report.html"]) {
      const present = await stat(join(outDir, name)).then(() => true).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (present && !overwrite) return "The report output already exists. Replacement requires an explicit overwrite.";
    }
    return undefined;
  } catch {
    return "The report output path cannot be written.";
  }
}

function previewActor(input: ExecuteWorkspaceReportExportInput): ActorRef {
  return {
    id: input.actorId ?? "actor_report_preview",
    kind: "human",
    label: input.actorLabel ?? "Report preview"
  };
}

function actorFrom(input: ExecuteWorkspaceReportExportInput): ActorRef | undefined {
  if (input.actorId === undefined || input.actorLabel === undefined) return undefined;
  if (!/^[A-Za-z0-9_.:-]{3,200}$/.test(input.actorId) || input.actorLabel.trim().length === 0) return undefined;
  return { id: input.actorId, kind: "human", label: input.actorLabel };
}

async function readOptIns(path: string | undefined): Promise<
  { ok: true; value: ReportExportOptIn[] } | { ok: false; reason: string }
> {
  if (path === undefined) return { ok: true, value: [] };
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return { ok: false, reason: "Sensitive opt-ins could not be read." };
    return { ok: true, value: parsed as ReportExportOptIn[] };
  } catch {
    return { ok: false, reason: "Sensitive opt-ins could not be read." };
  }
}

async function openLedger(
  input: ExecuteWorkspaceReportExportInput,
  recording: boolean
): Promise<{ ok: true; ledger: EventLedger; close: () => void } | { ok: false }> {
  if (input.ledger !== undefined) return { ok: true, ledger: input.ledger, close: () => undefined };
  if (input.ledgerPath === undefined) return { ok: false };
  try {
    if (!recording) {
      if (!existsSync(input.ledgerPath)) {
        return { ok: true, ledger: emptyLedger(), close: () => undefined };
      }
      const readable = openReadOnlyEventLedger(input.ledgerPath);
      return {
        ok: true,
        ledger: {
          async append() {
            throw new Error("Preview does not append ledger events.");
          },
          async readStream() {
            return [];
          },
          async readAll() {
            return readable.readAll();
          }
        },
        close: () => readable.close()
      };
    }
    const ledger = new SQLiteEventLedger(input.ledgerPath);
    return { ok: true, ledger, close: () => ledger.close() };
  } catch {
    return { ok: false };
  }
}

function emptyLedger(): EventLedger {
  return {
    async append() {
      throw new Error("Preview does not append ledger events.");
    },
    async readStream() {
      return [];
    },
    async readAll() {
      return [];
    }
  };
}

function blockedPayload(reasons: readonly string[]): ReportExportDto {
  return {
    schemaVersion: "report-export.v1",
    mode: "preview",
    publishable: false,
    packetHash: emptyHash,
    reasons: [...reasons]
  };
}

function safeReasons(reasons: readonly string[]): string[] {
  return reasons.filter((reason) => reason.trim().length > 0);
}

function envelope(
  workspace: WorkspaceRefDto | undefined,
  payload: ReportExportDto,
  status: "ready" | "degraded" | "blocked" = payload.publishable ? "ready" : "blocked"
): WorkspaceOpsEnvelope<ReportExportDto> {
  return createWorkspaceOpsEnvelope({
    command: "report export",
    status,
    ...(workspace === undefined ? {} : { workspace }),
    payload
  });
}
