import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  extractionArtifactSchema,
  mistralOcrEndpoint,
  mistralOcrModel,
  mistralOcrModelAlias,
  mistralOcrParserIdentity,
  type ExtractionArtifact
} from "../../ontology/src/extraction-contracts.js";

export const mistralOcrLimits = {
  maxPdfBytes: 50_000_000,
  maxFallbackPdfBytes: 200 * 1024 * 1024,
  maxImageBytes: 20_000_000,
  maxPages: 1_000,
  windowPages: 50,
  maxResponseBytes: 128 * 1024 * 1024,
  maxMarkdownBytesPerPage: 8_000_000,
  maxBlocksPerPage: 50_000,
  maxWordConfidencePerWindow: 500_000,
  requestTimeoutMs: 120_000
} as const;

const blockTypes = ["text", "list", "image", "table", "title", "equation", "caption", "code", "references", "aside_text", "header", "footer", "signature"] as const;
type OcrBlockType = typeof blockTypes[number];
const unitInterval = z.number().finite().min(0).max(1);
const wordConfidenceSchema = z.array(z.object({
  confidence: unitInterval,
  start_index: z.number().int().nonnegative(),
  text: z.string().max(10_000).optional()
}).strict()).max(mistralOcrLimits.maxWordConfidencePerWindow);

export interface OcrWindowPlan {
  readonly firstPage: number;
  readonly lastPage: number;
}

export type OcrMediaType = "application/pdf" | "image/png" | "image/jpeg" | "image/webp" | "image/tiff";
export type OcrTransportMode = "pdf-document" | "pdf-page-images" | "image";
export const mistralImageMediaTypes = ["image/png", "image/jpeg", "image/webp", "image/tiff"] as const;

export interface RenderedPdfPageImage {
  readonly mediaType: "image/jpeg" | "image/png";
  readonly bytes: Buffer;
}

export interface PdfPageRenderer {
  renderPage(pageIndex: number): Promise<RenderedPdfPageImage>;
  close(): Promise<void>;
}

export type CreatePdfPageRenderer = (content: Buffer) => Promise<PdfPageRenderer>;

export function isWorkspaceOcrMedia(mediaType: string): boolean {
  return mediaType === "application/pdf" || (mistralImageMediaTypes as readonly string[]).includes(mediaType);
}

export interface MistralOcrCall {
  readonly mediaType: OcrMediaType;
  readonly bytes: Uint8Array;
  readonly pages?: readonly number[];
}

export interface MistralOcrTransport {
  ready(): boolean;
  recognize(call: MistralOcrCall): Promise<unknown>;
}

export class MistralOcrResponseError extends Error {
  constructor(readonly reason: "schema" | "model" | "pages" | "usage" | "image" | "limit") {
    super(`Mistral OCR response failed validation (${reason}).`);
  }
}

export function planOcrWindows(pageCount: number, windowPages: number = mistralOcrLimits.windowPages): OcrWindowPlan[] {
  if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > mistralOcrLimits.maxPages) throw new Error("OCR page count is outside the supported range.");
  if (!Number.isInteger(windowPages) || windowPages < 1 || windowPages > mistralOcrLimits.windowPages) throw new Error("OCR windows must contain at most 50 pages.");
  const windows: OcrWindowPlan[] = [];
  for (let firstPage = 0; firstPage < pageCount; firstPage += windowPages) {
    windows.push({ firstPage, lastPage: Math.min(pageCount, firstPage + windowPages) - 1 });
  }
  return windows;
}

export function pagesInWindow(window: OcrWindowPlan): number[] {
  const pages: number[] = [];
  for (let page = window.firstPage; page <= window.lastPage; page += 1) pages.push(page);
  return pages;
}

export function windowIdFor(window: OcrWindowPlan): string {
  return `win_${window.firstPage}_${window.lastPage}`;
}

