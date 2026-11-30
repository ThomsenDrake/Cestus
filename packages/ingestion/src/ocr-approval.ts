import { createHash } from "node:crypto";
import type { KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { extractionFailureMessages } from "./extraction.js";

export function mistralOcrParseJobId(evidenceId: string, approvalEventId: string): string {
  return `parse_ocr_${createHash("sha256").update(`${evidenceId}\n${approvalEventId}`).digest("hex").slice(0, 32)}`;
}

export function hasOcrRejectionAfter(events: readonly KnowledgeEvent[], approval: KnowledgeEventOf<"ingestion.ocr.approved">): boolean {
  const { evidenceId, contentHash } = approval.payload;
  const ocrJobIds = new Set<string>();
  let afterApproval = false;
  for (const event of events) {
    if ((event.type === "ingestion.parse-engine.configured" && event.payload.engine === "mistral-ocr")
      || (event.type === "ingestion.ocr.approved" && event.payload.evidenceId === evidenceId && event.payload.contentHash === contentHash)) {
      ocrJobIds.add(mistralOcrParseJobId(evidenceId, event.id));
    }
    if (afterApproval && event.type === "ingestion.parse.failed" && event.payload.evidenceId === evidenceId
      && event.payload.message === extractionFailureMessages.ocrInvalid && ocrJobIds.has(event.payload.parseJobId)) {
      return true;
    }
    if (event.id === approval.id) afterApproval = true;
  }
  return false;
}
