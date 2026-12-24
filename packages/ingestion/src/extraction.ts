import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractionArtifactSchema,
  localExtractorIdentity,
  type ExtractedTableHeader,
  type ExtractionArtifact,
  type LocalOcrProvenance,
  type PdfCoverage
} from "../../ontology/src/extraction-contracts.js";
import { isWorkspaceOcrMedia } from "./mistral-ocr.js";
import {
  LocalPdfOcrBudgetError,
  runLocalPdfOcrFallback,
  type LocalPdfOcrConfig
} from "./pdf-local-ocr.js";
import { readXlsxSheets, XlsxReadError, type XlsxSheetGrid } from "./xlsx-workbook.js";

export const localExtractionLimits = {
  maxNonPdfInputBytes: 32 * 1024 * 1024,
  maxPdfInputBytes: 200 * 1024 * 1024,
  maxPdfPages: 500,
  maxOutputChars: 8_000_000,
  maxTablePassageBytes: 32 * 1024 * 1024,
  maxPassages: 100_000
} as const;

export type PdfToolRunner = (tool: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

export const extractionFailureMessages = {
  version: "The local extractor version has changed. Scan, approve, and import the source again to create a current extraction; previous citations remain preserved.",
  unsupported: "This format is not supported by the local extractor. Use UTF-8 text, CSV, a text-bearing PDF, or an .xlsx workbook.",
  ocrInvalid: "Mistral OCR response failed validation. No derivative was published.",
  ocrUncertain: "Mistral OCR stopped after a call that may have been processed. No automatic retry was sent.",
  ocrLimit: "Mistral OCR was not sent. The file is outside the 200 MiB PDF cap, the 20 MiB image cap, or 1000 pages.",
  ocrUnconfigured: "Mistral OCR was not sent because its environment variable is unset.",
  ocrWorkspaceApproval: "Mistral OCR is the workspace parse engine. Record the workspace approval, including the region and retention terms, before these bytes are sent.",
  ocrSupersedesLocal: "The workspace Mistral OCR engine parsed this file. The local parser was not used.",
  imageUnparsed: "This image has no local parser. It stays unparsed until a human approves Mistral OCR for this exact file.",
  invalidText: "Text is not valid UTF-8 or contains binary control characters. Convert a copy to UTF-8 and import it as a new source version.",
  invalidCsv: "CSV is incomplete or malformed. Repair a copy and import it as a new source version.",
  invalidPdf: "PDF is corrupt, incomplete, or encrypted. Import a complete, readable copy as a new source version.",
  scan: "This PDF has a page without extractable text. Scanned-page OCR is not supported; no complete extraction was produced.",
  limit: "Document exceeds local extraction limits (32 MiB non-PDF input or table passages, 200 MiB PDF input, 8 MiB text, 500 PDF pages, 100000 passages or spreadsheet rows).",
  sheetLabel: "CSV extraction requires the source file label.",
  unavailable: "Local PDF tools are unavailable. Install Poppler pdfinfo and pdftotext, then retry.",
  interrupted: "Local extraction was interrupted. Retry explicitly; the original remains preserved.",
  timeout: "Local extraction exceeded its time limit. Retry explicitly after checking the document.",
  policy: "Current evidence governance blocks local processing. Resolve the governance restriction before retrying.",
  storage: "Original bytes are unavailable or fail their stored content hash. Restore canonical storage before retrying."
} as const;
export class ExtractionFailure extends Error {
  constructor(readonly code: keyof typeof extractionFailureMessages, readonly retryable = false) { super(extractionFailureMessages[code]); }
}
const maxOutput = localExtractionLimits.maxOutputChars;
const maxTablePassageBytes = localExtractionLimits.maxTablePassageBytes;
export async function extractDocument(input: {
  evidenceId: string;
  extractionId: string;
  sourceContentHash: string;
  content: Buffer;
  mediaType: string;
  sheetLabel?: string;
  headerRow?: number;
  maxPdfInputBytes?: number;
  localOcr?: LocalPdfOcrConfig;
  runPdfTool?: PdfToolRunner;
}): Promise<ExtractionArtifact> {
  if (input.maxPdfInputBytes !== undefined && (!Number.isInteger(input.maxPdfInputBytes) || input.maxPdfInputBytes < 1)) {
    throw new ExtractionFailure("limit");
  }
  const maxInputBytes = input.mediaType === "application/pdf"
    ? (input.maxPdfInputBytes ?? localExtractionLimits.maxPdfInputBytes)
    : localExtractionLimits.maxNonPdfInputBytes;
  if (input.content.length > maxInputBytes) throw new ExtractionFailure("limit");
  let format: ExtractionArtifact["format"];
  let passages: ExtractionArtifact["passages"];
  let pdfCoverage: PdfCoverage | undefined;
  let localOcr: LocalOcrProvenance | undefined;
  let warnings: readonly string[] = [];
  let extractor: ExtractionArtifact["extractor"] = { ...localExtractorIdentity };
  let tablePassageBytes = 0;
  const countTableBytes = (value: ExtractionArtifact["passages"][number] | ExtractedTableHeader) => {
    tablePassageBytes += Buffer.byteLength(JSON.stringify(value)) + 1;
    if (tablePassageBytes > maxTablePassageBytes) throw new ExtractionFailure("limit");
  };
  const tableHeaders: ExtractedTableHeader[] = [];
  const addHeader = (header: ExtractedTableHeader) => {
    countTableBytes(header);
    tableHeaders.push(header);
  };
  if (input.mediaType === "application/pdf") {
    format = "pdf";
    const result = await extractPdf(input.content, {
      ...(input.localOcr === undefined ? {} : { localOcr: input.localOcr }),
      ...(input.runPdfTool === undefined ? {} : { runPdfTool: input.runPdfTool })
    });
    passages = result.passages;
    pdfCoverage = result.coverage;
    localOcr = result.localOcr;
    warnings = result.warnings;
    extractor = { ...extractor, engine: result.engine, engineVersion: result.version };
  } else if (["text/plain", "text/csv", "application/csv"].includes(input.mediaType)) {
    const text = decodeText(input.content);
    format = input.mediaType === "text/plain" ? "text" : "csv";
    if (format === "csv" && !input.sheetLabel?.trim()) throw new ExtractionFailure("sheetLabel");
    passages = format === "csv" ? csvRowPassages(text, input.sheetLabel!.trim(), countTableBytes, addHeader, input.headerRow) : textPassages(text);
  } else if (input.mediaType.startsWith("image/") && isWorkspaceOcrMedia(input.mediaType)) {
    throw new ExtractionFailure("imageUnparsed");
  } else if (input.mediaType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") {
    format = "xlsx";
    try {
      passages = readXlsxSheets(input.content).flatMap((sheet) => rowPassages("xlsx", xlsxGrid(sheet), countTableBytes, addHeader, input.headerRow));
    } catch (error) {
      if (error instanceof ExtractionFailure) throw error;
      if (error instanceof XlsxReadError) throw new ExtractionFailure(error.reason === "limit" ? "limit" : "unsupported");
      throw new ExtractionFailure("unsupported");
    }
  } else throw new ExtractionFailure("unsupported");
  const text = passages.map((passage) => passage.text).join("\n\n");
  if (text.length > maxOutput || passages.length > localExtractionLimits.maxPassages) throw new ExtractionFailure("limit");
  try {
    return extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId: input.extractionId,
      evidenceId: input.evidenceId,
      sourceContentHash: input.sourceContentHash,
      extractor,
      format,
      text,
      passages,
      ...(tableHeaders.length ? { tableHeaders } : {}),
      ...(pdfCoverage === undefined ? {} : { pdfCoverage }),
      ...(localOcr === undefined ? {} : { localOcr }),
      ...(warnings.length ? { warnings: [...warnings] } : {})
    });
  } catch (error) {
    if (error instanceof ExtractionFailure) throw error;
    if (error instanceof Error && error.name === "ZodError") throw new ExtractionFailure("limit");
    throw error;
  }
}
function decodeText(content: Buffer): string {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(content); } catch { throw new ExtractionFailure("invalidText"); }
  if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) throw new ExtractionFailure("invalidText");
  if (text.length > maxOutput) throw new ExtractionFailure("limit");
  return text;
}
function textPassages(text: string, page?: number, source?: "local-ocr"): ExtractionArtifact["passages"] {
  const passages: ExtractionArtifact["passages"] = [];
  for (const match of text.matchAll(/[^\r\n]+(?:\r?\n(?!\r?\n)[^\r\n]+)*/g)) {
    if (!match[0].trim()) continue;
    const locator = { block: passages.length + 1, start: match.index, end: match.index + match[0].length };
    passages.push({
      locator: page === undefined ? { kind: "text", ...locator } : { kind: "pdf", page, ...locator },
      text: match[0],
      ...(source === undefined ? {} : { source })
    });
  }
  return passages;
}
interface CellGrid {
  readonly name: string;
  readonly rows: Map<number, Map<number, string>>;
  readonly omitted: Map<number, Set<number>>;
}

