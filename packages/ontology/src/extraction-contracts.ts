import { z } from "zod";

const identity = z.string().min(1).max(200);
const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const span = { block: z.number().int().positive(), start: z.number().int().nonnegative(), end: z.number().int().nonnegative() };
const positiveInt = z.number().int().positive();
const tableCellSchema = z.object({
  column: positiveInt,
  header: z.string().min(1).max(500),
  value: z.string().min(1).max(10_000)
}).strict();
const tableHeaderFields = {
  sheet: z.string().min(1).max(500),
  headerRow: positiveInt,
  columnStart: positiveInt,
  columnEnd: positiveInt,
  headers: z.array(z.string().min(1).max(500)).min(1).max(1024)
};
const tableHeaderSchema = z.object({
  ...tableHeaderFields,
  incompleteRows: z.boolean(),
  declaredHeaders: z.array(z.object({ column: positiveInt, name: z.string().min(1).max(500) }).strict()).min(1).max(1024).optional()
}).strict()
  .refine(header => header.columnEnd - header.columnStart + 1 === header.headers.length, "Table header span is invalid.")
  .refine(header => header.declaredHeaders?.every(({ column }, index, columns) =>
    column >= header.columnStart && column <= header.columnEnd && (index === 0 || column > columns[index - 1]!.column)) ?? true,
  "Declared headers do not match the table span.");