export function assessOcrAdmission(input: { readonly byteLength: number; readonly pageCount: number; readonly mediaType: string }):
  | { readonly ok: true; readonly mediaType: OcrMediaType; readonly transportMode: OcrTransportMode; readonly windows: readonly OcrWindowPlan[] }
  | { readonly ok: false; readonly reason: "media" | "limit" } {
  if (!isWorkspaceOcrMedia(input.mediaType)) {
    return { ok: false, reason: "media" };
  }
  if (!Number.isInteger(input.byteLength) || input.byteLength < 1) return { ok: false, reason: "limit" };
  if (!Number.isInteger(input.pageCount) || input.pageCount < 1 || input.pageCount > mistralOcrLimits.maxPages) return { ok: false, reason: "limit" };
  if (input.mediaType === "application/pdf") {
    if (input.byteLength <= mistralOcrLimits.maxPdfBytes) {
      return { ok: true, mediaType: "application/pdf", transportMode: "pdf-document", windows: planOcrWindows(input.pageCount) };
    }
    if (input.byteLength <= mistralOcrLimits.maxFallbackPdfBytes) {
      return { ok: true, mediaType: "application/pdf", transportMode: "pdf-page-images", windows: planOcrWindows(input.pageCount, 1) };
    }
    return { ok: false, reason: "limit" };
  }
  if (input.byteLength > mistralOcrLimits.maxImageBytes || input.pageCount !== 1) return { ok: false, reason: "limit" };
  return { ok: true, mediaType: input.mediaType as OcrMediaType, transportMode: "image", windows: planOcrWindows(1) };
}

export function imageBytesMatch(mediaType: OcrMediaType, bytes: Uint8Array): boolean {
  if (mediaType === "application/pdf") return bytes.length >= 8 && Buffer.from(bytes.subarray(0, 5)).toString("ascii") === "%PDF-";
  if (mediaType === "image/png") return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (mediaType === "image/jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mediaType === "image/webp") return bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  return bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a));
}

export function buildMistralOcrRequestBody(call: MistralOcrCall): string {
  const encoded = Buffer.from(call.bytes).toString("base64");
  const shared = {
    table_format: "markdown" as const,
    include_blocks: true,
    include_image_base64: false,
    confidence_scores_granularity: "word" as const,
    extract_header: true,
    extract_footer: true
  };
  if (call.mediaType === "application/pdf") {
    if (call.pages === undefined || call.pages.length < 1 || call.pages.length > mistralOcrLimits.windowPages) throw new Error("PDF OCR requires a page window of at most 50.");
    return JSON.stringify({
      model: mistralOcrModel,
      document: { type: "document_url", document_url: `data:application/pdf;base64,${encoded}` },
      pages: [...call.pages],
      ...shared
    });
  }
  return JSON.stringify({
    model: mistralOcrModel,
    document: { type: "image_url", image_url: { url: `data:${call.mediaType};base64,${encoded}` } },
    ...shared
  });
}

export function createMistralOcrHttpTransport(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = globalThis.fetch): MistralOcrTransport {
  return {
    ready() {
      return typeof env.MISTRAL_API_KEY === "string" && env.MISTRAL_API_KEY.length > 0;
    },
    async recognize(call) {
      const key = env.MISTRAL_API_KEY;
      if (typeof key !== "string" || key.length === 0) throw new Error("ocr-unconfigured");
      let response: Response;
      try {
        response = await fetchImpl(mistralOcrEndpoint, {
          method: "POST",
          redirect: "error",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
          body: buildMistralOcrRequestBody(call),
          signal: AbortSignal.timeout(mistralOcrLimits.requestTimeoutMs)
        });
      } catch {
        throw new Error("ocr-transport");
      }
      if (response.status >= 300 && response.status < 400) throw new Error("ocr-redirect");
      const raw = await response.text();
      if (raw.includes(key) || raw.length > mistralOcrLimits.maxResponseBytes || !response.ok) throw new Error("ocr-provider");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        throw new Error("ocr-provider");
      }
      if (valueContainsSecret(parsed, key)) throw new Error("ocr-provider");
      return parsed;
    }
  };
}

interface NormalizedBlock {
  readonly blockType: OcrBlockType;
  readonly content: string;
  readonly box: { readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number } | null;
  readonly charStart: number;
  readonly charEnd: number;
}

export interface ValidatedOcrPage {
  readonly index: number;
  readonly markdown: string;
  readonly confidence: number;
  readonly dimensions: { readonly width: number; readonly height: number } | null;
  readonly words: readonly { readonly confidence: number; readonly startIndex: number }[];
  readonly blocks: readonly NormalizedBlock[];
}

