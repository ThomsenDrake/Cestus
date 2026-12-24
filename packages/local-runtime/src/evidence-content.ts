import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { extractionArtifactSchema, extractionMediaType, type ExtractionArtifact } from "../../ontology/src/extraction-contracts.js";
import { knowledgeCitationSchema, type KnowledgeCitation } from "../../ontology/src/knowledge-contracts.js";
import type { MountedWorkspace } from "../../ingestion/src/mount-contract.js";
import { buildEvidenceItem, buildEvidenceWorkspaceDto, type EvidenceItemDto } from "../../ingestion/src/read-api.js";
import { isXlsxWorkbookBytes } from "../../ingestion/src/media-type.js";
import { mergeTabularRowCellsLossless, tabularRowChunkGroupKey } from "../../ontology/src/knowledge-table.js";
import { readXlsxSheets } from "../../ingestion/src/xlsx-workbook.js";
import { type ActorRef, type EvidenceDerivation, type KnowledgeEvent, type KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { containsCredentialShapedEvidenceText, credentialShapedEvidenceRegions } from "../../ontology/src/evidence-service.js";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import { activeGovernancePolicyRef } from "../../ontology/src/governance-read-model.js";
import { restrictedExportTags } from "../../ontology/src/governance-policy.js";
import { ledgerWatermarkFromEvents } from "../../ontology/src/helix-watermark.js";
import type { KnowledgeCitationSnapshot } from "../../ontology/src/knowledge-service.js";

export class EvidenceContentError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
type Hash = `sha256:${string}`;
const hash = (value: string | Buffer) => `sha256:${createHash("sha256").update(value).digest("hex")}` as Hash;
const xlsxMediaType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// Request-scoped projection only. A snapshot never survives a request or grants
// authority after an awaited storage read without a fresh ledger check.
export function evidenceAccess(events: readonly KnowledgeEvent[]) {
  const items = new Map(buildEvidenceWorkspaceDto(events).items.map(item => [item.evidenceId, item]));
  const redacted = new Set(events.filter(event => event.type === "evidence.redaction.applied").map(event => event.payload.evidenceId));
  return { items, authorize(evidenceId: string, actor: ActorRef): EvidenceItemDto {
    return requireEvidenceAccess(evidenceId, actor, items.get(evidenceId), redacted.has(evidenceId));
  } };
}

export function authorizeEvidence(events: readonly KnowledgeEvent[], evidenceId: string, actor: ActorRef): EvidenceItemDto {
  return requireEvidenceAccess(evidenceId, actor, buildEvidenceItem(events, evidenceId),
    events.some(event => event.type === "evidence.redaction.applied" && event.payload.evidenceId === evidenceId));
}

function requireEvidenceAccess(evidenceId: string, actor: ActorRef, item: EvidenceItemDto | undefined, redacted: boolean): EvidenceItemDto {
  if (actor.kind !== "human" || !/^ev_[A-Za-z0-9_-]+$/.test(evidenceId)) throw new EvidenceContentError(403, "Evidence access is not authorized.");
  if (!item?.contentHash || !item.selectableForAssertionCandidate || item.governanceTags.some(tag => tag.tag === "credential_risk" && tag.status === "active") || redacted) {
    throw new EvidenceContentError(403, "Content is unavailable under current provenance or governance. Review the evidence; redacted views require a supported safe derivative.");
  }
  return item;
}

async function recheckEvidenceAccess(workspace: MountedWorkspace, events: readonly KnowledgeEvent[], evidenceId: string, actor: ActorRef, head = ledgerWatermarkFromEvents(events)) {
  if (!workspace.ledger.readTail) {
    authorizeEvidence(await workspace.ledger.readAll(), evidenceId, actor);
    return;
  }
  const tail = await workspace.ledger.readTail(head.revision, head);
  if (tail.events.length) authorizeEvidence([...events, ...tail.events], evidenceId, actor);
}

async function loadExtraction(workspace: MountedWorkspace, source: { evidenceId: string; contentHash?: string }, event: KnowledgeEventOf<"ingestion.parse.completed">) {
  if (event.payload.outputMediaType !== extractionMediaType) throw new EvidenceContentError(409, "This legacy derivative has no precise source locations. Run a supported extraction.");
  const bytes = await workspace.derivativeStore.get(event.payload.outputHash as Hash);
  const artifact = extractionArtifactSchema.parse(JSON.parse(bytes.toString("utf8")));
  if (artifact.evidenceId !== source.evidenceId || artifact.sourceContentHash !== source.contentHash || artifact.extractionId !== event.payload.parseJobId) throw new EvidenceContentError(409, "Extraction provenance does not match the original.");
  return artifact;
}

async function exactExcerpts(workspace: MountedWorkspace, events: readonly KnowledgeEvent[], actor: ActorRef, derivation: EvidenceDerivation) {
  const source = authorizeEvidence(events, derivation.evidenceId, actor);
  const parent = events.find(event => event.type === "evidence.ingested" && event.payload.evidenceId === derivation.evidenceId);
  const completed = events.find(event => event.type === "ingestion.parse.completed" && event.payload.evidenceId === derivation.evidenceId && event.payload.parseJobId === derivation.extractionId && event.payload.outputHash === derivation.extractionHash);
  if (parent?.type !== "evidence.ingested" || parent.payload.derivation || completed?.type !== "ingestion.parse.completed" ||
    restrictedExportTags.some(tag => source.governanceTags.some(entry => entry.tag === tag && entry.status === "active"))) {
    throw new EvidenceContentError(403, "The source is not available for excerpt creation.");
  }
  await workspace.blobStore.get(parent.payload.contentHash as Hash);
  const extraction = await loadExtraction(workspace, source, completed);
  const documentRegions = credentialShapedEvidenceRegions(extraction.text);
  const passageStarts: number[] = [];
  let documentCursor = 0;
  for (const passage of extraction.passages) {
    passageStarts.push(documentCursor);
    documentCursor += passage.text.length + 2;
  }
  const blocked = () => new EvidenceContentError(403, "Content requires credential-risk review before reading or search.");
  if (documentRegions.length && extraction.passages.map(passage => passage.text).join("\n\n") !== extraction.text) throw blocked();
  let cursor = 0;
  const seen = new Set<string>();
  const passages: ExtractionArtifact["passages"] = derivation.excerpts.map((excerpt, index) => {
    const original = extraction.passages[excerpt.passageIndex]?.text;
    const raw = Buffer.from(original ?? "", "utf8");
    const bytes = raw.subarray(excerpt.startByte, excerpt.endByte);
    const text = bytes.toString("utf8");
    const prefix = raw.subarray(0, excerpt.startByte).toString("utf8");
    const key = `${excerpt.passageIndex}:${excerpt.startByte}:${excerpt.endByte}`;
    if (original === undefined || seen.has(key) || excerpt.endByte > raw.length || !text.trim() ||
      !Buffer.from(text, "utf8").equals(bytes) || hash(raw) !== excerpt.passageHash || hash(bytes) !== excerpt.excerptHash) {
      throw new EvidenceContentError(409, "Excerpt does not match a contiguous UTF-8 span of the stored source passage.");
    }
    const documentStart = passageStarts[excerpt.passageIndex]! + prefix.length;
    if (credentialShapedEvidenceRegions(original).some(region => region.start < prefix.length + text.length && region.end > prefix.length) ||
      documentRegions.some(region => region.start < documentStart + text.length && region.end > documentStart)) {
      throw blocked();
    }
    seen.add(key);
    const start = cursor;
    cursor += text.length + 2;
    return { text, locator: { kind: "text", block: index + 1, start, end: start + text.length } };
  });
  const text = passages.map(passage => passage.text).join("\n\n");
  if (containsCredentialShapedEvidenceText(text)) throw blocked();
  return { text, passages, completed, parent };
}

export async function readEvidenceContent(workspace: MountedWorkspace, actor: ActorRef, evidenceId: string, extractionId?: string) {
  const events = await workspace.ledger.readAll();
  const item = authorizeEvidence(events, evidenceId, actor);
  const content = await readContentFromSnapshot(workspace, events, item, actor, extractionId);
  await recheckEvidenceAccess(workspace, events, evidenceId, actor);
  return content;
}

async function readContentFromSnapshot(workspace: MountedWorkspace, events: readonly KnowledgeEvent[], item: EvidenceItemDto, actor: ActorRef, extractionId?: string) {
  const evidenceId = item.evidenceId;
  // Validate canonical original before returning any derivative or snippet.
  const original = await workspace.blobStore.get(item.contentHash as Hash);
  const ingestion = events.find(event => event.type === "evidence.ingested" && event.payload.evidenceId === evidenceId);
  const derivation = ingestion?.type === "evidence.ingested" ? ingestion.payload.derivation : undefined;
  const completed = events.filter(event => event.type === "ingestion.parse.completed" && event.payload.evidenceId === evidenceId);
  const selected = extractionId === undefined ? completed.at(-1) : completed.find(event => event.type === "ingestion.parse.completed" && event.payload.parseJobId === extractionId);
  if (extractionId !== undefined && !selected) throw new EvidenceContentError(404, "This extraction does not belong to the selected evidence.");
  let extraction: ExtractionArtifact | undefined;
  let extractionHash: Hash | undefined;
  if (selected?.type === "ingestion.parse.completed") {
    extraction = await loadExtraction(workspace, item, selected);
    if (containsCredentialShapedEvidenceText(extraction.text)) throw new EvidenceContentError(403, "Content requires credential-risk review before reading or search.");
    const screenedHeaders = new Set<string>();
    const screenHeader = (header: string) => {
      if (screenedHeaders.has(header)) return;
      screenedHeaders.add(header);
      if (containsCredentialShapedEvidenceText(header)) throw new EvidenceContentError(403, "Content requires credential-risk review before reading or search.");
    };
    const screenTableHeader = ({ sheet, headers, columnStart }: { sheet: string; headers: readonly string[]; columnStart: number }) => {
      screenHeader(sheet);
      headers.forEach(screenHeader);
      screenHeader(headers.join(" "));
      screenHeader(headers.filter((header, index) => header !== `Column ${columnStart + index}`).join(" "));
    };
    for (const header of extraction.tableHeaders ?? []) {
      screenTableHeader(header);
      if (header.declaredHeaders) {
        const names = header.declaredHeaders.map(({ name }) => name);
        names.forEach(screenHeader);
        screenHeader(names.join(" "));
      }
    }
    const chunkGroups = new Map<string, { chunkIndex?: number | undefined; cells: readonly { column: number; header: string; value: string }[] }[]>();
    for (const { locator } of extraction.passages) {
      if ((locator.kind !== "csv" && locator.kind !== "xlsx") || !("headerRow" in locator)) continue;
      if (locator.headers !== undefined) {
        screenTableHeader({ sheet: locator.sheet, headers: locator.headers, columnStart: locator.columnStart });
      }
      const groupKey = tabularRowChunkGroupKey(locator);
      if (groupKey !== undefined) {
        const list = chunkGroups.get(groupKey) ?? [];
        list.push({ chunkIndex: locator.chunkIndex, cells: locator.cells });
        chunkGroups.set(groupKey, list);
      }
    }
    for (const chunks of chunkGroups.values()) {
      const merged = mergeTabularRowCellsLossless(chunks);
      const reassembledLines = merged.map((cell) => `${cell.header}: ${cell.value}`).join("\n");
      const reassembledValues = merged.map((cell) => cell.value).join(" ");
      if (containsCredentialShapedEvidenceText(reassembledLines) || containsCredentialShapedEvidenceText(reassembledValues)) {
        throw new EvidenceContentError(403, "Content requires credential-risk review before reading or search.");
      }
    }
    extractionHash = selected.payload.outputHash as Hash;
  }
  if (derivation) {
    const canonical = await exactExcerpts(workspace, events, actor, derivation);
    if (extraction?.format !== "text" || !original.equals(Buffer.from(canonical.text, "utf8")) || extraction.text !== canonical.text ||
      !isDeepStrictEqual(extraction.passages, canonical.passages)) {
      throw new EvidenceContentError(409, "Derived evidence does not match its source excerpts.");
    }
  }
  const provenanceEventIds = [
    ingestion?.id,
    selected?.id,
    ...(derivation && ingestion?.context.causationId ? [ingestion.context.causationId] : [])
  ].filter((id): id is string => id !== undefined);
  const citations: KnowledgeCitation[] = extraction && extractionHash ? extraction.passages.map((passage, passageIndex) => ({
    workspaceId: workspace.workspaceId, evidenceId, sourceContentHash: item.contentHash!,
    extractionId: extraction.extractionId, extractionContentHash: extractionHash,
    locator: passage.locator, quote: passage.text, passageIndex, provenanceEventIds,
    ...coverageMetadata(extraction)
  })) : [];
  return { item, extraction, extractionHash, citations, provenanceEventIds, ...(derivation ? { derivation } : {}), extractions: completed.map(event => {
    if (event.type !== "ingestion.parse.completed") throw new Error("Invalid extraction event");
    return { extractionId: event.payload.parseJobId, contentHash: event.payload.outputHash, parser: event.payload.parser, completedAt: event.payload.completedAt };
  }), failures: events.filter(event => event.type === "ingestion.parse.failed" && event.payload.evidenceId === evidenceId).map(event => {
    if (event.type !== "ingestion.parse.failed") throw new Error("Invalid failure event");
    return { jobId: event.payload.parseJobId, message: event.payload.message, retryable: event.payload.retryable, failedAt: event.payload.failedAt };
  }) };
}

export async function readEvidenceOriginal(workspace: MountedWorkspace, actor: ActorRef, evidenceId: string) {
  const events = await workspace.ledger.readAll();
  const item = authorizeEvidence(events, evidenceId, actor);
  const bytes = await workspace.blobStore.get(item.contentHash as Hash);
  if ((item.mediaType?.startsWith("text/") || item.mediaType === "application/csv") && containsCredentialShapedEvidenceText(bytes.toString("utf8"))) throw new EvidenceContentError(403, "Original requires credential-risk review.");
  if (item.mediaType === xlsxMediaType || (item.mediaType === "application/octet-stream" && isXlsxWorkbookBytes(bytes))) {
    let sheets: ReturnType<typeof readXlsxSheets>;
    try { sheets = readXlsxSheets(bytes); }
    catch { throw new EvidenceContentError(403, "Workbook original could not be screened for credential risk."); }
    for (const sheet of sheets) {
      const rows = new Map<number, { column: number; text: string }[]>();
      for (const cell of sheet.cells) {
        const row = rows.get(cell.row);
        if (row) row.push(cell);
        else rows.set(cell.row, [cell]);
      }
      if (containsCredentialShapedEvidenceText(sheet.name) || [...rows.values()].some(row =>
        containsCredentialShapedEvidenceText(row.sort((a, b) => a.column - b.column).map(cell => cell.text).join(" ")))) {
        throw new EvidenceContentError(403, "Original requires credential-risk review.");
      }
    }
  }
  // A binary original must honor credential material already found by extraction.
  // No completed extraction is required for recovering an unparsed original.
  for (const event of events) {
    if (event.type === "ingestion.parse.completed" && event.payload.evidenceId === evidenceId && event.payload.outputMediaType === extractionMediaType) {
      await readEvidenceContent(workspace, actor, evidenceId, event.payload.parseJobId);
    }
  }
  authorizeEvidence(await workspace.ledger.readAll(), evidenceId, actor);
  return { evidenceId, contentHash: item.contentHash, mediaType: item.mediaType, base64: bytes.toString("base64") };
}

/** SQLite is a disposable projection; originals and extraction events rebuild it. */
export async function searchEvidence(workspace: MountedWorkspace, actor: ActorRef, input: { q: string; sourceCollectionId?: string; format?: string; limit: number; offset: number }) {
  if (!input.q.trim() || input.q.length > 500 || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 50 || !Number.isInteger(input.offset) || input.offset < 0 || input.offset > 100_000 || (input.format && !["text", "csv", "pdf", "xlsx"].includes(input.format))) throw new EvidenceContentError(400, "Enter a phrase up to 500 characters and valid pagination or filters.");
  const events = await workspace.ledger.readAll();
  const access = evidenceAccess(events);
  const documents: Awaited<ReturnType<typeof readEvidenceContent>>[] = [];
  for (const item of access.items.values()) {
    try {
      access.authorize(item.evidenceId, actor);
      const document = await readContentFromSnapshot(workspace, events, item, actor);
      if (document.extraction) documents.push(document);
    } catch { /* Inaccessible or corrupt originals/derivatives never contribute snippets. */ }
  }
  // Recheck every indexed document after all awaited I/O, before counting or
  // returning snippets. No long-lived cache, authority, or integrity shortcut.
  const currentAccess = evidenceAccess(await workspace.ledger.readAll());
  const eligible = documents.filter(document => {
    try { return currentAccess.authorize(document.item.evidenceId, actor).contentHash === document.item.contentHash; }
    catch { return false; }
  });
  const db = new DatabaseSync(workspace.projectionCacheRoot ? join(workspace.projectionCacheRoot, "evidence-search.sqlite") : ":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS evidence_passages USING fts5(evidence_id UNINDEXED, extraction_id UNINDEXED, passage_index UNINDEXED, format UNINDEXED, text)");
    db.exec("BEGIN; DELETE FROM evidence_passages");
    const insert = db.prepare("INSERT INTO evidence_passages VALUES (?, ?, ?, ?, ?)");
    for (const document of eligible) {
      if (input.sourceCollectionId && !document.item.sourceCollections.some(source => source.sourceCollectionId === input.sourceCollectionId)) continue;
      for (const [index, passage] of document.extraction!.passages.entries()) insert.run(document.item.evidenceId, document.extraction!.extractionId, index, document.extraction!.format, passage.text);
    }
    db.exec("COMMIT");
    const phrase = `"${input.q.trim().replaceAll('"', '""')}"`;
    const filter = "evidence_passages MATCH ? AND (? = '' OR format = ?)";
    const params = [phrase, input.format ?? "", input.format ?? ""];
    const total = Number(db.prepare(`SELECT count(*) AS total FROM evidence_passages WHERE ${filter}`).get(...params)?.total ?? 0);
    const rows = db.prepare(`SELECT evidence_id, extraction_id, passage_index, snippet(evidence_passages, 4, '', '', ' … ', 30) AS snippet FROM evidence_passages WHERE ${filter} ORDER BY rank, evidence_id, passage_index LIMIT ? OFFSET ?`).all(...params, input.limit, input.offset);
    const results = rows.map(row => {
      const document = eligible.find(doc => doc.item.evidenceId === row.evidence_id)!;
      return { evidenceId: String(row.evidence_id), extractionId: String(row.extraction_id), passageIndex: Number(row.passage_index), locator: document.extraction!.passages[Number(row.passage_index)]!.locator, snippet: String(row.snippet), ...coverageMetadata(document.extraction!), label: [...new Set(document.item.occurrences.map(occurrence => occurrence.sourcePath))].join(", ") || String(row.evidence_id) };
    });
    return { total, results, limit: input.limit, offset: input.offset };
  } finally { db.close(); }
}