const tableLocatorFields = {
  sheet: z.string().min(1).max(500),
  headerRow: positiveInt,
  columnStart: positiveInt,
  columnEnd: positiveInt,
  headers: z.array(z.string().min(1).max(500)).min(1).max(1024).optional(),
  row: positiveInt,
  omittedColumns: z.array(positiveInt).max(1024),
  cells: z.array(tableCellSchema).max(1024),
  chunkIndex: positiveInt.optional(),
  chunkCount: positiveInt.optional()
};
const tableSpan = (locator: {
  columnStart: number;
  columnEnd: number;
  headers?: readonly string[] | undefined;
  row: number;
  headerRow: number;
  chunkIndex?: number | undefined;
  chunkCount?: number | undefined;
}) => {
  if (locator.columnEnd < locator.columnStart || locator.row <= locator.headerRow) return false;
  if (locator.chunkIndex === undefined && locator.chunkCount === undefined) {
    return locator.headers !== undefined;
  }
  return (
    locator.chunkIndex !== undefined &&
    locator.chunkCount !== undefined &&
    locator.chunkCount > 1 &&
    locator.chunkIndex >= 1 &&
    locator.chunkIndex <= locator.chunkCount
  );
};
const legacyCsvLocatorSchema = z.object({ kind: z.literal("csv"), row: positiveInt, column: positiveInt }).strict();
const rowCsvLocatorSchema = z.object({ kind: z.literal("csv"), ...tableLocatorFields }).strict().refine(tableSpan, "Table span is invalid.");
const legacyXlsxLocatorSchema = z.object({
  kind: z.literal("xlsx"),
  sheet: positiveInt,
  row: positiveInt,
  column: positiveInt,
  valueView: z.enum(["cached", "formula-without-cache"])
}).strict();
const rowXlsxLocatorSchema = z.object({ kind: z.literal("xlsx"), ...tableLocatorFields }).strict().refine(tableSpan, "Table span is invalid.");
export const evidenceLocatorSchema = z.union([
  z.object({ kind: z.literal("text"), ...span }).strict(),
  z.object({ kind: z.literal("pdf"), page: positiveInt, ...span }).strict(),
  z.union([rowCsvLocatorSchema, legacyCsvLocatorSchema]),
  z.union([rowXlsxLocatorSchema, legacyXlsxLocatorSchema])
]).refine((locator) => locator.kind === "csv" || locator.kind === "xlsx" || locator.end >= locator.start, "Span end must not precede its start.");
/** Embedded-text coverage only; a page with text can still contain unextracted visual evidence. */
export const pdfCoverageSchema = z.object({
  status: z.enum(["complete", "partial"]),
  pages: z.array(z.object({ page: z.number().int().positive(), status: z.enum(["text-extracted", "unextracted"]) }).strict()).min(1).max(1_000)
}).strict();
const ocrRangeSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative()
}).strict().refine((range) => range.end >= range.start, "Range end must not precede its start.");
export const ocrPageBlockSchema = z.object({
  page: z.number().int().nonnegative(),
  blockOrdinal: z.number().int().nonnegative(),
  blockType: z.enum(["text", "list", "image", "table", "title", "equation", "caption", "code", "references", "aside_text", "header", "footer", "signature"]),
  box: z.object({
    x0: z.number().finite(),
    y0: z.number().finite(),
    x1: z.number().finite(),
    y1: z.number().finite()
  }).strict().refine((box) => box.x0 <= box.x1 && box.y0 <= box.y1, "Box corners must be ordered.").nullable(),
  markdownRange: z.object({
    unit: z.literal("utf8-byte"),
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative()
  }).strict().refine((range) => range.end >= range.start, "Markdown range end must not precede its start."),
  tableLocator: z.object({
    tableOrdinal: z.number().int().nonnegative(),
    rowStart: z.number().int().nonnegative(),
    rowEnd: z.number().int().nonnegative(),
    columnStart: z.number().int().nonnegative(),
    columnEnd: z.number().int().nonnegative()
  }).strict().refine((table) => table.rowEnd >= table.rowStart && table.columnEnd >= table.columnStart, "Table range end must not precede its start.").nullable(),
  wordRange: ocrRangeSchema,
  wordConfidence: z.array(z.number().finite().min(0).max(1)).max(500_000),
  dimensions: z.object({
    width: z.number().int().nonnegative(),
    height: z.number().int().nonnegative()
  }).strict().nullable(),
  invocationId: identity,
  windowId: identity
}).strict().superRefine((block, ctx) => {
  if (block.invocationId === block.windowId) ctx.addIssue({ code: "custom", message: "OCR invocation and window identities must differ." });
  if (block.wordConfidence.length !== block.wordRange.end - block.wordRange.start) ctx.addIssue({ code: "custom", message: "Word confidence must cover the word range." });
});
export const pageConfidenceSchema = z.array(z.object({
  page: z.number().int().positive(),
  confidence: z.number().finite().min(0).max(1)
}).strict()).min(1).max(1_000);
export const localOcrProvenanceSchema = z.object({
  engine: z.literal("tesseract"),
  engineVersion: identity,
  language: identity,
  dpi: z.number().int().positive().max(600),
  psm: z.number().int().nonnegative().max(13),
  attemptedPages: z.array(positiveInt).max(1_000),
  extractedPages: z.array(positiveInt).max(1_000)
}).strict().superRefine((provenance, ctx) => {
  const attempted = new Set(provenance.attemptedPages);
  if (attempted.size !== provenance.attemptedPages.length) {
    ctx.addIssue({ code: "custom", message: "Local OCR attempted pages must be unique." });
  }
  const extracted = new Set(provenance.extractedPages);
  if (extracted.size !== provenance.extractedPages.length) {
    ctx.addIssue({ code: "custom", message: "Local OCR extracted pages must be unique." });
  }
  if (provenance.extractedPages.some((page) => !attempted.has(page))) {
    ctx.addIssue({ code: "custom", message: "Every local OCR extracted page must have been attempted." });
  }
});
export type LocalOcrProvenance = z.infer<typeof localOcrProvenanceSchema>;
export type PdfCoverage = z.infer<typeof pdfCoverageSchema>;
export const extractionArtifactSchema = z.object({
  schemaVersion: z.literal("evidence-extraction.v1"),
  extractionId: identity,
  evidenceId: z.string().regex(/^ev_[a-zA-Z0-9_-]+$/),
  sourceContentHash: hash,
  extractor: z.object({ name: identity, version: identity, engine: identity.optional(), engineVersion: identity.optional() }).strict(),
  format: z.enum(["text", "csv", "pdf", "xlsx", "image"]),
  text: z.string().max(8_000_000),
  tableHeaders: z.array(tableHeaderSchema).max(1024).optional(),
  pdfCoverage: pdfCoverageSchema.optional(),
  localOcr: localOcrProvenanceSchema.optional(),
  warnings: z.array(z.string().min(1).max(500)).max(100).optional(),
  pageConfidence: pageConfidenceSchema.optional(),
  ocrBlocks: z.array(ocrPageBlockSchema).max(100_000).optional(),
  passages: z.array(z.object({
    locator: evidenceLocatorSchema,
    text: z.string().max(8_000_000),
    source: z.enum(["embedded-text", "local-ocr"]).optional()
  }).strict()).max(100_000)
}).strict().superRefine((artifact, ctx) => {
  if (artifact.localOcr !== undefined) {
    if (artifact.format !== "pdf") ctx.addIssue({ code: "custom", message: "Local OCR provenance requires PDF format." });
    if (artifact.pdfCoverage !== undefined && artifact.localOcr.attemptedPages.some((page) => page > artifact.pdfCoverage!.pages.length)) {
      ctx.addIssue({ code: "custom", message: "Local OCR attempted pages must be within the PDF page count." });
    }
  }
  if (artifact.passages.some((passage) => passage.source === "local-ocr") && artifact.format !== "pdf") {
    ctx.addIssue({ code: "custom", message: "Local OCR passage provenance requires PDF format." });
  }
  if (artifact.tableHeaders !== undefined) {
    if (artifact.format !== "csv" && artifact.format !== "xlsx") ctx.addIssue({ code: "custom", message: "Table headers require a CSV or workbook extraction." });
    if (new Set(artifact.tableHeaders.map(header => header.sheet)).size !== artifact.tableHeaders.length)
      ctx.addIssue({ code: "custom", message: "Each extracted sheet has one header." });
  }
  for (const passage of artifact.passages) {
    const locator = passage.locator;
    if ((locator.kind === "csv" || locator.kind === "xlsx") && "headerRow" in locator && locator.headers === undefined) {
      const matchedHeader = artifact.tableHeaders?.find(
        (header) =>
          header.sheet === locator.sheet &&
          header.headerRow === locator.headerRow &&
          header.columnStart === locator.columnStart &&
          header.columnEnd === locator.columnEnd
      );
      if (matchedHeader === undefined) {
        ctx.addIssue({ code: "custom", message: "Chunked table locators without inline headers require a matching tableHeaders entry." });
      }
    }
  }
  if (artifact.format === "image") {
    if (artifact.pdfCoverage !== undefined) ctx.addIssue({ code: "custom", message: "Image derivatives do not use PDF page coverage." });
    if (artifact.pageConfidence?.length !== 1 || artifact.pageConfidence[0]?.page !== 1) ctx.addIssue({ code: "custom", message: "An image derivative records confidence for page 1." });
    if (artifact.passages.some((passage) => passage.locator.kind !== "pdf" || passage.locator.page !== 1)) ctx.addIssue({ code: "custom", message: "Image passages use a single page 1 locator." });
  }
  if (artifact.pageConfidence !== undefined) {
    if (artifact.pageConfidence.some((page, index) => page.page !== index + 1)) ctx.addIssue({ code: "custom", message: "Page confidence must follow 1-based page order." });
    if (artifact.pdfCoverage !== undefined && artifact.pageConfidence.length !== artifact.pdfCoverage.pages.length) ctx.addIssue({ code: "custom", message: "Page confidence must cover every PDF page." });
  }
  const coverage = artifact.pdfCoverage;
  if (coverage === undefined) return; // Existing immutable v1 artifacts predate coverage metadata.
  if (artifact.format !== "pdf") ctx.addIssue({ code: "custom", message: "Page coverage requires PDF format." });
  if (coverage.pages.some((page, index) => page.page !== index + 1)) ctx.addIssue({ code: "custom", message: "Coverage must enumerate every original PDF page in order." });
  const hasGap = coverage.pages.some((page) => page.status === "unextracted");
  if (coverage.status !== (hasGap ? "partial" : "complete")) ctx.addIssue({ code: "custom", message: "Coverage summary must match its pages." });
  const passagePages = new Set<number>();
  for (const passage of artifact.passages) {
    if (passage.locator.kind !== "pdf" || coverage.pages[passage.locator.page - 1]?.status !== "text-extracted" || !passage.text.trim()) {
      ctx.addIssue({ code: "custom", message: "PDF passages require a text-extracted page and nonempty text." });
    } else passagePages.add(passage.locator.page);
  }
  if (coverage.pages.some((page) => page.status === "text-extracted" && !passagePages.has(page.page))) ctx.addIssue({ code: "custom", message: "Every text-extracted page requires a passage." });
});
export type ExtractionArtifact = z.infer<typeof extractionArtifactSchema>;
export type EvidenceLocator = z.infer<typeof evidenceLocatorSchema>;
export type ExtractedTableHeader = z.infer<typeof tableHeaderSchema>;
export const extractionMediaType = "application/vnd.cestus.extraction+json";
export const localExtractorIdentity = { name: "cestus-local-extraction", version: "1.4.0" } as const;
export const mistralOcrParserIdentity = { name: "mistral-ocr", version: "1.1.0" } as const;
export const mistralOcrEndpoint = "https://api.mistral.ai/v1/ocr" as const;
export const mistralOcrModelAlias = "mistral-ocr-latest" as const;
export const mistralOcrModel = "mistral-ocr-2512" as const;