export interface ValidatedOcrWindow {
  readonly model: string;
  readonly pages: readonly ValidatedOcrPage[];
}

const providerResponseSchema = z.object({
  model: z.string().min(1).max(200),
  document_annotation: z.null().optional(),
  pages: z.array(z.object({
    index: z.number().int().nonnegative(),
    markdown: z.string(),
    header: z.string().nullable().optional(),
    footer: z.string().nullable().optional(),
    dimensions: z.object({
      dpi: z.number().int().nonnegative().optional(),
      width: z.number().int().nonnegative().optional(),
      height: z.number().int().nonnegative().optional()
    }).strict().nullable().optional(),
    images: z.array(z.object({
      id: z.string().max(200).optional(),
      top_left_x: z.number().finite().nullable().optional(),
      top_left_y: z.number().finite().nullable().optional(),
      bottom_right_x: z.number().finite().nullable().optional(),
      bottom_right_y: z.number().finite().nullable().optional(),
      image_base64: z.union([z.string().max(0), z.null()]).optional(),
      image_annotation: z.union([z.string().max(100_000), z.null()]).optional()
    }).strict()).max(10_000).optional(),
    blocks: z.array(z.object({
      type: z.enum(blockTypes),
      content: z.string(),
      top_left_x: z.number().finite().optional(),
      top_left_y: z.number().finite().optional(),
      bottom_right_x: z.number().finite().optional(),
      bottom_right_y: z.number().finite().optional(),
      image_id: z.string().max(200).optional(),
      table_id: z.string().max(200).optional(),
      confidence_scores: z.object({
        average_content_confidence_score: unitInterval.nullable().optional(),
        minimum_content_confidence_score: unitInterval.nullable().optional(),
        block_type_confidence_score: unitInterval.nullable().optional()
      }).strict().nullable().optional()
    }).strict()).max(mistralOcrLimits.maxBlocksPerPage),
    confidence_scores: z.object({
      average_page_confidence_score: unitInterval.nullable().optional(),
      minimum_page_confidence_score: unitInterval.nullable().optional(),
      word_confidence_scores: wordConfidenceSchema.optional()
    }).strict().nullable().optional(),
    tables: z.array(z.object({
      id: z.string().max(200),
      content: z.string(),
      format: z.enum(["markdown", "html"]),
      word_confidence_scores: wordConfidenceSchema.optional()
    }).strict()).max(10_000).optional(),
    hyperlinks: z.array(z.union([
      z.string().max(4_000),
      z.record(z.string(), z.union([z.string().max(4_000), z.number().finite(), z.boolean(), z.null()]))
    ])).max(10_000).optional()
  }).strict()).max(mistralOcrLimits.windowPages),
  usage_info: z.object({
    pages_processed: z.number().int().nonnegative(),
    doc_size_bytes: z.number().int().nullable().optional()
  }).strict()
}).strict();

export function valueContainsSecret(value: unknown, secret: string): boolean {
  if (secret.length === 0) return false;
  if (typeof value === "string") return value.includes(secret);
  if (Array.isArray(value)) return value.some((item) => valueContainsSecret(item, secret));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).some(([key, child]) => key.includes(secret) || valueContainsSecret(child, secret));
  }
  return false;
}

function rejectEmbeddedImages(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) rejectEmbeddedImages(item);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if ((key === "image_base64" || key === "imageBase64") && typeof child === "string" && child.length > 0) throw new MistralOcrResponseError("image");
      rejectEmbeddedImages(child);
    }
  }
}

function boxFrom(block: { top_left_x?: number | undefined; top_left_y?: number | undefined; bottom_right_x?: number | undefined; bottom_right_y?: number | undefined }): NormalizedBlock["box"] {
  const present = [block.top_left_x, block.top_left_y, block.bottom_right_x, block.bottom_right_y].filter((value) => value !== undefined);
  if (present.length === 0) return null;
  if (present.length !== 4 || block.top_left_x! > block.bottom_right_x! || block.top_left_y! > block.bottom_right_y!) throw new MistralOcrResponseError("schema");
  return { x0: block.top_left_x!, y0: block.top_left_y!, x1: block.bottom_right_x!, y1: block.bottom_right_y! };
}

