import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryHelixGraphTransport, prepareTextSpanNode } from "../../helix-contrib/src/index.js";
import { sha256ContentHash } from "../../helix-contrib/src/provenance.js";
import { extractionArtifactSchema } from "../../ontology/src/extraction-contracts.js";
import { planHelixReplayFromLedger, rebuildHelixFromLedger } from "../../ontology/src/helix-adapter.js";
import {
  extractDocument,
  ExtractionFailure,
  extractionFailureMessages,
  localExtractionLimits,
  type PdfToolRunner
} from "../src/extraction.js";
import {
  mistralOcrLimits,
  type CreatePdfPageRenderer,
  type MistralOcrCall
} from "../src/mistral-ocr.js";
import { runApprovedMistralOcr } from "../src/mistral-ocr-job.js";
import { configureParseEngine } from "../src/parse-engine.js";
import {
  LocalPdfOcrBudgetError,
  parseTesseractVersion,
  resetLocalPdfOcrAvailabilityCache,
  type LocalPdfOcrAdapter
} from "../src/pdf-local-ocr.js";
import { buildIngestionProjection } from "../src/projection.js";
import { createIngestionRuntime } from "../src/runtime.js";
import { syntheticPdf } from "./fixtures/synthetic-pdf.js";
import { createFakeMountedWorkspace } from "./runtime-test-helpers.js";

const actor = { id: "actor_pdf_ocr_test", kind: "human" as const, label: "PDF OCR test" };
const base = { evidenceId: "ev_pdf_test", extractionId: "parse_pdf_test", sourceContentHash: `sha256:${"b".repeat(64)}` };
const disclosure = "Mistral processes this file in the European Union under the operator's published retention schedule.";
const recorded = JSON.parse(readFileSync(new URL("./fixtures/mistral-ocr-page.json", import.meta.url), "utf8")) as {
  pages: Array<{ index: number; markdown: string }>;
};
const validJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  resetLocalPdfOcrAvailabilityCache();
  roots.splice(0).forEach((root) => rmSync(root, { force: true, recursive: true }));
});

