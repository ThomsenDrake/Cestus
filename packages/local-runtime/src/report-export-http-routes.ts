import { z } from "zod";
import type { ActorRef } from "../../ontology/src/contracts.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { governanceExportApprovalIds } from "../../ontology/src/governance-export-preview.js";
import {
  generatePublishableReportExport,
  previewReportExport,
  recordReportExportChecklist,
  type ReportExportActionResult
} from "../../agent/src/report-export-service.js";
import type { LocalRuntimeRequest, LocalRuntimeResponse } from "./http-handler.js";

const optInSchema = z.object({
  evidenceId: z.string().regex(/^ev_[a-zA-Z0-9_-]+$/),
  category: z.enum([
    "private",
    "source-identity",
    "credential-risk",
    "export-restricted",
    "other-unsafe",
    "quarantine",
    "tombstoned"
  ]),
  approvalId: z.enum(governanceExportApprovalIds),
  rationale: z.string().min(1)
}).strict();

const packetBodySchema = z.object({
  packet: z.unknown()
}).strict();

const checklistBodySchema = packetBodySchema.extend({
  checklistId: z.string().regex(/^chk_[a-zA-Z0-9_-]+$/),
  statement: z.string().min(1),
  redactionAttested: z.literal(true),
  publicationApproved: z.literal(true),
  sensitiveOptIns: z.array(optInSchema).optional()
}).strict();

const exportBodySchema = packetBodySchema.extend({
  checklistId: z.string().regex(/^chk_[a-zA-Z0-9_-]+$/)
}).strict();

export interface ReportExportRouteDependencies {
  readonly ledger: EventLedger;
  readonly actor: ActorRef;
  readonly syncAfterCommit?: (() => Promise<unknown>) | undefined;
}

export function registerReportExportRoutes(
  dependencies: ReportExportRouteDependencies
): (request: LocalRuntimeRequest) => Promise<LocalRuntimeResponse | undefined> {
  return async (request) => {
    const path = new URL(request.url, "http://localhost").pathname;
    if (path !== "/api/reports/export" && path !== "/api/reports/export/preview" && path !== "/api/reports/export/checklist") {
      return undefined;
    }
    if (request.method !== "POST") {
      return json(405, { ok: false, reasons: ["Report export routes accept POST only."] });
    }
    const body = parseBody(request.body);
    if (!body.ok) return json(400, { ok: false, reasons: ["Request body must be valid JSON."] });

    if (path === "/api/reports/export/preview") {
      const parsed = packetBodySchema.safeParse(body.value);
      if (!parsed.success) return json(400, { ok: false, reasons: ["Report export requires a local report packet."] });
      const preview = await previewReportExport({
        ledger: dependencies.ledger,
        actor: dependencies.actor,
        packet: parsed.data.packet
      });
      return json(preview.statusCode, responseBody(preview));
    }

    if (path === "/api/reports/export/checklist") {
      const parsed = checklistBodySchema.safeParse(body.value);
      if (!parsed.success) {
        return json(400, { ok: false, reasons: ["The checklist requires an explicit human redaction attestation and publication approval."] });
      }
      const recorded = await recordReportExportChecklist({
        ledger: dependencies.ledger,
        actor: dependencies.actor,
        checklistId: parsed.data.checklistId,
        packet: parsed.data.packet,
        statement: parsed.data.statement,
        redactionAttested: parsed.data.redactionAttested,
        publicationApproved: parsed.data.publicationApproved,
        ...(parsed.data.sensitiveOptIns === undefined ? {} : { sensitiveOptIns: parsed.data.sensitiveOptIns })
      });
      return json(recorded.statusCode, await committedBody(dependencies, recorded));
    }

    const parsed = exportBodySchema.safeParse(body.value);
    if (!parsed.success) return json(400, { ok: false, reasons: ["A publishable export requires the checklist id and the local report packet."] });
    const generated = await generatePublishableReportExport({
      ledger: dependencies.ledger,
      actor: dependencies.actor,
      packet: parsed.data.packet,
      checklistId: parsed.data.checklistId
    });
    return json(generated.statusCode, await committedBody(dependencies, generated));
  };
}

async function committedBody(
  dependencies: ReportExportRouteDependencies,
  result: ReportExportActionResult
): Promise<Record<string, unknown>> {
  const body = responseBody(result);
  if (!result.ok || dependencies.syncAfterCommit === undefined) return body;
  if (result.checklistEventId === undefined && result.reportEventId === undefined) return body;
  const helixSync = await dependencies.syncAfterCommit();
  return helixSync === undefined ? body : { ...body, helixSync };
}

function responseBody(result: ReportExportActionResult): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ok: result.ok,
    schemaVersion: "report-export.v1",
    status: result.evaluation.status,
    publishable: result.evaluation.publishable,
    packetHash: result.evaluation.packetHash,
    reasons: result.evaluation.reasons
  };
  if (result.checklistEventId !== undefined) body.checklistEventId = result.checklistEventId;
  if (result.reportEventId !== undefined) body.reportEventId = result.reportEventId;
  if (result.evaluation.status !== "blocked") {
    if (result.evaluation.markdown !== undefined) body.markdown = result.evaluation.markdown;
    if (result.evaluation.html !== undefined) body.html = result.evaluation.html;
  }
  return body;
}

function parseBody(body: string | undefined): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: body === undefined || body.trim() === "" ? {} : JSON.parse(body) };
  } catch {
    return { ok: false };
  }
}

function json(status: number, body: unknown): LocalRuntimeResponse {
  return Object.freeze({
    status,
    headers: Object.freeze({ "content-type": "application/json; charset=utf-8" }),
    body: JSON.stringify(body)
  });
}