function pageDimensions(dimensions: { width?: number | undefined; height?: number | undefined } | null | undefined): ValidatedOcrPage["dimensions"] {
  if (dimensions?.width === undefined || dimensions.height === undefined) return null;
  return { width: dimensions.width, height: dimensions.height };
}

export function validateMistralOcrResponse(raw: unknown, expectedPages: readonly number[]): ValidatedOcrWindow {
  rejectEmbeddedImages(raw);
  const parsed = providerResponseSchema.safeParse(raw);
  if (!parsed.success) throw new MistralOcrResponseError("schema");
  if (parsed.data.model === mistralOcrModelAlias) throw new MistralOcrResponseError("model");
  if (parsed.data.usage_info.pages_processed !== expectedPages.length) throw new MistralOcrResponseError("usage");
  if (JSON.stringify(raw).length > mistralOcrLimits.maxResponseBytes) throw new MistralOcrResponseError("limit");
  const indexes = parsed.data.pages.map((page) => page.index);
  if (indexes.length !== expectedPages.length || indexes.some((index, position) => indexes.indexOf(index) !== position)) throw new MistralOcrResponseError("pages");
  if (expectedPages.some((page) => !indexes.includes(page))) throw new MistralOcrResponseError("pages");
  const pages = [...parsed.data.pages].sort((left, right) => left.index - right.index).map((page): ValidatedOcrPage => {
    if (Buffer.byteLength(page.markdown) > mistralOcrLimits.maxMarkdownBytesPerPage) throw new MistralOcrResponseError("limit");
    const words = page.confidence_scores?.word_confidence_scores ?? [];
    if (words.length > mistralOcrLimits.maxWordConfidencePerWindow) throw new MistralOcrResponseError("limit");
    const header = page.header ?? "";
    const footer = page.footer ?? "";
    const prefix = header.length > 0 ? `${header}\n` : "";
    const suffix = footer.length > 0 ? `\n${footer}` : "";
    const canonical = `${prefix}${page.markdown}${suffix}`;
    let cursor = 0;
    const pieces: Array<{ blockType: OcrBlockType; content: string; box: NormalizedBlock["box"] }> = [];
    if (header.length > 0) pieces.push({ blockType: "header", content: header, box: null });
    const providerBlocks = page.blocks.length > 0 || page.markdown.trim().length === 0 ? page.blocks : [{ type: "text" as const, content: page.markdown }];
    for (const block of providerBlocks) pieces.push({ blockType: block.type, content: block.content, box: boxFrom(block) });
    if (footer.length > 0) pieces.push({ blockType: "footer", content: footer, box: null });
    const blocks = pieces.map((piece) => {
      const at = piece.content.length === 0 ? cursor : canonical.indexOf(piece.content, cursor);
      if (piece.content.length > 0 && at < 0) throw new MistralOcrResponseError("schema");
      const charStart = piece.content.length === 0 ? cursor : at;
      const charEnd = charStart + piece.content.length;
      cursor = charEnd;
      return { ...piece, charStart, charEnd };
    });
    const confidence = page.confidence_scores?.average_page_confidence_score ?? (words.length === 0 ? undefined : words.reduce((sum, word) => sum + word.confidence, 0) / words.length);
    if (confidence === undefined || confidence < 0 || confidence > 1) throw new MistralOcrResponseError("schema");
    return {
      index: page.index,
      markdown: canonical,
      confidence,
      dimensions: pageDimensions(page.dimensions),
      words: words.map((word) => ({ confidence: word.confidence, startIndex: word.start_index + prefix.length })),
      blocks
    };
  });
  return { model: parsed.data.model, pages };
}

