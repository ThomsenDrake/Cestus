import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { extractionArtifactSchema, mistralOcrEndpoint } from "../../ontology/src/extraction-contracts.js";
import {
  assessOcrAdmission,
  buildMistralOcrRequestBody,
  composeMistralOcrArtifact,
  createMistralOcrHttpTransport,
  createPopplerPdfPageRenderer,
  imageBytesMatch,
  mistralOcrLimits,
  MistralOcrResponseError,
  planOcrWindows,
  validateMistralOcrPageImageResponse,
  validateMistralOcrResponse
} from "../src/mistral-ocr.js";
import { syntheticPdf } from "./fixtures/synthetic-pdf.js";

const recorded = JSON.parse(readFileSync(new URL("./fixtures/mistral-ocr-page.json", import.meta.url), "utf8")) as unknown;
const unannotated = {
  pages: [{
    index: 1,
    markdown: "Synthetic document.",
    images: [],
    tables: [],
    hyperlinks: [],
    header: null,
    footer: null,
    dimensions: { dpi: 93, height: 1023, width: 791 },
    confidence_scores: {
      word_confidence_scores: [
        { text: "Synthetic", confidence: 0.99, start_index: 0 },
        { text: "document.", confidence: 0.99, start_index: 10 }
      ],
      average_page_confidence_score: 0.99,
      minimum_page_confidence_score: 0.99
    },
    blocks: []
  }],
  model: "mistral-ocr-2512",
  document_annotation: null,
  usage_info: { pages_processed: 1, doc_size_bytes: 110952 }
};
const region = "Mistral processes this file in the European Union under the operator's published retention schedule.";