export async function resolveCorpusDocument(workspace: MountedWorkspace, actor: ActorRef, input: { evidenceId: string; extractionId: string }) {
  const content = await readEvidenceContent(workspace, actor, input.evidenceId, input.extractionId);
  if (!content.extraction) throw new EvidenceContentError(409, "A completed extraction is required.");
  return resolveExternalDocumentSelection(workspace, actor, { ...input, passageIndexes: content.extraction.passages.map((_, index) => index) });
}

export async function resolveExternalDocumentSelection(workspace: MountedWorkspace, actor: ActorRef, selection: { evidenceId: string; extractionId: string; passageIndexes: readonly number[] }) {
  const content = await readEvidenceContent(workspace, actor, selection.evidenceId, selection.extractionId);
  if (!content.extraction || !content.extractionHash) throw new EvidenceContentError(409, "A completed extraction is required.");
  const events = await workspace.ledger.readAll();
  const authority = externalEvidenceAccess(events, actor)(selection.evidenceId);
  const indexes = selection.passageIndexes;
  if (!indexes.length || indexes.length > 10000 || new Set(indexes).size !== indexes.length || indexes.some(index => !Number.isInteger(index) || index < 0 || !content.extraction!.passages[index])) throw new EvidenceContentError(400, "Select exact existing passages.");
  return { provenanceEventIds: content.provenanceEventIds, ...coverageMetadata(content.extraction), evidenceId: selection.evidenceId, extractionId: selection.extractionId, sourceHash: content.item.contentHash as Hash, extractionHash: content.extractionHash, ...authority, passages: indexes.map(index => ({ index, text: content.extraction!.passages[index]!.text, locator: content.extraction!.passages[index]!.locator })) };
}