export function composeMistralOcrArtifact(input: {
  readonly evidenceId: string;
  readonly extractionId: string;
  readonly sourceContentHash: string;
  readonly kind: "pdf" | "image";
  readonly invocationId: string;
  readonly windows: readonly { readonly windowId: string; readonly validated: ValidatedOcrWindow }[];
}): ExtractionArtifact {
  const model = input.windows[0]?.validated.model;
  if (model === undefined || model === mistralOcrModelAlias || input.windows.some((window) => window.validated.model !== model)) throw new MistralOcrResponseError("model");
  if (input.windows.some((window) => window.windowId === input.invocationId)) throw new MistralOcrResponseError("schema");
  const seen = new Set<number>();
  const ordered = input.windows.flatMap((window) => window.validated.pages.map((page) => ({ windowId: window.windowId, page })))
    .sort((left, right) => left.page.index - right.page.index);
  for (const entry of ordered) {
    if (seen.has(entry.page.index)) throw new MistralOcrResponseError("pages");
    seen.add(entry.page.index);
  }
  if (input.kind === "pdf") {
    for (let index = 0; index < ordered.length; index += 1) if (ordered[index]?.page.index !== index) throw new MistralOcrResponseError("pages");
  } else if (ordered.length !== 1 || ordered[0]?.page.index !== 0) throw new MistralOcrResponseError("pages");

  const passages: ExtractionArtifact["passages"] = [];
  const ocrBlocks: NonNullable<ExtractionArtifact["ocrBlocks"]> = [];
  const pageConfidence: NonNullable<ExtractionArtifact["pageConfidence"]> = [];
  const coveragePages: NonNullable<ExtractionArtifact["pdfCoverage"]>["pages"] = [];
  for (const entry of ordered) {
    const displayPage = entry.page.index + 1;
    pageConfidence.push({ page: displayPage, confidence: entry.page.confidence });
    let passageOnPage = 0;
    let wordCursor = 0;
    const pageWords = entry.page.words;
    entry.page.blocks.forEach((block, blockOrdinal) => {
      const owned = pageWords.map((word, index) => ({ word, index })).filter((candidate) => candidate.word.startIndex >= block.charStart && candidate.word.startIndex < block.charEnd);
      const first = owned[0]?.index ?? wordCursor;
      const last = owned.at(-1)?.index;
      if (owned.some((candidate, position) => candidate.index !== first + position) || (last !== undefined && last + 1 < wordCursor)) throw new MistralOcrResponseError("schema");
      const wordRange = owned.length === 0 ? { start: wordCursor, end: wordCursor } : { start: first, end: last! + 1 };
      wordCursor = wordRange.end;
      const markdownStart = Buffer.byteLength(entry.page.markdown.slice(0, block.charStart));
      const markdownEnd = Buffer.byteLength(entry.page.markdown.slice(0, block.charEnd));
      ocrBlocks.push({
        page: entry.page.index,
        blockOrdinal,
        blockType: block.blockType,
        box: block.box,
        markdownRange: { unit: "utf8-byte", start: markdownStart, end: markdownEnd },
        tableLocator: null,
        wordRange,
        wordConfidence: owned.map((candidate) => candidate.word.confidence),
        dimensions: entry.page.dimensions,
        invocationId: input.invocationId,
        windowId: entry.windowId
      });
      if (block.content.trim().length === 0) return;
      passageOnPage += 1;
      const locator = { kind: "pdf" as const, page: displayPage, block: passageOnPage, start: block.charStart, end: block.charEnd };
      passages.push({ locator, text: block.content });
    });
    if (input.kind === "pdf") coveragePages.push({ page: displayPage, status: passageOnPage === 0 ? "unextracted" : "text-extracted" });
  }
  const text = passages.map((passage) => passage.text).join("\n\n");
  if (text.length > 8_000_000 || passages.length > 100_000 || ocrBlocks.length > 100_000) throw new MistralOcrResponseError("limit");
  const pdfCoverage = input.kind === "pdf" ? {
    status: coveragePages.some((page) => page.status === "unextracted") ? "partial" as const : "complete" as const,
    pages: coveragePages
  } : undefined;
  return extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: input.extractionId,
    evidenceId: input.evidenceId,
    sourceContentHash: input.sourceContentHash,
    extractor: { ...mistralOcrParserIdentity, engine: model, engineVersion: model },
    format: input.kind === "pdf" ? "pdf" : "image",
    text,
    passages,
    pageConfidence,
    ocrBlocks,
    ...(pdfCoverage === undefined ? {} : { pdfCoverage })
  });
}

export function validateMistralOcrPageImageResponse(raw: unknown, pageIndex: number): ValidatedOcrWindow {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= mistralOcrLimits.maxPages) {
    throw new MistralOcrResponseError("pages");
  }
  const validated = validateMistralOcrResponse(raw, [0]);
  const page = validated.pages[0];
  if (page === undefined) throw new MistralOcrResponseError("pages");
  return {
    model: validated.model,
    pages: [{ ...page, index: pageIndex }]
  };
}