describe("Mistral OCR contract", () => {
  it("plans 50-page windows for <=50 MB PDFs and single-page image windows for >50 MB PDFs up to 200 MiB", () => {
    expect(planOcrWindows(120)).toEqual([
      { firstPage: 0, lastPage: 49 },
      { firstPage: 50, lastPage: 99 },
      { firstPage: 100, lastPage: 119 }
    ]);
    expect(assessOcrAdmission({ byteLength: 32 * 1024 * 1024 + 1, pageCount: 600, mediaType: "application/pdf" })).toMatchObject({
      ok: true,
      transportMode: "pdf-document",
      windows: expect.any(Array)
    });
    expect(assessOcrAdmission({ byteLength: 50_000_001, pageCount: 3, mediaType: "application/pdf" })).toEqual({
      ok: true,
      mediaType: "application/pdf",
      transportMode: "pdf-page-images",
      windows: [{ firstPage: 0, lastPage: 0 }, { firstPage: 1, lastPage: 1 }, { firstPage: 2, lastPage: 2 }]
    });
    expect(assessOcrAdmission({ byteLength: mistralOcrLimits.maxFallbackPdfBytes + 1, pageCount: 1, mediaType: "application/pdf" })).toEqual({ ok: false, reason: "limit" });
    expect(assessOcrAdmission({ byteLength: 20_000_001, pageCount: 1, mediaType: "image/png" })).toEqual({ ok: false, reason: "limit" });
    expect(assessOcrAdmission({ byteLength: 20_000_000, pageCount: 1, mediaType: "image/tiff" })).toMatchObject({ ok: true, mediaType: "image/tiff", transportMode: "image" });
    expect(assessOcrAdmission({ byteLength: 100, pageCount: 1, mediaType: "image/gif" })).toEqual({ ok: false, reason: "media" });
    expect(assessOcrAdmission({ byteLength: 100, pageCount: 1_001, mediaType: "application/pdf" })).toEqual({ ok: false, reason: "limit" });
    expect(region).not.toMatch(/api[_-]?key|bearer|token|secret/i);
  });

  it("builds the documented inline request and keeps the credential out of the body", () => {
    const bytes = Buffer.from("%PDF-1.4\n%%EOF\n");
    const body = JSON.parse(buildMistralOcrRequestBody({ mediaType: "application/pdf", bytes, pages: [0, 1, 2] })) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: "mistral-ocr-2512",
      document: { type: "document_url", document_url: `data:application/pdf;base64,${bytes.toString("base64")}` },
      pages: [0, 1, 2],
      table_format: "markdown",
      include_blocks: true,
      include_image_base64: false,
      confidence_scores_granularity: "word",
      extract_header: true,
      extract_footer: true
    });
    expect(body).not.toHaveProperty("document_annotation_prompt");
    expect(body).not.toHaveProperty("bbox_annotation_format");
    const image = JSON.parse(buildMistralOcrRequestBody({ mediaType: "image/png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) })) as { model: string; document: { image_url: { url: string } } };
    expect(image.model).toBe("mistral-ocr-2512");
    expect(image.document.image_url.url).toMatch(/^data:image\/png;base64,/);
  });

  it("normalizes the recorded fixture into a concrete model, 1-based passage page, and 0-based block", () => {
    const validated = validateMistralOcrResponse(recorded, [0]);
    const artifact = composeMistralOcrArtifact({
      evidenceId: "ev_scan_001",
      extractionId: "parse_ocr_recorded",
      sourceContentHash: `sha256:${"ab".repeat(32)}`,
      kind: "pdf",
      invocationId: "parse_ocr_recorded",
      windows: [{ windowId: "win_0_0", validated }]
    });
    expect(extractionArtifactSchema.parse(artifact)).toMatchObject({
      extractor: { name: "mistral-ocr", version: "1.0.0", engine: "mistral-ocr-2505", engineVersion: "mistral-ocr-2505" },
      pageConfidence: [{ page: 1, confidence: 0.91 }],
      passages: [{ locator: { kind: "pdf", page: 1, block: 1, start: 0, end: "Detainer received.".length }, text: "Detainer received." }]
    });
    expect(artifact.ocrBlocks?.[0]).toMatchObject({
      page: 0,
      blockOrdinal: 0,
      blockType: "text",
      box: { x0: 10, y0: 20, x1: 400, y1: 80 },
      wordRange: { start: 0, end: 2 },
      wordConfidence: [0.9, 0.92],
      invocationId: "parse_ocr_recorded",
      windowId: "win_0_0"
    });
    expect(artifact.ocrBlocks?.[0]?.invocationId).not.toBe(artifact.ocrBlocks?.[0]?.windowId);
  });

  it("accepts the null document annotation returned for an unannotated request", () => {
    expect(validateMistralOcrResponse(unannotated, [1])).toMatchObject({
      model: "mistral-ocr-2512",
      pages: [{ index: 1, blocks: [{ blockType: "text", content: "Synthetic document." }] }]
    });
  });

  it("still rejects unsolicited document annotations and an alias-only model", () => {
    expect(() => validateMistralOcrResponse({ ...unannotated, document_annotation: "{}" }, [1]))
      .toThrow("Mistral OCR response failed validation (schema).");
    expect(() => validateMistralOcrResponse({ ...unannotated, model: "mistral-ocr-latest" }, [1]))
      .toThrow("Mistral OCR response failed validation (model).");
  });

  it("accepts a table, null dimensions, and a string image annotation", () => {
    const page = structuredClone(recorded) as {
      pages: Array<{
        dimensions: unknown;
        images: unknown[];
        tables?: unknown[];
      }>;
    };
    page.pages[0]!.dimensions = null;
    page.pages[0]!.images = [{ id: "img-0", image_base64: null, image_annotation: "{\"label\":\"seal\"}" }];
    page.pages[0]!.tables = [{
      id: "tbl-0",
      content: "| Housing | 5 |",
      format: "markdown",
      word_confidence_scores: [{ confidence: 0.8, start_index: 0, text: "Housing" }]
    }];
    const validated = validateMistralOcrResponse(page, [0]);
    expect(validated.pages[0]?.dimensions).toBeNull();
    const artifact = composeMistralOcrArtifact({
      evidenceId: "ev_scan_001",
      extractionId: "parse_ocr_recorded",
      sourceContentHash: `sha256:${"ab".repeat(32)}`,
      kind: "pdf",
      invocationId: "parse_ocr_recorded",
      windows: [{ windowId: "win_0_0", validated }]
    });
    expect(artifact.ocrBlocks?.[0]?.dimensions).toBeNull();
    expect(artifact.passages[0]?.text).toBe("Detainer received.");
    expect(artifact.passages[0]?.locator).toMatchObject({ kind: "pdf", page: 1 });
    const emptyDimensions = structuredClone(recorded) as { pages: Array<{ dimensions: unknown; hyperlinks?: string[] }> };
    emptyDimensions.pages[0]!.dimensions = {};
    emptyDimensions.pages[0]!.hyperlinks = ["https://example.invalid/record"];
    expect(validateMistralOcrResponse(emptyDimensions, [0]).pages[0]?.dimensions).toBeNull();
  });

  it("rejects an alias-only model, a missing page, and response image bytes", () => {
    const alias = structuredClone(recorded) as { model: string };
    alias.model = "mistral-ocr-latest";
    expect(() => validateMistralOcrResponse(alias, [0])).toThrow(MistralOcrResponseError);
    const image = structuredClone(recorded) as { pages: Array<{ images: Array<{ image_base64?: string }> }> };
    image.pages[0]!.images = [{ image_base64: "aaaa" }];
    expect(() => validateMistralOcrResponse(image, [0])).toThrow(MistralOcrResponseError);
    expect(() => validateMistralOcrResponse(recorded, [0, 1])).toThrow(MistralOcrResponseError);
  });

  it("sends no follow of a redirect and does not echo the environment credential", async () => {
    const key = "test-only-ocr-value";
    const location = "https://example.invalid/ocr-redirect-target";
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push(String(url));
      if (init?.redirect !== "error") {
        seen.push(location);
        return new Response("followed", { status: 200 });
      }
      return new Response(JSON.stringify({ leaked: key }), { status: 302, headers: { location } });
    });
    const transport = createMistralOcrHttpTransport({ MISTRAL_API_KEY: key }, fetchImpl as typeof fetch);
    await expect(transport.recognize({ mediaType: "application/pdf", bytes: Buffer.from("%PDF-1.4\n%%EOF\n"), pages: [0] })).rejects.toThrow("ocr-redirect");
    expect(seen).toEqual([mistralOcrEndpoint]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = String(fetchImpl.mock.calls[0]?.[1]?.body);
    expect(body).not.toContain(key);
    expect(body).not.toContain("Authorization");
  });

  it("rejects a 200 body whose unicode escapes decode to the API key", async () => {
    const key = "test-only-ocr-value";
    const escaped = [...key].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    const raw = `{"model":"mistral-ocr-2505","note":"${escaped}"}`;
    expect(raw).not.toContain(key);
    const fetchImpl = vi.fn(async () => new Response(raw, { status: 200, headers: { "content-type": "application/json" } }));
    const transport = createMistralOcrHttpTransport({ MISTRAL_API_KEY: key }, fetchImpl as typeof fetch);
    await expect(transport.recognize({ mediaType: "image/png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) })).rejects.toThrow("ocr-provider");
  });

  it("remaps single-page image OCR responses to their target PDF page index", () => {
    const remapped = validateMistralOcrPageImageResponse(recorded, 4);
    expect(remapped.pages).toHaveLength(1);
    expect(remapped.pages[0]?.index).toBe(4);
    expect(() => validateMistralOcrPageImageResponse(recorded, -1)).toThrow(MistralOcrResponseError);
    expect(() => validateMistralOcrPageImageResponse(recorded, mistralOcrLimits.maxPages)).toThrow(MistralOcrResponseError);
    expect(() => validateMistralOcrPageImageResponse(unannotated, 1)).toThrow(MistralOcrResponseError);
  });

  it("steps down pdftoppm DPI to stay within maxImageBytes and cleans up temporary files", async () => {
    const fakeJpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const calls: readonly string[][] = [];
    const observedTempDirs = new Set<string>();
    const observedImagePaths: string[] = [];
    const renderer = await createPopplerPdfPageRenderer(syntheticPdf(["Page one", "Page two"]), {
      maxImageBytes: 128,
      runPdftoppm: async (args) => {
        (calls as string[][]).push([...args]);
        const prefix = args.at(-1)!;
        const imagePath = `${prefix}.jpg`;
        observedTempDirs.add(dirname(prefix));
        observedImagePaths.push(imagePath);
        const dpi = Number(args[args.indexOf("-r") + 1]);
        const size = dpi >= 150 ? 256 : 64;
        const data = Buffer.alloc(size, 0x41);
        fakeJpegHeader.copy(data);
        writeFileSync(imagePath, data);
      }
    });
    try {
      const rendered = await renderer.renderPage(1);
      expect(rendered.mediaType).toBe("image/jpeg");
      expect(rendered.bytes.length).toBe(64);
      expect(imageBytesMatch("image/jpeg", rendered.bytes)).toBe(true);
      expect(calls.map((args) => args[args.indexOf("-r") + 1])).toEqual(["200", "150", "100"]);
      expect(calls[0]).toContain("-f");
      expect(calls[0]?.[calls[0].indexOf("-f") + 1]).toBe("2");
      expect(observedImagePaths.every((path) => !existsSync(path))).toBe(true);
    } finally {
      await renderer.close();
    }
    expect([...observedTempDirs].every((dir) => !existsSync(dir))).toBe(true);
  });

  it("fails closed with limit when even lowest-DPI rendered JPEG exceeds maxImageBytes", async () => {
    const fakeJpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const renderer = await createPopplerPdfPageRenderer(syntheticPdf(["Huge page"]), {
      maxImageBytes: 16,
      runPdftoppm: async (args) => {
        const prefix = args.at(-1)!;
        const data = Buffer.alloc(64, 0x42);
        fakeJpegHeader.copy(data);
        writeFileSync(`${prefix}.jpg`, data);
      }
    });
    try {
      await expect(renderer.renderPage(0)).rejects.toThrow("limit");
    } finally {
      await renderer.close();
    }
  });

  it("renders real PDF pages via system pdftoppm when poppler-utils is installed", async () => {
    let hasPdftoppm = false;
    try {
      execFileSync("pdftoppm", ["-v"], { stdio: "ignore" });
      hasPdftoppm = true;
    } catch {
      hasPdftoppm = false;
    }
    if (!hasPdftoppm) return;
    const renderer = await createPopplerPdfPageRenderer(syntheticPdf(["Page one", "Page two"]));
    try {
      const page2 = await renderer.renderPage(1);
      expect(page2.mediaType).toBe("image/jpeg");
      expect(page2.bytes.length).toBeGreaterThan(100);
      expect(page2.bytes.length).toBeLessThanOrEqual(mistralOcrLimits.maxImageBytes);
      expect(imageBytesMatch("image/jpeg", page2.bytes)).toBe(true);
    } finally {
      await renderer.close();
    }
  });
});