export function externalEvidenceAccess(events: readonly KnowledgeEvent[], actor: ActorRef) {
  const access = evidenceAccess(events);
  const governance = buildGovernanceProjection(events).evidenceGovernance;
  const reviewed = new Set(events.filter(event => event.type === "evidence.governance.reviewed" && event.context.actor.kind === "human").map(event => event.id));
  const policy = activeGovernancePolicyRef(events);
  return (evidenceId: string) => {
    access.authorize(evidenceId, actor);
    const tags = governance.get(evidenceId)?.currentTags;
    const publicSafe = tags?.get("public_safe");
    if (publicSafe?.status !== "active" || publicSafe.source !== "human" || !reviewed.has(publicSafe.eventId) || restrictedExportTags.some(tag => tags?.get(tag)?.status === "active")) {
      throw new EvidenceContentError(403, "Review this evidence as public_safe and resolve restricted classifications before external processing. A local-only extraction authorization does not grant an external provider.");
    }
    const policyEvents = events.filter(event => ("evidenceId" in event.payload && event.payload.evidenceId === evidenceId) || event.type === "governance.policy.installed");
    return { policyRevision: hash(JSON.stringify({ policy, events: policyEvents.map(event => event.id) })), classification: "public_safe" as const, classificationEventId: publicSafe.eventId, reviewEventId: publicSafe.eventId };
  };
}