function hasPopplerBinaries(): boolean {
  try {
    execFileSync("pdfinfo", ["-v"], { stdio: "ignore" });
    execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function paddedValidPdf(pages: readonly (string | { imageOnly: true })[], minBytes: number): Buffer {
  const basePdf = syntheticPdf(pages);
  if (basePdf.length >= minBytes) return basePdf;
  const objects: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from(`<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
  ];
  for (const [i, text] of pages.entries()) {
    const stream = typeof text === "string"
      ? text === "" ? "" : `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET\n`
      : "q 200 0 0 200 72 500 cm\nBI /W 2 /H 2 /CS /RGB /BPC 8 /F /AHx ID\n000000FFFFFF000000FFFFFF>\nEI\nQ\n";
    objects.push(
      Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`),
      Buffer.from(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`)
    );
  }
  const padBytes = Math.max(0, minBytes - basePdf.length + 128);
  const padHeader = Buffer.from(`<< /Length ${padBytes} >>\nstream\n`);
  const padBody = Buffer.alloc(padBytes, 0x20);
  const padFooter = Buffer.from("\nendstream");
  objects.push(Buffer.concat([padHeader, padBody, padFooter]));

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  let byteOffset = chunks[0]!.length;
  const offsets: number[] = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(byteOffset);
    const prefix = Buffer.from(`${i + 1} 0 obj\n`);
    const suffix = Buffer.from("\nendobj\n");
    chunks.push(prefix, object, suffix);
    byteOffset += prefix.length + object.length + suffix.length;
  }
  const xrefOffset = byteOffset;
  const trailer = Buffer.from(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );
  chunks.push(trailer);
  return Buffer.concat(chunks);
}

function mockPdfTools(pages: readonly string[], version = "25.03.0"): PdfToolRunner {
  return async (tool, args) => {
    if (tool === "pdfinfo") {
      return { stdout: `Pages:          ${pages.length}\nEncrypted:      no\n`, stderr: "" };
    }
    if (tool === "pdftotext" && args[0] === "-v") {
      return { stdout: "", stderr: `pdftotext version ${version}\n` };
    }
    if (tool === "pdftotext") {
      return { stdout: `${pages.join("\f")}\f`, stderr: "" };
    }
    throw new Error(`Unexpected tool ${tool}`);
  };
}

function createFakeImageOcrTransport() {
  const calls: MistralOcrCall[] = [];
  let pageCallIndex = 0;
  return {
    calls,
    ready: () => true,
    recognize: vi.fn(async (call: MistralOcrCall) => {
      calls.push({ ...call, bytes: Buffer.from(call.bytes) });
      pageCallIndex += 1;
      const text = `OCR image call ${pageCallIndex}`;
      return {
        model: "mistral-ocr-2512",
        usage_info: { pages_processed: 1, doc_size_bytes: call.bytes.length },
        pages: [{
          ...structuredClone(recorded.pages[0]),
          index: 0,
          markdown: text,
          blocks: [{ type: "text", content: text, top_left_x: 0, top_left_y: 0, bottom_right_x: 100, bottom_right_y: 20 }],
          confidence_scores: {
            average_page_confidence_score: 0.93,
            word_confidence_scores: [{ confidence: 0.93, start_index: 0, text }]
          }
        }]
      };
    })
  };
}

describe("PDF input byte cap separation and large PDF extraction", () => {
  it("keeps the 32 MiB cap for non-PDF inputs while allowing >32 MiB PDFs up to 200 MiB", async () => {
    expect(localExtractionLimits.maxNonPdfInputBytes).toBe(32 * 1024 * 1024);
    expect(localExtractionLimits.maxPdfInputBytes).toBe(200 * 1024 * 1024);

    const oversizedText = Buffer.alloc(32 * 1024 * 1024 + 1, 0x61);
    await expect(extractDocument({ ...base, mediaType: "text/plain", content: oversizedText }))
      .rejects.toMatchObject({ code: "limit" });

    const oversizedCsv = Buffer.alloc(32 * 1024 * 1024 + 1, 0x61);
    await expect(extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "huge.csv", content: oversizedCsv }))
      .rejects.toMatchObject({ code: "limit" });

    const pdf33MiB = paddedValidPdf(["Embedded page one", "Embedded page two"], 33 * 1024 * 1024);
    expect(pdf33MiB.length).toBeGreaterThan(32 * 1024 * 1024);
    const extracted = await extractDocument({
      ...base,
      mediaType: "application/pdf",
      content: pdf33MiB,
      runPdfTool: mockPdfTools(["Embedded page one", "Embedded page two"])
    });
    expect(extracted.format).toBe("pdf");
    expect(extracted.extractor.engine).toBe("poppler-pdftotext");
    expect(extracted.pdfCoverage).toEqual({
      status: "complete",
      pages: [{ page: 1, status: "text-extracted" }, { page: 2, status: "text-extracted" }]
    });
    expect(extracted.passages.map((passage) => passage.text)).toEqual(["Embedded page one", "Embedded page two"]);
  });

  it("enforces the configurable PDF input byte cap, 500-page cap, and 8 MiB text output cap", async () => {
    const toolSpy = vi.fn(mockPdfTools(["Page 1"]));
    const pdf = syntheticPdf(["Page 1"]);
    await expect(extractDocument({
      ...base,
      mediaType: "application/pdf",
      content: pdf,
      maxPdfInputBytes: pdf.length - 1,
      runPdfTool: toolSpy
    })).rejects.toMatchObject({ code: "limit" });
    expect(toolSpy).not.toHaveBeenCalled();

    await expect(extractDocument({
      ...base,
      mediaType: "application/pdf",
      content: pdf,
      runPdfTool: mockPdfTools(Array.from({ length: 501 }, (_, index) => `Page ${index + 1}`))
    })).rejects.toMatchObject({ code: "limit" });

    await expect(extractDocument({
      ...base,
      mediaType: "application/pdf",
      content: pdf,
      runPdfTool: mockPdfTools(["x".repeat(localExtractionLimits.maxOutputChars + 1)])
    })).rejects.toMatchObject({ code: "limit" });
  });

  it("extracts a >32 MiB valid PDF with real Poppler pdfinfo and pdftotext when installed", async () => {
    if (!hasPopplerBinaries()) return;
    const largePdf = paddedValidPdf(["Giant embedded PDF page one", "Second page needle"], 33 * 1024 * 1024);
    expect(largePdf.length).toBeGreaterThan(32 * 1024 * 1024);
    const result = await extractDocument({
      ...base,
      mediaType: "application/pdf",
      content: largePdf
    });
    expect(result.extractor.engine).toBe("poppler-pdftotext");
    expect(result.pdfCoverage).toEqual({
      status: "complete",
      pages: [{ page: 1, status: "text-extracted" }, { page: 2, status: "text-extracted" }]
    });
    expect(result.text).toContain("Giant embedded PDF page one");
    expect(result.text).toContain("Second page needle");
  });
});

describe("local pdftoppm + tesseract zero-text PDF page OCR fallback", () => {
  it("parses tesseract version banners cleanly", () => {
    expect(parseTesseractVersion("tesseract 5.3.4\n leptonica-1.82.0")).toBe("5.3.4");
    expect(parseTesseractVersion("tesseract v5.4.1.20240606")).toBe("5.4.1.20240606");
    expect(parseTesseractVersion("unexpected output")).toBe("unknown");
  });

  it("OCRs only zero-text pages, records provenance, preserves page locators, cleans temp dirs, and makes zero network calls", async () => {
    vi.stubGlobal("fetch", () => { throw new Error("network forbidden"); });
    const renderedPages: number[] = [];
    const ocrDirs = new Set<string>();
    const adapter: LocalPdfOcrAdapter = {
      probe: vi.fn(async () => ({ available: true as const, tesseractVersion: "5.3.4" })),
      renderPageToImage: vi.fn(async ({ page, outputPrefix }) => {
        renderedPages.push(page);
        ocrDirs.add(dirname(outputPrefix));
        const imagePath = `${outputPrefix}.png`;
        writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return imagePath;
      }),
      recognizeImage: vi.fn(async ({ imagePath }) => {
        expect(existsSync(imagePath)).toBe(true);
        return `Scanned text from ${imagePath.split("/").at(-1)?.replace(".png", "")}\f`;
      })
    };

    const result = await extractDocument({
      ...base,
      mediaType: "application/pdf",
      content: syntheticPdf(["Embedded page one", { imageOnly: true }, "Embedded page three", { imageOnly: true }]),
      runPdfTool: mockPdfTools(["Embedded page one", "   \n ", "Embedded page three", ""]),
      localOcr: { adapter, dpi: 150, language: "eng", psm: 6, concurrency: 2 }
    });

    expect(renderedPages.sort((a, b) => a - b)).toEqual([2, 4]);
    expect(result.extractor).toMatchObject({
      engine: "poppler-pdftotext+tesseract",
      engineVersion: "25.03.0+5.3.4"
    });
    expect(result.pdfCoverage).toEqual({
      status: "complete",
      pages: [
        { page: 1, status: "text-extracted" },
        { page: 2, status: "text-extracted" },
        { page: 3, status: "text-extracted" },
        { page: 4, status: "text-extracted" }
      ]
    });
    expect(result.localOcr).toEqual({
      engine: "tesseract",
      engineVersion: "5.3.4",
      language: "eng",
      dpi: 150,
      psm: 6,
      attemptedPages: [2, 4],
      extractedPages: [2, 4]
    });
    expect(result.warnings).toBeUndefined();
    expect(result.passages).toEqual([
      { locator: { kind: "pdf", page: 1, block: 1, start: 0, end: 17 }, text: "Embedded page one" },
      { locator: { kind: "pdf", page: 2, block: 1, start: 0, end: 24 }, text: "Scanned text from page-2", source: "local-ocr" },
      { locator: { kind: "pdf", page: 3, block: 1, start: 0, end: 19 }, text: "Embedded page three" },
      { locator: { kind: "pdf", page: 4, block: 1, start: 0, end: 24 }, text: "Scanned text from page-4", source: "local-ocr" }
    ]);
    expect(result.text).not.toContain("\f");
    expect([...ocrDirs].every((dir) => !existsSync(dir))).toBe(true);
  });

  it("degrades cleanly when tesseract is absent without failing extraction or leaking temp files", async () => {
    const adapter: LocalPdfOcrAdapter = {
      probe: vi.fn(async () => ({ available: false as const, missing: ["tesseract"] as const })),
      renderPageToImage: vi.fn(async () => { throw new Error("should not render"); }),
      recognizeImage: vi.fn(async () => { throw new Error("should not recognize"); })
    };

    const result = await extractDocument({
      ...base,
      mediaType: "application/pdf",
      content: syntheticPdf([{ imageOnly: true }, { imageOnly: true }]),
      runPdfTool: mockPdfTools(["", ""]),
      localOcr: { adapter }
    });

    expect(adapter.renderPageToImage).not.toHaveBeenCalled();
    expect(adapter.recognizeImage).not.toHaveBeenCalled();
    expect(result.extractor.engine).toBe("poppler-pdftotext");
    expect(result.pdfCoverage).toEqual({
      status: "partial",
      pages: [{ page: 1, status: "unextracted" }, { page: 2, status: "unextracted" }]
    });
    expect(result.passages).toEqual([]);
    expect(result.localOcr).toBeUndefined();
    expect(result.warnings).toEqual([
      "Local OCR unavailable: tesseract not installed; 2 zero-text PDF page(s) remain unextracted."
    ]);
  });

  it("keeps other pages when one zero-text page fails or times out during local OCR", async () => {
    const ocrDirs = new Set<string>();
    const adapter: LocalPdfOcrAdapter = {
      probe: async () => ({ available: true, tesseractVersion: "5.3.4" }),
      renderPageToImage: async ({ page, outputPrefix }) => {
        ocrDirs.add(dirname(outputPrefix));
        const imagePath = `${outputPrefix}.png`;
        writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        if (page === 2) throw new Error("timeout");
        return imagePath;
      },
      recognizeImage: async ({ imagePath }) => `Recognized ${imagePath.split("/").at(-1)?.replace(".png", "")}`
    };

    const result = await extractDocument({
      ...base,
      mediaType: "application/pdf",
      content: syntheticPdf([{ imageOnly: true }, { imageOnly: true }, { imageOnly: true }]),
      runPdfTool: mockPdfTools(["", "", ""]),
      localOcr: { adapter, concurrency: 2 }
    });

    expect(result.pdfCoverage).toEqual({
      status: "partial",
      pages: [
        { page: 1, status: "text-extracted" },
        { page: 2, status: "unextracted" },
        { page: 3, status: "text-extracted" }
      ]
    });
    expect(result.passages.map((passage) => passage.locator)).toEqual([
      expect.objectContaining({ kind: "pdf", page: 1 }),
      expect.objectContaining({ kind: "pdf", page: 3 })
    ]);
    expect(result.localOcr).toMatchObject({ attemptedPages: [1, 2, 3], extractedPages: [1, 3] });
    expect(result.warnings).toEqual([
      "Local OCR failed or timed out on 1 PDF page(s); those pages remain unextracted."
    ]);
    expect([...ocrDirs].every((dir) => !existsSync(dir))).toBe(true);
  });

  it("enforces bounded concurrency and maxOutput budget during local OCR", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const boundedAdapter: LocalPdfOcrAdapter = {
      probe: async () => ({ available: true, tesseractVersion: "5.3.4" }),
      renderPageToImage: async ({ outputPrefix }) => {
        const imagePath = `${outputPrefix}.png`;
        writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return imagePath;
      },
      recognizeImage: async ({ imagePath }) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        return `Text ${imagePath.split("/").at(-1)?.replace(".png", "")}`;
      }
    };

    const sixPages = Array.from({ length: 6 }, () => ({ imageOnly: true as const }));
    const boundedResult = await extractDocument({
      ...base,
      mediaType: "application/pdf",
      content: syntheticPdf(sixPages),
      runPdfTool: mockPdfTools(Array.from({ length: 6 }, () => "")),
      localOcr: { adapter: boundedAdapter, concurrency: 2 }
    });
    expect(peakInFlight).toBeLessThanOrEqual(2);
    expect(boundedResult.localOcr?.extractedPages).toEqual([1, 2, 3, 4, 5, 6]);
    expect(boundedResult.passages.map((passage) => passage.locator.kind === "pdf" ? passage.locator.page : 0)).toEqual([1, 2, 3, 4, 5, 6]);

    const ocrDirs = new Set<string>();
    const budgetAdapter: LocalPdfOcrAdapter = {
      probe: async () => ({ available: true, tesseractVersion: "5.3.4" }),
      renderPageToImage: async ({ outputPrefix }) => {
        ocrDirs.add(dirname(outputPrefix));
        const imagePath = `${outputPrefix}.png`;
        writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return imagePath;
      },
      recognizeImage: async () => {
        throw new LocalPdfOcrBudgetError();
      }
    };

    await expect(extractDocument({
      ...base,
      mediaType: "application/pdf",
      content: syntheticPdf([{ imageOnly: true }, { imageOnly: true }]),
      runPdfTool: mockPdfTools(["", ""]),
      localOcr: { adapter: budgetAdapter, concurrency: 1 }
    })).rejects.toMatchObject({ code: "limit" });
    expect([...ocrDirs].every((dir) => !existsSync(dir))).toBe(true);
  });

  it("extracts scanned PDFs end-to-end through ingestion runtime and replays into HelixDB", async () => {
    const workspace = createFakeMountedWorkspace();
    roots.push(workspace.rootDir);
    const sourceRoot = join(workspace.rootDir, "source");
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, "scanned.pdf"), syntheticPdf([{ imageOnly: true }, { imageOnly: true }]));
    const adapter: LocalPdfOcrAdapter = {
      probe: async () => ({ available: true, tesseractVersion: "5.3.4" }),
      renderPageToImage: async ({ outputPrefix }) => {
        const imagePath = `${outputPrefix}.png`;
        writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return imagePath;
      },
      recognizeImage: async ({ imagePath }) => `Local OCR evidence ${imagePath.split("/").at(-1)?.replace(".png", "")}`
    };

    const runtime = createIngestionRuntime({
      mountedWorkspace: workspace,
      actor,
      localExtraction: {
        runPdfTool: mockPdfTools(["", ""]),
        localOcr: { adapter }
      }
    });
    await runtime.registerSource({ sourceCollectionId: "src_scan", label: "Scanned", rootUri: `file://${sourceRoot}`, sourceRoot });
    await runtime.dryRunScan({ sourceCollectionId: "src_scan", scanBatchId: "scan_1" });
    await runtime.approveRawImport({ sourceCollectionId: "src_scan", scanBatchId: "scan_1", importBatchId: "imp_1", approvedBy: actor.id });
    await runtime.importApproved({ sourceCollectionId: "src_scan", scanBatchId: "scan_1", importBatchId: "imp_1" });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });

    const events = await workspace.ledger.readAll();
    const job = [...buildIngestionProjection(events).parseJobs.values()][0]!;
    expect(job).toMatchObject({ state: "succeeded", coverageStatus: "complete" });
    const artifact = extractionArtifactSchema.parse(JSON.parse((await workspace.derivativeStore.get(job.outputHash as `sha256:${string}`)).toString("utf8")));
    expect(artifact.extractor.engine).toBe("poppler-pdftotext+tesseract");
    expect(artifact.passages).toHaveLength(2);
    expect(artifact.passages[0]).toMatchObject({ source: "local-ocr", locator: { kind: "pdf", page: 1 } });
    expect(artifact.passages[1]).toMatchObject({ source: "local-ocr", locator: { kind: "pdf", page: 2 } });

    const plan = await planHelixReplayFromLedger({
      events,
      databaseName: "ws_local_ocr",
      blobStore: workspace.blobStore,
      derivativeStore: workspace.derivativeStore
    });
    const spans = plan.entries.filter((entry) => entry.kind === "text-span").map((entry) => prepareTextSpanNode(entry));
    expect(spans).toHaveLength(2);
    expect(spans[0]?.spanHash).toBe(sha256ContentHash(artifact.passages[0]!.text));
    expect(spans[1]?.spanHash).toBe(sha256ContentHash(artifact.passages[1]!.text));
  });
});