function csvRowPassages(text: string, sheet: string, countPassage: (passage: ExtractionArtifact["passages"][number]) => void, addHeader: (header: ExtractedTableHeader) => void, headerRow?: number): ExtractionArtifact["passages"] {
  const rows = new Map<number, Map<number, string>>();
  let row = 1, column = 1, value = "", quoted = false, closed = false;
  const push = () => {
    const cells = rows.get(row) ?? new Map<number, string>();
    cells.set(column, value);
    rows.set(row, cells);
    value = "";
    closed = false;
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"') { if (text[i + 1] === '"') { value += '"'; i++; } else { quoted = false; closed = true; } } else value += char;
    } else if (char === '"') {
      if (value !== "" || closed) throw new ExtractionFailure("invalidCsv");
      quoted = true;
    } else if (char === ",") { push(); column++; if (column > 1024) throw new ExtractionFailure("limit"); }
    else if (char === "\r" || char === "\n") { push(); row++; if (row > 100_001) throw new ExtractionFailure("limit"); column = 1; if (char === "\r" && text[i + 1] === "\n") i++; }
    else { if (closed) throw new ExtractionFailure("invalidCsv"); value += char; }
  }
  if (quoted) throw new ExtractionFailure("invalidCsv");
  if (value !== "" || closed || column > 1) push();
  return rowPassages("csv", { name: sheet, rows, omitted: new Map() }, countPassage, addHeader, headerRow);
}