function coverageMetadata(extraction: ExtractionArtifact) {
  return extraction.format === "pdf" ? { pdfCoverage: extraction.pdfCoverage ?? { status: "unknown" as const } } : {};
}

/** Ground a knowledge reference in immutable local bytes and current access. */
export async function resolveKnowledgeCitation(workspace: MountedWorkspace, actor: ActorRef, input: KnowledgeCitation, snapshot?: KnowledgeCitationSnapshot): Promise<string> {
  const ref = knowledgeCitationSchema.parse(input);
  if (ref.workspaceId !== workspace.workspaceId) throw new EvidenceContentError(403, "Citation is outside this workspace.");
  const events = snapshot?.events ?? await workspace.ledger.readAll();
  const item = authorizeEvidence(events, ref.evidenceId, actor);
  const content = await readContentFromSnapshot(workspace, events, item, actor, ref.extractionId);
  const canonical = content.citations[ref.passageIndex];
  if (!canonical || canonical.sourceContentHash !== ref.sourceContentHash || canonical.extractionContentHash !== ref.extractionContentHash ||
    JSON.stringify(canonical.locator) !== JSON.stringify(ref.locator) ||
    JSON.stringify(canonical.pdfCoverage) !== JSON.stringify(ref.pdfCoverage) ||
    canonical.provenanceEventIds.length !== ref.provenanceEventIds.length || canonical.provenanceEventIds.some(id => !ref.provenanceEventIds.includes(id)) ||
    !(ref.startUtf16 === undefined ? canonical.quote.includes(ref.quote) : canonical.quote.startsWith(ref.quote, ref.startUtf16))) throw new EvidenceContentError(409, "Citation does not match the stored source passage.");
  await recheckEvidenceAccess(workspace, events, ref.evidenceId, actor, snapshot?.head);
  return canonical.quote;
}