/** Workspace-wide references deliberately carry no case-owned identity. */
export const boundedEvidenceReferenceSchema = z.object({
  workspaceId: identity, evidenceId: identity, sourceContentHash: hash,
  extractionId: identity, extractionContentHash: hash, locator: evidenceLocatorSchema,
  provenanceEventIds: z.array(identity).min(1).max(100)
}).strict();
export const evidenceCandidateSchema = z.object({
  candidateId: identity, workspaceId: identity, predicate: identity,
  subjectEntityId: identity.optional(),
  value: z.discriminatedUnion("type", [
    z.object({ type: z.literal("string"), value: z.string().max(10_000) }).strict(),
    z.object({ type: z.literal("number"), value: z.number().finite(), unit: identity.optional() }).strict(),
    z.object({ type: z.literal("boolean"), value: z.boolean() }).strict(),
    z.object({ type: z.literal("entity"), entityId: identity }).strict(),
    z.object({ type: z.literal("date"), value: z.string().date(), precision: z.enum(["day", "month", "year"]) }).strict()
  ]),
  time: z.object({ kind: z.enum(["occurred", "recorded", "valid"]), start: z.string().datetime(), end: z.string().datetime().optional(), uncertain: z.boolean() }).strict().optional(),
  evidence: z.array(boundedEvidenceReferenceSchema).min(1).max(100),
  provenance: z.object({ actorId: identity, operation: identity, invocationId: identity.optional(), provider: identity.optional(), model: identity.optional() }).strict(),
  reviewState: z.enum(["proposed", "accepted", "rejected", "superseded"]),
  reviewEventId: identity.optional()
}).strict().superRefine((candidate, ctx) => {
  if (candidate.time?.end !== undefined && Date.parse(candidate.time.end) < Date.parse(candidate.time.start)) ctx.addIssue({ code: "custom", message: "Time interval end must not precede its start." });
  if (candidate.evidence.some((ref) => ref.workspaceId !== candidate.workspaceId)) ctx.addIssue({ code: "custom", message: "Evidence must belong to the candidate workspace." });
  if (candidate.reviewState !== "proposed" && candidate.reviewEventId === undefined) ctx.addIssue({ code: "custom", message: "A reviewed candidate requires a review event." });
});