function xlsxGrid(sheet: XlsxSheetGrid): CellGrid {
  const rows = new Map<number, Map<number, string>>();
  for (const cell of sheet.cells) {
    const columns = rows.get(cell.row) ?? new Map<number, string>();
    columns.set(cell.column, cell.text);
    rows.set(cell.row, columns);
  }
  const omitted = new Map<number, Set<number>>();
  for (const cell of sheet.omitted) {
    const columns = omitted.get(cell.row) ?? new Set<number>();
    columns.add(cell.column);
    omitted.set(cell.row, columns);
  }
  return { name: sheet.name, rows, omitted };
}

function rowPassages(kind: "csv" | "xlsx", grid: CellGrid, countPassage: (passage: ExtractionArtifact["passages"][number]) => void, addHeader: (header: ExtractedTableHeader) => void, requestedHeaderRow?: number): ExtractionArtifact["passages"] {
  if (grid.name.length > 500) throw new ExtractionFailure("limit");
  const rowNumbers = [...new Set([...grid.rows.keys(), ...grid.omitted.keys()])].sort((left, right) => left - right);
  if (rowNumbers.length > 100_001) throw new ExtractionFailure("limit");
  const headerRow = requestedHeaderRow ?? detectHeaderRow(grid, rowNumbers);
  if (headerRow === undefined) return [];
  if (!rowNumbers.includes(headerRow)) throw new ExtractionFailure(kind === "csv" ? "invalidCsv" : "unsupported");
  if (!trimmedColumnCount(grid, headerRow)) return [];
  const columns = new Set<number>();
  for (const row of rowNumbers) {
    for (const column of grid.rows.get(row)?.keys() ?? []) columns.add(column);
    for (const column of grid.omitted.get(row) ?? []) columns.add(column);
  }
  let columnStart = Number.POSITIVE_INFINITY;
  let columnEnd = Number.NEGATIVE_INFINITY;
  for (const column of columns) {
    if (column < columnStart) columnStart = column;
    if (column > columnEnd) columnEnd = column;
  }
  if (!Number.isFinite(columnStart) || columnEnd - columnStart + 1 > 1024) throw new ExtractionFailure("limit");
  const seen = new Map<string, number>();
  const headers: string[] = [];
  const declaredHeaders: { column: number; name: string }[] = [];
  for (let column = columnStart; column <= columnEnd; column++) {
    const name = grid.rows.get(headerRow)?.get(column)?.trim();
    if (name) declaredHeaders.push({ column, name });
    const raw = name || `Column ${column}`;
    if (raw.length > 500) throw new ExtractionFailure("limit");
    const count = seen.get(raw) ?? 0;
    seen.set(raw, count + 1);
    const header = count === 0 ? raw : `${raw} [${column}]`;
    if (header.length > 500) throw new ExtractionFailure("limit");
    headers.push(header);
  }
  const passages: ExtractionArtifact["passages"] = [];
  let incompleteRows = false;
  for (const row of rowNumbers) {
    if (row <= headerRow) continue;
    const values = grid.rows.get(row) ?? new Map<number, string>();
    const omittedColumns = [...(grid.omitted.get(row) ?? [])].filter((column) => column >= columnStart && column <= columnEnd).sort((left, right) => left - right);
    const cells = [];
    for (let column = columnStart; column <= columnEnd; column++) {
      const value = values.get(column)?.trim() ? values.get(column)! : "";
      if (!value.trim()) continue;
      if (value.length > 10_000) throw new ExtractionFailure("limit");
      cells.push({ column, header: headers[column - columnStart]!, value });
    }
    const text = cells.map((cell) => `${cell.header}: ${cell.value}`).join("\n");
    if (!text.trim()) {
      if (omittedColumns.length) incompleteRows = true;
      continue;
    }
    const locator = {
      sheet: grid.name, headerRow, row, columnStart, columnEnd, headers, omittedColumns, cells
    };
    const passage: ExtractionArtifact["passages"][number] = {
      locator: kind === "csv" ? { kind: "csv", ...locator } : { kind: "xlsx", ...locator },
      text
    };
    countPassage(passage);
    passages.push(passage);
    if (passages.length > 100_000) throw new ExtractionFailure("limit");
  }
  addHeader({ sheet: grid.name, headerRow, columnStart, columnEnd, headers, incompleteRows, declaredHeaders });
  return passages;
}

