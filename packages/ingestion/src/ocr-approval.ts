import { createHash } from "node:crypto";
import type { KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { extractionFailureMessages } from "./extraction.js";

type OcrApproval = KnowledgeEventOf<"ingestion.ocr.approved"> | KnowledgeEventOf<"ingestion.parse-engine.configured">;

export function mistralOcrParseJobId(evidenceId: string, approvalEventId: string): string {
  return `parse_ocr_${createHash("sha256").update(`${evidenceId}\n${approvalEventId}`).digest("hex").slice(0, 32)}`;
}

export function hasOcrRejectionAfter(events: readonly KnowledgeEvent[], approval: OcrApproval): boolean {
  const workspaceApprovals: string[] = [];
  const fileApprovals = new Map<string, string[]>();
  let afterApproval = false;
  for (const event of events) {
    if (event.type === "ingestion.parse-engine.configured"
      && event.payload.engine === "mistral-ocr"
      && (approval.type === "ingestion.ocr.approved" || event.payload.workspaceId === approval.payload.workspaceId)) {
      workspaceApprovals.push(event.id);
    }
    if (event.type === "ingestion.ocr.approved"
      && (approval.type === "ingestion.parse-engine.configured"
        || (event.payload.evidenceId === approval.payload.evidenceId && event.payload.contentHash === approval.payload.contentHash))) {
      const ids = fileApprovals.get(event.payload.evidenceId) ?? [];
      ids.push(event.id);
      fileApprovals.set(event.payload.evidenceId, ids);
    }
    if (afterApproval && event.type === "ingestion.parse.failed" && event.payload.message === extractionFailureMessages.ocrInvalid) {
      const { evidenceId, parseJobId } = event.payload;
      if ((approval.type === "ingestion.parse-engine.configured" || evidenceId === approval.payload.evidenceId)
        && [...workspaceApprovals, ...(fileApprovals.get(evidenceId) ?? [])].some((id) => mistralOcrParseJobId(evidenceId, id) === parseJobId)) {
        return true;
      }
    }
    if (event.id === approval.id) afterApproval = true;
  }
  return false;
}