export async function countPdfPagesWithPoppler(content: Buffer): Promise<number> {
  if (!content.subarray(0, 8).toString("ascii").startsWith("%PDF-") || !/%%EOF\s*$/.test(content.subarray(-2048).toString("latin1"))) throw new Error("invalid-pdf");
  const directory = await mkdtemp(join(tmpdir(), "cestus-mistral-ocr-"));
  try {
    const path = join(directory, "original.pdf");
    await writeFile(path, content, { mode: 0o600, flag: "wx" });
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile("pdfinfo", [path], { timeout: 60_000, maxBuffer: 1_000_000, encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL: "C" } }, (error, output) => {
        if (error) {
          const failed = error as NodeJS.ErrnoException & { killed?: boolean };
          reject(new Error(failed.code === "ENOENT" ? "unavailable" : failed.killed ? "timeout" : "invalid-pdf"));
        } else resolve(output);
      });
    });
    if (/^Encrypted:\s+yes/m.test(stdout)) throw new Error("invalid-pdf");
    const pageCount = Number(/^Pages:\s+(\d+)/m.exec(stdout)?.[1]);
    if (!Number.isInteger(pageCount) || pageCount < 1) throw new Error("invalid-pdf");
    return pageCount;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const popplerPageRenderProfiles = [
  { dpi: 200, gray: false },
  { dpi: 150, gray: false },
  { dpi: 100, gray: false },
  { dpi: 100, gray: true },
  { dpi: 72, gray: true }
] as const;

export type PopplerRenderCommand = (args: readonly string[]) => Promise<void>;

function runPopplerPdftoppm(args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      "pdftoppm",
      [...args],
      { timeout: 60_000, maxBuffer: 1_000_000, encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL: "C" } },
      (error) => {
        if (error) {
          const failed = error as NodeJS.ErrnoException & { killed?: boolean };
          reject(new Error(failed.code === "ENOENT" ? "unavailable" : failed.killed ? "timeout" : "invalid-pdf"));
        } else resolve();
      }
    );
  });
}

export async function createPopplerPdfPageRenderer(
  content: Buffer,
  options?: { readonly runPdftoppm?: PopplerRenderCommand; readonly maxImageBytes?: number }
): Promise<PdfPageRenderer> {
  if (!content.subarray(0, 8).toString("ascii").startsWith("%PDF-") || !/%%EOF\s*$/.test(content.subarray(-2048).toString("latin1"))) {
    throw new Error("invalid-pdf");
  }
  const runPdftoppm = options?.runPdftoppm ?? runPopplerPdftoppm;
  const maxImageBytes = options?.maxImageBytes ?? mistralOcrLimits.maxImageBytes;
  const directory = await mkdtemp(join(tmpdir(), "cestus-mistral-ocr-pages-"));
  const pdfPath = join(directory, "original.pdf");
  try {
    await writeFile(pdfPath, content, { mode: 0o600, flag: "wx" });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  let closed = false;
  let attemptCounter = 0;
  return {
    async renderPage(pageIndex: number): Promise<RenderedPdfPageImage> {
      if (closed) throw new Error("invalid-pdf");
      if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= mistralOcrLimits.maxPages) {
        throw new Error("limit");
      }
      const page = pageIndex + 1;
      for (const profile of popplerPageRenderProfiles) {
        attemptCounter += 1;
        const outputPrefix = join(directory, `page-${page}-${attemptCounter}`);
        const imagePath = `${outputPrefix}.jpg`;
        const args = [
          "-jpeg",
          ...(profile.gray ? ["-gray"] : []),
          "-r",
          String(profile.dpi),
          "-f",
          String(page),
          "-l",
          String(page),
          "-singlefile",
          pdfPath,
          outputPrefix
        ];
        try {
          await runPdftoppm(args);
          const bytes = await readFile(imagePath);
          if (bytes.length < 1 || !imageBytesMatch("image/jpeg", bytes)) {
            throw new Error("invalid-pdf");
          }
          if (bytes.length <= maxImageBytes) {
            return { mediaType: "image/jpeg", bytes };
          }
        } finally {
          await rm(imagePath, { force: true }).catch(() => undefined);
        }
      }
      throw new Error("limit");
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await rm(directory, { recursive: true, force: true });
    }
  };
}