describe("Mistral OCR >50 MB PDF pdftoppm page-image fallback", () => {
  async function setupOversizedPdfWorkspace(options?: {
    readonly pdfBytes?: Buffer;
    readonly pageCount?: number;
    readonly createPdfPageRenderer?: CreatePdfPageRenderer;
  }) {
    vi.stubGlobal("fetch", () => { throw new Error("network"); });
    const workspace = createFakeMountedWorkspace();
    roots.push(workspace.rootDir);
    const sourceRoot = join(workspace.rootDir, "source");
    mkdirSync(sourceRoot);
    const pageCount = options?.pageCount ?? 3;
    const pdfBytes = options?.pdfBytes ?? paddedValidPdf(
      Array.from({ length: pageCount }, () => ({ imageOnly: true as const })),
      mistralOcrLimits.maxPdfBytes + 1024
    );
    writeFileSync(join(sourceRoot, "giant-scan.pdf"), pdfBytes);
    const client = createFakeImageOcrTransport();
    const renderedPages: number[] = [];
    let closeCount = 0;
    const defaultCreateRenderer: CreatePdfPageRenderer = vi.fn(async () => ({
      renderPage: async (pageIndex: number) => {
        renderedPages.push(pageIndex);
        return { mediaType: "image/jpeg" as const, bytes: validJpegBytes };
      },
      close: async () => {
        closeCount += 1;
      }
    }));
    const createRenderer = options?.createPdfPageRenderer ?? defaultCreateRenderer;
    const runtime = createIngestionRuntime({
      mountedWorkspace: workspace,
      actor,
      mistralOcr: {
        transport: client,
        countPdfPages: async () => pageCount,
        createPdfPageRenderer: createRenderer
      }
    });
    await runtime.registerSource({ sourceCollectionId: "src_big", label: "Giant scan", rootUri: `file://${sourceRoot}`, sourceRoot });
    await runtime.dryRunScan({ sourceCollectionId: "src_big", scanBatchId: "scan_big" });
    await runtime.approveRawImport({ sourceCollectionId: "src_big", scanBatchId: "scan_big", importBatchId: "imp_big", approvedBy: actor.id });
    await runtime.importApproved({ sourceCollectionId: "src_big", scanBatchId: "scan_big", importBatchId: "imp_big" });
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    return {
      workspace,
      runtime,
      client,
      evidence,
      renderedPages,
      getCloseCount: () => closeCount,
      createRenderer
    };
  }

  it("approves and runs a >50 MB PDF via single-page image OCR calls, preserves PDF page locators, and replays without network calls", async () => {
    const { workspace, runtime, client, evidence, renderedPages, getCloseCount, createRenderer } = await setupOversizedPdfWorkspace({ pageCount: 3 });
    expect(evidence.sizeBytes).toBeGreaterThan(mistralOcrLimits.maxPdfBytes);

    const approved = await runtime.approveMistralOcr({
      evidenceId: evidence.evidenceId,
      contentHash: evidence.contentHash,
      approvedBy: actor.id,
      regionRetention: disclosure
    });
    expect(approved).toMatchObject({
      ok: true,
      plan: {
        byteCount: evidence.sizeBytes,
        pageCount: 3,
        callCount: 3,
        repeatedTransferBytes: null,
        maxImageTransferBytes: 3 * mistralOcrLimits.maxImageBytes,
        transportMode: "pdf-page-images",
        windows: [{ firstPage: 0, lastPage: 0 }, { firstPage: 1, lastPage: 1 }, { firstPage: 2, lastPage: 2 }]
      }
    });
    if (!approved.ok) throw new Error(approved.error.message);

    const ran = await runtime.runMistralOcr({
      evidenceId: evidence.evidenceId,
      approvalEventId: approved.eventIds[0]!,
      acknowledgedCallCount: 3
    });
    expect(ran).toMatchObject({ ok: true, networkCalls: 3 });
    if (!ran.ok) throw new Error(ran.error.message);

    expect(renderedPages).toEqual([0, 1, 2]);
    expect(getCloseCount()).toBe(1);
    expect(client.calls).toHaveLength(3);
    expect(client.calls.every((call) => call.mediaType === "image/jpeg" && call.pages === undefined)).toBe(true);

    const artifact = extractionArtifactSchema.parse(
      JSON.parse((await workspace.derivativeStore.get(ran.job.outputHash as `sha256:${string}`)).toString("utf8"))
    );
    expect(artifact.format).toBe("pdf");
    expect(artifact.extractor).toMatchObject({ name: "mistral-ocr", engine: "mistral-ocr-2512", engineVersion: "mistral-ocr-2512" });
    expect(artifact.pdfCoverage).toEqual({
      status: "complete",
      pages: [
        { page: 1, status: "text-extracted" },
        { page: 2, status: "text-extracted" },
        { page: 3, status: "text-extracted" }
      ]
    });
    expect(artifact.pageConfidence).toEqual([
      { page: 1, confidence: 0.93 },
      { page: 2, confidence: 0.93 },
      { page: 3, confidence: 0.93 }
    ]);
    expect(artifact.passages.map((passage) => ({ locator: passage.locator, text: passage.text }))).toEqual([
      { locator: { kind: "pdf", page: 1, block: 1, start: 0, end: 16 }, text: "OCR image call 1" },
      { locator: { kind: "pdf", page: 2, block: 1, start: 0, end: 16 }, text: "OCR image call 2" },
      { locator: { kind: "pdf", page: 3, block: 1, start: 0, end: 16 }, text: "OCR image call 3" }
    ]);
    expect(artifact.ocrBlocks?.map((block) => ({ page: block.page, windowId: block.windowId }))).toEqual([
      { page: 0, windowId: "win_0_0" },
      { page: 1, windowId: "win_1_1" },
      { page: 2, windowId: "win_2_2" }
    ]);

    const rerun = await runtime.runMistralOcr({
      evidenceId: evidence.evidenceId,
      approvalEventId: approved.eventIds[0]!,
      acknowledgedCallCount: 3
    });
    expect(rerun).toMatchObject({ ok: true, networkCalls: 0, job: { outputHash: ran.job.outputHash } });
    expect(createRenderer).toHaveBeenCalledTimes(1);
    expect(client.recognize).toHaveBeenCalledTimes(3);

    const events = await workspace.ledger.readAll();
    const rebuilt = await rebuildHelixFromLedger({
      events,
      databaseName: "ws_big_ocr",
      blobStore: workspace.blobStore,
      derivativeStore: workspace.derivativeStore,
      transport: new InMemoryHelixGraphTransport()
    });
    expect(rebuilt.ledgerEventCount).toBe(events.length);
  });

  it("handles >50 MB PDFs in workspace Mistral OCR mode via runParseJobs", async () => {
    const { workspace, runtime, client, renderedPages, getCloseCount } = await setupOversizedPdfWorkspace({ pageCount: 2 });
    expect(await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure }))
      .toMatchObject({ ok: true, engine: "mistral-ocr", approved: true });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });

    expect(renderedPages).toEqual([0, 1]);
    expect(getCloseCount()).toBe(1);
    expect(client.recognize).toHaveBeenCalledTimes(2);
    const jobs = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()];
    expect(jobs.find((job) => job.parser.name === "mistral-ocr")).toMatchObject({ state: "succeeded", coverageStatus: "complete" });
    expect(jobs.find((job) => job.parser.name === "cestus-local-extraction")).toMatchObject({
      state: "failed",
      retryable: false,
      message: extractionFailureMessages.ocrSupersedesLocal
    });
  });

  it("enforces governance quarantine, secret scanning, and uncertain-window protection on >50 MB PDFs", async () => {
    const { workspace, runtime, client, evidence, createRenderer } = await setupOversizedPdfWorkspace({ pageCount: 2 });
    await workspace.ledger.append({
      type: "evidence.quarantined",
      version: 1,
      streamId: `governance_evidence_${evidence.evidenceId}`,
      context: {
        actor,
        occurredAt: "2026-12-20T00:00:00.000Z",
        correlationId: "corr_quarantine",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", ingestion: "0.1.0" }
      },
      payload: {
        evidenceId: evidence.evidenceId,
        quarantineId: "quarantine_test_001",
        quarantinedBy: actor.id,
        reason: "Contains restricted credential",
        lockLevel: "all"
      }
    });
    const approved = await runtime.approveMistralOcr({
      evidenceId: evidence.evidenceId,
      contentHash: evidence.contentHash,
      approvedBy: actor.id,
      regionRetention: disclosure
    });
    if (!approved.ok) throw new Error(approved.error.message);
    expect(await runtime.runMistralOcr({
      evidenceId: evidence.evidenceId,
      approvalEventId: approved.eventIds[0]!,
      acknowledgedCallCount: 2
    })).toMatchObject({ ok: false, error: { code: "INGESTION_OCR_SEND_BLOCKED" } });
    expect(createRenderer).not.toHaveBeenCalled();
    expect(client.recognize).not.toHaveBeenCalled();

    const secretKey = "test-only-big-pdf-secret";
    const previousKey = process.env.MISTRAL_API_KEY;
    process.env.MISTRAL_API_KEY = secretKey;
    try {
      const secretSetup = await setupOversizedPdfWorkspace({ pageCount: 1 });
      const secretApproval = await secretSetup.runtime.approveMistralOcr({
        evidenceId: secretSetup.evidence.evidenceId,
        contentHash: secretSetup.evidence.contentHash,
        approvedBy: actor.id,
        regionRetention: disclosure
      });
      if (!secretApproval.ok) throw new Error(secretApproval.error.message);
      secretSetup.client.recognize.mockResolvedValueOnce({
        model: "mistral-ocr-2512",
        usage_info: { pages_processed: 1, doc_size_bytes: 14 },
        pages: [{
          ...structuredClone(recorded.pages[0]),
          index: 0,
          markdown: `Leaked ${secretKey}`,
          blocks: [{ type: "text", content: `Leaked ${secretKey}`, top_left_x: 0, top_left_y: 0, bottom_right_x: 10, bottom_right_y: 10 }],
          confidence_scores: {
            average_page_confidence_score: 0.9,
            word_confidence_scores: [{ confidence: 0.9, start_index: 0, text: `Leaked ${secretKey}` }]
          }
        }]
      });
      expect(await secretSetup.runtime.runMistralOcr({
        evidenceId: secretSetup.evidence.evidenceId,
        approvalEventId: secretApproval.eventIds[0]!,
        acknowledgedCallCount: 1
      })).toMatchObject({ ok: false, error: { message: extractionFailureMessages.ocrInvalid } });
      expect((await secretSetup.workspace.ledger.readAll()).some((event) => event.type === "ingestion.ocr.window.stored")).toBe(false);
    } finally {
      if (previousKey === undefined) delete process.env.MISTRAL_API_KEY;
      else process.env.MISTRAL_API_KEY = previousKey;
    }

    const uncertainSetup = await setupOversizedPdfWorkspace({ pageCount: 2 });
    const uncertainApproval = await uncertainSetup.runtime.approveMistralOcr({
      evidenceId: uncertainSetup.evidence.evidenceId,
      contentHash: uncertainSetup.evidence.contentHash,
      approvedBy: actor.id,
      regionRetention: disclosure
    });
    if (!uncertainApproval.ok) throw new Error(uncertainApproval.error.message);
    const defaultImpl = uncertainSetup.client.recognize.getMockImplementation()!;
    uncertainSetup.client.recognize.mockImplementationOnce(defaultImpl);
    uncertainSetup.client.recognize.mockRejectedValueOnce(new Error("network drop on page 2"));
    expect(await uncertainSetup.runtime.runMistralOcr({
      evidenceId: uncertainSetup.evidence.evidenceId,
      approvalEventId: uncertainApproval.eventIds[0]!,
      acknowledgedCallCount: 2
    })).toMatchObject({ ok: false, error: { message: extractionFailureMessages.ocrUncertain } });
    expect(uncertainSetup.getCloseCount()).toBe(1);
    const events = await uncertainSetup.workspace.ledger.readAll();
    expect(events.filter((event) => event.type === "ingestion.ocr.window.stored")).toHaveLength(1);
    expect(events.filter((event) => event.type === "ingestion.ocr.window.dispatched")).toHaveLength(2);

    const retryApproval = await uncertainSetup.runtime.approveMistralOcr({
      evidenceId: uncertainSetup.evidence.evidenceId,
      contentHash: uncertainSetup.evidence.contentHash,
      approvedBy: actor.id,
      regionRetention: `${disclosure} Re-approved.`
    });
    if (!retryApproval.ok) throw new Error(retryApproval.error.message);
    expect(await uncertainSetup.runtime.runMistralOcr({
      evidenceId: uncertainSetup.evidence.evidenceId,
      approvalEventId: retryApproval.eventIds[0]!,
      acknowledgedCallCount: 2
    })).toMatchObject({ ok: false, error: { message: extractionFailureMessages.ocrUncertain } });
    expect(uncertainSetup.client.recognize).toHaveBeenCalledTimes(2);
  });

  it("keeps transient pdftoppm unavailability retryable without recording an uncertain dispatch", async () => {
    let available = false;
    let closeCalls = 0;
    const flakyRenderer: CreatePdfPageRenderer = async () => ({
      renderPage: async () => {
        if (!available) throw new Error("unavailable");
        return { mediaType: "image/jpeg", bytes: validJpegBytes };
      },
      close: async () => {
        closeCalls += 1;
      }
    });
    const { workspace, runtime, client, evidence } = await setupOversizedPdfWorkspace({
      pageCount: 2,
      createPdfPageRenderer: flakyRenderer
    });
    const approved = await runtime.approveMistralOcr({
      evidenceId: evidence.evidenceId,
      contentHash: evidence.contentHash,
      approvedBy: actor.id,
      regionRetention: disclosure
    });
    if (!approved.ok) throw new Error(approved.error.message);

    expect(await runtime.runMistralOcr({
      evidenceId: evidence.evidenceId,
      approvalEventId: approved.eventIds[0]!,
      acknowledgedCallCount: 2
    })).toMatchObject({ ok: false, error: { code: "INGESTION_OCR_SEND_BLOCKED" } });
    expect(closeCalls).toBe(1);
    expect(client.recognize).not.toHaveBeenCalled();
    expect((await workspace.ledger.readAll()).some((event) => event.type === "ingestion.ocr.window.dispatched")).toBe(false);

    const listedJobs = await runtime.listJobs({});
    expect(listedJobs.ok).toBe(true);
    if (!listedJobs.ok) throw new Error(listedJobs.error.message);
    const mistralJob = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()]
      .find((job) => job.parser.name === "mistral-ocr")!;
    expect(listedJobs.jobs.find((job) => job.jobId === mistralJob.parseJobId)?.retryable).toBe(false);
    expect(await runtime.retryJob({ jobId: mistralJob.parseJobId })).toMatchObject({
      ok: false,
      error: { code: "INGESTION_JOB_NOT_RETRYABLE" }
    });

    available = true;
    const recovered = await runtime.runMistralOcr({
      evidenceId: evidence.evidenceId,
      approvalEventId: approved.eventIds[0]!,
      acknowledgedCallCount: 2
    });
    expect(recovered).toMatchObject({ ok: true, networkCalls: 2 });
    expect(closeCalls).toBe(2);
  });

  it("prevents duplicate OCR dispatches when two processes race to render the same >50 MB PDF page", async () => {
    const { workspace, runtime, evidence } = await setupOversizedPdfWorkspace({ pageCount: 1 });
    const approved = await runtime.approveMistralOcr({
      evidenceId: evidence.evidenceId,
      contentHash: evidence.contentHash,
      approvedBy: actor.id,
      regionRetention: disclosure
    });
    if (!approved.ok) throw new Error(approved.error.message);
    const approvalEventId = approved.eventIds[0]!;

    let arrived = 0;
    let notifyFirstRendering!: () => void;
    const firstRendering = new Promise<void>((resolve) => { notifyFirstRendering = resolve; });
    let releaseSecondRender!: () => void;
    const secondRenderGate = new Promise<void>((resolve) => { releaseSecondRender = resolve; });
    let notifyBothRendered!: () => void;
    const bothRendered = new Promise<void>((resolve) => { notifyBothRendered = resolve; });
    let releaseFirstNetwork!: () => void;
    const firstNetworkGate = new Promise<void>((resolve) => { releaseFirstNetwork = resolve; });

    const sharedTransport = createFakeImageOcrTransport();
    const originalRecognize = sharedTransport.recognize.getMockImplementation()!;
    sharedTransport.recognize.mockImplementation(async (call) => {
      releaseSecondRender();
      await firstNetworkGate;
      return originalRecognize(call);
    });

    const racingRenderer: CreatePdfPageRenderer = async () => ({
      renderPage: async () => {
        arrived += 1;
        const myTurn = arrived;
        if (arrived === 1) notifyFirstRendering();
        if (arrived === 2) notifyBothRendered();
        await bothRendered;
        if (myTurn === 2) await secondRenderGate;
        return { mediaType: "image/jpeg" as const, bytes: validJpegBytes };
      },
      close: async () => {}
    });

    const deps = {
      ledger: workspace.ledger,
      blobStore: workspace.blobStore,
      derivativeStore: workspace.derivativeStore,
      human: actor,
      transport: sharedTransport,
      countPdfPages: async () => 1,
      createPdfPageRenderer: racingRenderer
    };

    const runOne = runApprovedMistralOcr(deps, { evidenceId: evidence.evidenceId, approvalEventId, acknowledgedCallCount: 1 });
    await firstRendering;
    const runTwo = runApprovedMistralOcr(deps, { evidenceId: evidence.evidenceId, approvalEventId, acknowledgedCallCount: 1 });
    const secondResult = await runTwo;
    expect(secondResult).toEqual({ ok: false, error: "uncertain" });
    releaseFirstNetwork();
    const firstResult = await runOne;
    expect(firstResult).toMatchObject({ ok: true, networkCalls: 1 });
    expect(sharedTransport.recognize).toHaveBeenCalledTimes(1);
    expect((await workspace.ledger.readAll()).filter((event) => event.type === "ingestion.ocr.window.dispatched")).toHaveLength(1);
  });

  it("stops uploading remaining >50 MB PDF pages immediately if workspace OCR approval is revoked mid-job", async () => {
    const { workspace, runtime, client, renderedPages } = await setupOversizedPdfWorkspace({ pageCount: 3 });
    expect(await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure }))
      .toMatchObject({ ok: true, engine: "mistral-ocr", approved: true });

    const originalRecognize = client.recognize.getMockImplementation()!;
    client.recognize.mockImplementationOnce(async (call) => {
      const response = await originalRecognize(call);
      await configureParseEngine({
        ledger: workspace.ledger,
        human: actor,
        workspaceId: workspace.workspaceId,
        engine: "poppler-with-approval"
      });
      return response;
    });

    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(client.recognize).toHaveBeenCalledTimes(1);
    expect(renderedPages).toEqual([0]);
    const events = await workspace.ledger.readAll();
    expect(events.filter((event) => event.type === "ingestion.ocr.window.dispatched")).toHaveLength(1);
    expect(events.filter((event) => event.type === "ingestion.ocr.window.stored")).toHaveLength(1);
    const mistralJob = [...buildIngestionProjection(events).parseJobs.values()].find((job) => job.parser.name === "mistral-ocr");
    expect(mistralJob).toMatchObject({ state: "failed", retryable: false, message: extractionFailureMessages.ocrWorkspaceApproval });
  });

  it("fails closed when a rendered page image exceeds maxImageBytes without dispatching", async () => {
    const hugeImageRenderer: CreatePdfPageRenderer = async () => ({
      renderPage: async () => {
        const oversized = Buffer.alloc(mistralOcrLimits.maxImageBytes + 1, 0x00);
        validJpegBytes.copy(oversized);
        return { mediaType: "image/jpeg", bytes: oversized };
      },
      close: async () => {}
    });
    const { workspace, runtime, client, evidence } = await setupOversizedPdfWorkspace({
      pageCount: 1,
      createPdfPageRenderer: hugeImageRenderer
    });
    const approved = await runtime.approveMistralOcr({
      evidenceId: evidence.evidenceId,
      contentHash: evidence.contentHash,
      approvedBy: actor.id,
      regionRetention: disclosure
    });
    if (!approved.ok) throw new Error(approved.error.message);
    expect(await runtime.runMistralOcr({
      evidenceId: evidence.evidenceId,
      approvalEventId: approved.eventIds[0]!,
      acknowledgedCallCount: 1
    })).toMatchObject({ ok: false, error: { code: "INGESTION_OCR_SEND_BLOCKED" } });
    expect(client.recognize).not.toHaveBeenCalled();
    expect((await workspace.ledger.readAll()).some((event) => event.type === "ingestion.ocr.window.dispatched")).toBe(false);
  });
});