function detectHeaderRow(grid: CellGrid, rowNumbers: readonly number[]): number | undefined {
  const populated = rowNumbers.filter((row) => trimmedColumnCount(grid, row) > 0);
  const [first, next] = populated;
  if (first === undefined || next === undefined || next === first + 1 || trimmedColumnCount(grid, first) > 1) return first;
  return populated.find(row => trimmedColumnCount(grid, row) > 1) ?? first;
}

function trimmedColumnCount(grid: CellGrid, row: number): number {
  let count = 0;
  for (const value of grid.rows.get(row)?.values() ?? []) if (value.trim().length > 0) count += 1;
  return count;
}
async function runTool(tool: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(tool, args, { timeout: 60_000, maxBuffer: maxOutput, encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL: "C" } }, (error, stdout, stderr) => {
      if (error) {
        const code = (error as NodeJS.ErrnoException).code;
        reject(new ExtractionFailure(code === "ENOENT" ? "unavailable" : error.killed ? "timeout" : code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "limit" : "invalidPdf", code === "ENOENT" || error.killed));
      } else resolve({ stdout, stderr });
    });
  });
}
async function extractPdf(
  content: Buffer,
  options?: { readonly localOcr?: LocalPdfOcrConfig; readonly runPdfTool?: PdfToolRunner }
): Promise<{
  passages: ExtractionArtifact["passages"];
  engine: string;
  version: string;
  coverage: PdfCoverage;
  localOcr?: LocalOcrProvenance;
  warnings: readonly string[];
}> {
  if (!content.subarray(0, 8).toString("ascii").startsWith("%PDF-") || !/%%EOF\s*$/.test(content.subarray(-2048).toString("latin1"))) throw new ExtractionFailure("invalidPdf");
  const tool = options?.runPdfTool ?? runTool;
  const directory = await mkdtemp(join(tmpdir(), "cestus-local-extraction-"));
  try {
    const path = join(directory, "original.pdf");
    await writeFile(path, content, { mode: 0o600, flag: "wx" });
    const info = await tool("pdfinfo", [path]);
    const pageCount = Number(/^Pages:\s+(\d+)/m.exec(info.stdout)?.[1]);
    if (info.stderr.trim() || !Number.isInteger(pageCount) || pageCount < 1 || /^Encrypted:\s+yes/m.test(info.stdout)) throw new ExtractionFailure("invalidPdf");
    if (pageCount > localExtractionLimits.maxPdfPages) throw new ExtractionFailure("limit");
    const output = await tool("pdftotext", ["-enc", "UTF-8", "-layout", path, "-"]);
    if (output.stderr.trim()) throw new ExtractionFailure("invalidPdf");
    const pages = output.stdout.split("\f");
    if (pages.at(-1)?.trim() === "") pages.pop();
    if (pages.length !== pageCount) throw new ExtractionFailure("invalidPdf");
    const pagePassages = pages.map((page, index) => textPassages(page, index + 1));
    const zeroTextPages: number[] = [];
    for (let index = 0; index < pagePassages.length; index += 1) {
      if (pagePassages[index]!.length === 0) zeroTextPages.push(index + 1);
    }
    let localOcr: LocalOcrProvenance | undefined;
    let warnings: readonly string[] = [];
    if (zeroTextPages.length > 0) {
      const embeddedChars = pagePassages.flat().map((passage) => passage.text).join("\n\n").length;
      try {
        const ocrResult = await runLocalPdfOcrFallback({
          pdfPath: path,
          zeroTextPages,
          remainingCharBudget: Math.max(0, maxOutput - embeddedChars),
          ...(options?.localOcr === undefined ? {} : { config: options.localOcr })
        });
        warnings = ocrResult.warnings;
        for (const [pageNumber, ocrText] of ocrResult.pageTexts) {
          pagePassages[pageNumber - 1] = textPassages(ocrText, pageNumber, "local-ocr");
        }
        if (ocrResult.available && ocrResult.attemptedPages.length > 0) {
          const extractedPages = ocrResult.attemptedPages.filter((pageNumber) => pagePassages[pageNumber - 1]!.length > 0);
          localOcr = {
            engine: "tesseract",
            engineVersion: ocrResult.tesseractVersion ?? "unknown",
            language: ocrResult.language,
            dpi: ocrResult.dpi,
            psm: ocrResult.psm,
            attemptedPages: [...ocrResult.attemptedPages],
            extractedPages
          };
        }
      } catch (error) {
        if (error instanceof LocalPdfOcrBudgetError) throw new ExtractionFailure("limit");
        throw error;
      }
    }
    const coverage: PdfCoverage = {
      status: pagePassages.some((passages) => passages.length === 0) ? "partial" : "complete",
      pages: pagePassages.map((passages, index) => ({ page: index + 1, status: passages.length === 0 ? "unextracted" : "text-extracted" }))
    };
    const versionResult = await tool("pdftotext", ["-v"]);
    const popplerVersion = /pdftotext version ([\w.-]+)/.exec(versionResult.stderr + versionResult.stdout)?.[1] ?? "unknown";
    const usedLocalOcr = localOcr !== undefined && localOcr.extractedPages.length > 0;
    return {
      passages: pagePassages.flat(),
      engine: usedLocalOcr ? "poppler-pdftotext+tesseract" : "poppler-pdftotext",
      version: usedLocalOcr ? `${popplerVersion}+${localOcr!.engineVersion}` : popplerVersion,
      coverage,
      ...(localOcr === undefined ? {} : { localOcr }),
      warnings
    };
  } finally { await rm(directory, { recursive: true, force: true }); }
}
