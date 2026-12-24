import { describe, expect, it } from "vitest";
import { evidenceCandidateSchema, extractionArtifactSchema } from "../../ontology/src/extraction-contracts.js";
const hash = `sha256:${"a".repeat(64)}`;
const candidate = {
  candidateId: "candidate_one", workspaceId: "workspace_one", predicate: "paid_amount",
  value: { type: "number", value: 120, unit: "USD" },
  evidence: [{ workspaceId: "workspace_one", evidenceId: "ev_one", sourceContentHash: hash, extractionId: "parse_one", extractionContentHash: hash, locator: { kind: "csv", row: 2, column: 3 }, provenanceEventIds: ["evt_import"] }],
  provenance: { actorId: "actor_one", operation: "extract-candidate" }, reviewState: "proposed"
};
describe("bounded workspace evidence and candidate contracts", () => {
  it("requires precise locators, extraction hashes, same-workspace provenance and an explicit review event for accepted candidates", () => {
    expect(evidenceCandidateSchema.safeParse(candidate).success).toBe(true);
    expect(evidenceCandidateSchema.safeParse({ ...candidate, reviewState: "accepted" }).success).toBe(false);
    expect(evidenceCandidateSchema.safeParse({ ...candidate, workspaceId: "other_workspace" }).success).toBe(false);
    expect(evidenceCandidateSchema.safeParse({ ...candidate, evidence: [{ ...candidate.evidence[0], locator: { kind: "csv", row: 0, column: 3 } }] }).success).toBe(false);
    expect(evidenceCandidateSchema.safeParse({ ...candidate, value: { type: "number", value: Infinity } }).success).toBe(false);
  });
  it("rejects unknown extraction fields and unbounded passage coordinates", () => {
    const artifact = { schemaVersion: "evidence-extraction.v1", extractionId: "parse_one", evidenceId: "ev_one", sourceContentHash: hash, extractor: { name: "extractor", version: "1" }, format: "text", text: "test", passages: [{ locator: { kind: "text", block: 1, start: 0, end: 4 }, text: "test" }] };
    expect(extractionArtifactSchema.safeParse(artifact).success).toBe(true);
    expect(extractionArtifactSchema.safeParse({ ...artifact, passages: [{ locator: { kind: "text", block: 1, start: 4, end: 0 }, text: "test" }] }).success).toBe(false);
    expect(extractionArtifactSchema.safeParse({ ...artifact, originalPath: "/private/file" }).success).toBe(false);
    expect(extractionArtifactSchema.safeParse({ ...artifact, passages: [{ locator: { kind: "pdf", page: -1, block: 1, start: 0, end: 4 }, text: "test" }] }).success).toBe(false);
  });
  it("validates explicit PDF coverage against original page numbers and passages while accepting old artifacts", () => {
    const artifact = { schemaVersion: "evidence-extraction.v1", extractionId: "parse_pdf", evidenceId: "ev_one", sourceContentHash: hash, extractor: { name: "extractor", version: "1" }, format: "pdf", text: "test", passages: [{ locator: { kind: "pdf", page: 1, block: 1, start: 0, end: 4 }, text: "test" }] };
    const pdfCoverage = { status: "partial", pages: [{ page: 1, status: "text-extracted" }, { page: 2, status: "unextracted" }] };
    expect(extractionArtifactSchema.safeParse(artifact).success).toBe(true);
    expect(extractionArtifactSchema.safeParse({ ...artifact, pdfCoverage }).success).toBe(true);
    expect(extractionArtifactSchema.safeParse({ ...artifact, pdfCoverage: { ...pdfCoverage, status: "complete" } }).success).toBe(false);
    expect(extractionArtifactSchema.safeParse({ ...artifact, pdfCoverage: { ...pdfCoverage, pages: [{ page: 1, status: "text-extracted" }, { page: 3, status: "unextracted" }] } }).success).toBe(false);
    expect(extractionArtifactSchema.safeParse({ ...artifact, pdfCoverage, passages: [{ ...artifact.passages[0], locator: { kind: "pdf", page: 2, block: 1, start: 0, end: 4 } }] }).success).toBe(false);
    expect(extractionArtifactSchema.safeParse({ ...artifact, pdfCoverage, passages: [] }).success).toBe(false);
    expect(extractionArtifactSchema.safeParse({ ...artifact, pdfCoverage, format: "text" }).success).toBe(false);
    expect(extractionArtifactSchema.safeParse({ ...artifact, pdfCoverage: { status: "complete", pages: [{ page: 1, status: "text-extracted" }] } }).success).toBe(true);
  });

  it("validates local OCR provenance and passage source metadata on PDF artifacts only", () => {
    const pdfArtifact = {
      schemaVersion: "evidence-extraction.v1",
      extractionId: "parse_pdf_ocr",
      evidenceId: "ev_one",
      sourceContentHash: hash,
      extractor: { name: "cestus-local-extraction", version: "1.3.0", engine: "poppler-pdftotext+tesseract", engineVersion: "25.03.0+5.3.4" },
      format: "pdf",
      text: "Scanned page text",
      pdfCoverage: { status: "complete", pages: [{ page: 1, status: "text-extracted" }] },
      localOcr: {
        engine: "tesseract",
        engineVersion: "5.3.4",
        language: "eng",
        dpi: 200,
        psm: 6,
        attemptedPages: [1],
        extractedPages: [1]
      },
      warnings: ["Local OCR ran on 1 scanned page."],
      passages: [{ locator: { kind: "pdf", page: 1, block: 1, start: 0, end: 17 }, text: "Scanned page text", source: "local-ocr" }]
    };
    expect(extractionArtifactSchema.safeParse(pdfArtifact).success).toBe(true);
    expect(extractionArtifactSchema.safeParse({
      ...pdfArtifact,
      localOcr: { ...pdfArtifact.localOcr, extractedPages: [2] }
    }).success).toBe(false);
    expect(extractionArtifactSchema.safeParse({
      ...pdfArtifact,
      localOcr: { ...pdfArtifact.localOcr, attemptedPages: [1, 2] }
    }).success).toBe(false);
    expect(extractionArtifactSchema.safeParse({
      ...pdfArtifact,
      format: "text",
      pdfCoverage: undefined,
      passages: [{ locator: { kind: "text", block: 1, start: 0, end: 17 }, text: "Scanned page text", source: "local-ocr" }]
    }).success).toBe(false);
  });

});
