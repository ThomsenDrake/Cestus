import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { createIngestionRuntime } from "../src/runtime.js";
import { extractionFailureMessages, type PdfToolRunner } from "../src/extraction.js";
import { buildIngestionProjection } from "../src/projection.js";
import { buildEvidenceWorkspaceDto } from "../src/read-api.js";
import { LocalParseService } from "../src/parser.js";
import { syntheticPdf } from "./fixtures/synthetic-pdf.js";
import { extractionArtifactSchema, mistralOcrParserIdentity } from "../../ontology/src/extraction-contracts.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { createFakeMountedWorkspace } from "./runtime-test-helpers.js";
const actor = { id: "actor_extraction_test", kind: "human" as const, label: "Extraction test" };
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { force: true, recursive: true })));
async function prepared() {
  const workspace = createFakeMountedWorkspace(); roots.push(workspace.rootDir);
  const sourceRoot = join(workspace.rootDir, "source"); mkdirSync(sourceRoot);
  writeFileSync(join(sourceRoot, "a.txt"), "A hidden phrase beyond filenames.");
  writeFileSync(join(sourceRoot, "copy.txt"), "A hidden phrase beyond filenames.");
  const runtime = createIngestionRuntime({ mountedWorkspace: workspace, actor });
  await runtime.registerSource({ sourceCollectionId: "src_test", label: "Synthetic", rootUri: `file://${sourceRoot}`, sourceRoot });
  await importVersion(runtime, "one");
  return { workspace, runtime, sourceRoot };
}
async function importVersion(runtime: ReturnType<typeof createIngestionRuntime>, version: string) {
  const command = { sourceCollectionId: "src_test", scanBatchId: `scan_${version}`, importBatchId: `imp_${version}` };
  expect(await runtime.dryRunScan({ sourceCollectionId: command.sourceCollectionId, scanBatchId: command.scanBatchId })).toMatchObject({ ok: true });
  expect(await runtime.approveRawImport({ ...command, approvedBy: actor.id })).toMatchObject({ ok: true });
  expect(await runtime.importApproved(command)).toMatchObject({ ok: true });
}
describe("queued local extraction through ingestion runtime", () => {
  it("deduplicates originals, persists extraction and review, preserves old citations after change", async () => {
    const { workspace, runtime, sourceRoot } = await prepared();
    expect(await runtime.runParseJobs({ sourceCollectionId: "src_test" })).toMatchObject({ ok: true });
    let projection = buildIngestionProjection(await workspace.ledger.readAll());
    expect(projection.evidenceById.size).toBe(1);
    expect(projection.occurrencesById.size).toBe(2);
    const oldJob = [...projection.parseJobs.values()][0]!;
    const oldBytes = await workspace.derivativeStore.get(oldJob.outputHash as `sha256:${string}`);
    const artifact = extractionArtifactSchema.parse(JSON.parse(oldBytes.toString()));
    expect(artifact.passages[0]?.text).toContain("hidden phrase");
    const reopened = createIngestionRuntime({ mountedWorkspace: workspace, actor });
    expect(await reopened.readReview({ sourceCollectionId: "src_test" })).toMatchObject({ ok: true, review: { importCompleted: true, approvedImportBatchId: "imp_one" } });
    const before = await workspace.ledger.readAll();
    await Promise.all([runtime.runParseJobs({}), reopened.runParseJobs({})]);
    expect(await workspace.ledger.readAll()).toEqual(before);
    writeFileSync(join(sourceRoot, "a.txt"), "Changed source text.");
    await importVersion(reopened, "two"); await reopened.runParseJobs({});
    projection = buildIngestionProjection(await workspace.ledger.readAll());
    expect(projection.evidenceById.size).toBe(2);
    expect(await workspace.derivativeStore.get(oldJob.outputHash as `sha256:${string}`)).toEqual(oldBytes);
  });
  it("persists mixed PDF coverage and immutable older extraction bytes across source changes", async () => {
    const { workspace, runtime, sourceRoot } = await prepared();
    writeFileSync(join(sourceRoot, "mixed.pdf"), syntheticPdf(["Original first-page phrase", "", "Original third-page phrase"]));
    await importVersion(runtime, "mixed");
    await runtime.runParseJobs({});
    const projection = buildIngestionProjection(await workspace.ledger.readAll());
    const originalJob = [...projection.parseJobs.values()].find((job) => projection.evidenceById.get(job.evidenceId)?.mediaType === "application/pdf")!;
    expect(originalJob.parseJobId).toContain("_extraction_v2_");
    expect(originalJob.parser.version).toBe("1.4.0");
    expect(originalJob).toMatchObject({ state: "succeeded", coverageStatus: "partial" });
    expect(await runtime.readReview({ sourceCollectionId: "src_test" })).toMatchObject({ ok: true, review: { parseJobs: expect.arrayContaining([expect.objectContaining({ parseJobId: originalJob.parseJobId, coverageStatus: "partial" })]) } });
    expect(await runtime.listJobs({ sourceCollectionId: "src_test" })).toMatchObject({ ok: true, jobs: expect.arrayContaining([expect.objectContaining({ jobId: originalJob.parseJobId, state: "succeeded", coverageStatus: "partial" })]) });
    expect(buildEvidenceWorkspaceDto(await workspace.ledger.readAll()).items.find(item => item.evidenceId === originalJob.evidenceId)?.parseJobs).toEqual(expect.arrayContaining([expect.objectContaining({ parseJobId: originalJob.parseJobId, coverageStatus: "partial" })]));
    const originalBytes = await workspace.derivativeStore.get(originalJob.outputHash as `sha256:${string}`);
    const original = extractionArtifactSchema.parse(JSON.parse(originalBytes.toString()));
    expect(original.pdfCoverage).toMatchObject({ status: "partial", pages: [{ page: 1, status: "text-extracted" }, { page: 2, status: "unextracted" }, { page: 3, status: "text-extracted" }] });
    expect(original.passages[1]?.locator).toMatchObject({ kind: "pdf", page: 3 });
    writeFileSync(join(sourceRoot, "mixed.pdf"), syntheticPdf(["Changed first-page phrase", { imageOnly: true }, "Changed third-page phrase"]));
    const reopened = createIngestionRuntime({ mountedWorkspace: workspace, actor });
    await importVersion(reopened, "changed_pdf");
    await reopened.runParseJobs({});
    expect(await workspace.derivativeStore.get(originalJob.outputHash as `sha256:${string}`)).toEqual(originalBytes);
    const all = buildIngestionProjection(await workspace.ledger.readAll());
    const changed = [...all.parseJobs.values()].find((job) => job.evidenceId !== originalJob.evidenceId && all.evidenceById.get(job.evidenceId)?.mediaType === "application/pdf")!;
    expect(changed.state).toBe("succeeded");
    expect(changed.outputHash).not.toBe(originalJob.outputHash);
  });
  it("requires a new import for an old queued extractor instead of misreporting the running version", async () => {
    const { workspace, runtime } = await prepared();
    const current = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()][0]!;
    const legacy = { parseJobId: current.parseJobId.replace("_extraction_v2_", "_extraction_v1_"), evidenceId: current.evidenceId, importBatchId: current.importBatchId, sourceCollectionId: current.sourceCollectionId, parser: { name: current.parser.name, version: "1.0.0" } };
    const parser = new LocalParseService({ ledger: workspace.ledger, derivativeStore: workspace.derivativeStore, actor });
    await parser.createLocalParseJob(legacy);
    await runtime.runParseJobs({});
    const old = buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.get(legacy.parseJobId)!;
    expect(old).toMatchObject({ state: "failed", retryable: false, message: expect.stringContaining("extractor version has changed") });
    expect(old.outputHash).toBeUndefined();
    expect(buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.get(current.parseJobId)?.state).toBe("succeeded");
    await importVersion(runtime, "upgraded");
    await runtime.runParseJobs({});
    const updated = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()].find((job) => job.importBatchId === "imp_upgraded")!;
    expect(updated).toMatchObject({ parser: { version: "1.4.0" }, state: "succeeded" });
  });
  it("leaves completed legacy artifacts and citation identities unchanged after upgrading extraction", async () => {
    const { workspace, runtime } = await prepared();
    const current = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()][0]!;
    const evidence = buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.get(current.evidenceId)!;
    const legacy = { parseJobId: current.parseJobId.replace("_extraction_v2_", "_extraction_v1_"), evidenceId: current.evidenceId, importBatchId: current.importBatchId, sourceCollectionId: current.sourceCollectionId, parser: { name: current.parser.name, version: "1.0.0" } };
    const parser = new LocalParseService({ ledger: workspace.ledger, derivativeStore: workspace.derivativeStore, actor });
    await parser.createLocalParseJob(legacy);
    const oldArtifact = extractionArtifactSchema.parse({ schemaVersion: "evidence-extraction.v1", evidenceId: legacy.evidenceId, extractionId: legacy.parseJobId, sourceContentHash: evidence.contentHash, extractor: legacy.parser, format: "text", text: "A hidden phrase beyond filenames.", passages: [{ locator: { kind: "text", block: 1, start: 0, end: 32 }, text: "A hidden phrase beyond filenames." }] });
    const completion = await parser.completeExtraction(legacy, oldArtifact);
    const originalBytes = await workspace.derivativeStore.get(completion.payload.outputHash as `sha256:${string}`);
    await runtime.runParseJobs({});
    expect(await workspace.derivativeStore.get(completion.payload.outputHash as `sha256:${string}`)).toEqual(originalBytes);
    const all = buildIngestionProjection(await workspace.ledger.readAll());
    expect(all.parseJobs.get(legacy.parseJobId)).toMatchObject({ state: "succeeded", parser: { version: "1.0.0" }, outputHash: completion.payload.outputHash });
    expect(all.parseJobs.get(current.parseJobId)).toMatchObject({ state: "succeeded", parser: { version: "1.4.0" } });
    expect((await workspace.ledger.readAll()).filter((event) => event.type === "ingestion.parse.completed" && event.payload.parseJobId === legacy.parseJobId)).toHaveLength(1);
  });
  it("keeps interrupted jobs failed until explicit retry, then creates exactly one result", async () => {
    const { workspace, runtime } = await prepared();
    const job = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()][0]!;
    const parser = new LocalParseService({ ledger: workspace.ledger, derivativeStore: workspace.derivativeStore, actor });
    await parser.startParseJob({ parseJobId: job.parseJobId, evidenceId: job.evidenceId, importBatchId: job.importBatchId, sourceCollectionId: job.sourceCollectionId, parser: job.parser });
    const recovered = await runtime.runParseJobs({});
    expect(recovered).toMatchObject({ ok: true, jobs: expect.arrayContaining([expect.objectContaining({ jobId: job.parseJobId, state: "failed", retryable: true, message: expect.stringContaining("interrupted") })]) });
    await runtime.runParseJobs({});
    expect((await workspace.ledger.readAll()).filter((event) => event.type === "ingestion.parse.completed")).toHaveLength(0);
    expect(await runtime.retryJob({ jobId: job.parseJobId })).toMatchObject({ ok: true, job: { state: "succeeded", retryable: false } });
    expect((await workspace.ledger.readAll()).filter((event) => event.type === "ingestion.parse.completed")).toHaveLength(1);
  });
  it("reports corrupt originals without a derivative and denies derivative-write-limited mounts", async () => {
    const { workspace, runtime } = await prepared();
    const item = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    const stored = await workspace.blobStore.put(Buffer.from("A hidden phrase beyond filenames."));
    writeFileSync(stored.path, "corruption");
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true, jobs: expect.arrayContaining([expect.objectContaining({ evidenceId: item.evidenceId, state: "failed", retryable: true, message: expect.stringContaining("content hash") })]) });
    expect((await workspace.ledger.readAll()).some((event) => event.type === "ingestion.parse.completed")).toBe(false);
    const blocked = createIngestionRuntime({ mountedWorkspace: { ...workspace, capabilities: { ...workspace.capabilities, canWriteDerivatives: false } }, actor });
    expect(await blocked.runParseJobs({})).toMatchObject({ ok: false, error: { code: "INGESTION_WORKSPACE_NOT_WRITABLE" } });
  });
  it("appends upgraded row-level extractions for legacy cell-level and octet-stream workbooks idempotently while skipping quarantined items", async () => {
    const workspace = createFakeMountedWorkspace();
    roots.push(workspace.rootDir);
    const sourceRoot = join(workspace.rootDir, "workbooks");
    mkdirSync(sourceRoot);
    const runtime = createIngestionRuntime({ mountedWorkspace: workspace, actor });
    await runtime.registerSource({ sourceCollectionId: "src_wb", label: "Workbooks", rootUri: `file://${sourceRoot}`, sourceRoot });

    const makeWorkbook = (agency: string, serial: number) => Buffer.from(zipSync({
      "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Agreements" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Agency</t></is></c><c r="B1" t="inlineStr"><is><t>Signed Date</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>${agency}</t></is></c><c r="B2"><v>${serial}</v></c></row></sheetData></worksheet>`)
    }));

    const legacyBlob = await workspace.blobStore.put(makeWorkbook("Orange County", 45721));
    const octetBlob = await workspace.blobStore.put(makeWorkbook("Osceola County", 45694));
    const quarantinedBlob = await workspace.blobStore.put(makeWorkbook("Quarantined County", 45700));
    const context = {
      actor,
      occurredAt: "2026-08-05T12:00:00.000Z",
      correlationId: "corr_reparse_test",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0" }
    };

    const seedEvidence = async (evidenceId: string, label: string, contentHash: `sha256:${string}`, mediaType: string, sizeBytes: number) => {
      await workspace.ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: `evidence_${evidenceId}`,
        context,
        payload: { evidenceId, source: { kind: "file", label }, contentHash, mediaType, sizeBytes }
      });
      await workspace.ledger.append({
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: "ingestion_source_src_wb",
        context,
        payload: {
          sourceCollectionId: "src_wb",
          importBatchId: "imp_wb",
          evidenceId,
          contentHash,
          occurrenceIds: [`occ_${evidenceId}`]
        }
      });
    };

    await seedEvidence("ev_legacy_xlsx", "legacy.xlsx", legacyBlob.contentHash, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", legacyBlob.sizeBytes);
    await seedEvidence("ev_octet_xlsx", "download_001", octetBlob.contentHash, "application/octet-stream", octetBlob.sizeBytes);
    await seedEvidence("ev_quarantined_xlsx", "restricted.xlsx", quarantinedBlob.contentHash, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", quarantinedBlob.sizeBytes);

    const parser = new LocalParseService({ ledger: workspace.ledger, derivativeStore: workspace.derivativeStore, actor });
    const legacyJob = {
      parseJobId: "parse_imp_wb_legacy_v1",
      sourceCollectionId: "src_wb",
      importBatchId: "imp_wb",
      evidenceId: "ev_legacy_xlsx",
      parser: { name: "cestus-local-extraction", version: "1.1.0" }
    };
    await parser.createLocalParseJob(legacyJob);
    const legacyArtifact = extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId: legacyJob.parseJobId,
      evidenceId: "ev_legacy_xlsx",
      sourceContentHash: legacyBlob.contentHash,
      extractor: legacyJob.parser,
      format: "xlsx",
      text: "Orange County\n\n45721",
      passages: [
        { locator: { kind: "xlsx", sheet: 1, row: 2, column: 1, valueView: "cached" }, text: "Orange County" },
        { locator: { kind: "xlsx", sheet: 1, row: 2, column: 2, valueView: "cached" }, text: "45721" }
      ]
    });
    const legacyDone = await parser.completeExtraction(legacyJob, legacyArtifact);
    const legacyBytesBefore = await workspace.derivativeStore.get(legacyDone.payload.outputHash as `sha256:${string}`);

    const failedOctetJob = {
      parseJobId: "parse_imp_wb_octet_failed",
      sourceCollectionId: "src_wb",
      importBatchId: "imp_wb",
      evidenceId: "ev_octet_xlsx",
      parser: { name: "cestus-local-extraction", version: "1.3.0" }
    };
    await parser.createLocalParseJob(failedOctetJob);
    await parser.failParseJob({ ...failedOctetJob, message: "unsupported", retryable: false });

    const governance = new GovernanceService({ ledger: workspace.ledger, actor });
    await governance.quarantineEvidence({
      evidenceId: "ev_quarantined_xlsx",
      quarantineId: "quarantine_wb_1",
      quarantinedBy: actor.id,
      reason: "Held for legal review",
      lockLevel: "all"
    });

    const first = await runtime.reparseWorkbooks({ sourceCollectionId: "src_wb" });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("Expected reparseWorkbooks to succeed");
    expect(first.upgradedEvidenceIds).toEqual(["ev_legacy_xlsx", "ev_octet_xlsx"]);
    expect(first.skippedEvidenceIds).toEqual(["ev_quarantined_xlsx"]);

    expect(await workspace.derivativeStore.get(legacyDone.payload.outputHash as `sha256:${string}`)).toEqual(legacyBytesBefore);

    const afterProjection = buildIngestionProjection(await workspace.ledger.readAll());
    const upgradedLegacyJob = [...afterProjection.parseJobs.values()].find(
      (job) => job.evidenceId === "ev_legacy_xlsx" && job.parser.version === "1.4.0"
    )!;
    const upgradedOctetJob = [...afterProjection.parseJobs.values()].find(
      (job) => job.evidenceId === "ev_octet_xlsx" && job.parser.version === "1.4.0"
    )!;
    expect(upgradedLegacyJob.state).toBe("succeeded");
    expect(upgradedOctetJob.state).toBe("succeeded");

    const upgradedLegacyArtifact = extractionArtifactSchema.parse(
      JSON.parse((await workspace.derivativeStore.get(upgradedLegacyJob.outputHash as `sha256:${string}`)).toString("utf8"))
    );
    expect(upgradedLegacyArtifact.passages).toHaveLength(1);
    expect(upgradedLegacyArtifact.passages[0]!.text).toBe("Agency: Orange County\nSigned Date: 2025-03-05");

    const upgradedOctetArtifact = extractionArtifactSchema.parse(
      JSON.parse((await workspace.derivativeStore.get(upgradedOctetJob.outputHash as `sha256:${string}`)).toString("utf8"))
    );
    expect(upgradedOctetArtifact.format).toBe("xlsx");
    expect(upgradedOctetArtifact.passages[0]!.text).toBe("Agency: Osceola County\nSigned Date: 2025-02-06");

    const second = await runtime.reparseWorkbooks({ sourceCollectionId: "src_wb" });
    expect(second).toMatchObject({
      ok: true,
      upgradedEvidenceIds: [],
      skippedEvidenceIds: ["ev_legacy_xlsx", "ev_octet_xlsx", "ev_quarantined_xlsx"],
      eventIds: []
    });

    const corruptBlob = await workspace.blobStore.put(Buffer.from("not-a-valid-xlsx-file"));
    await seedEvidence(
      "ev_a_corrupt_xlsx",
      "corrupt.xlsx",
      corruptBlob.contentHash,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      corruptBlob.sizeBytes
    );
    const third = await runtime.reparseWorkbooks({ sourceCollectionId: "src_wb" });
    expect(third.ok).toBe(true);
    if (!third.ok) throw new Error("Expected corrupt workbook reparse call to return ok");
    expect(third.upgradedEvidenceIds).toEqual([]);
    expect(third.failedEvidenceIds).toEqual(["ev_a_corrupt_xlsx"]);
    const afterCorrupt = buildIngestionProjection(await workspace.ledger.readAll());
    const failedCorruptJob = [...afterCorrupt.parseJobs.values()].find(
      (job) => job.evidenceId === "ev_a_corrupt_xlsx" && job.parser.version === "1.4.0"
    );
    expect(failedCorruptJob).toMatchObject({ state: "failed", retryable: false });

    const laterGoodBlob = await workspace.blobStore.put(makeWorkbook("Volusia County", 45740));
    await seedEvidence(
      "ev_z_later_xlsx",
      "later.xlsx",
      laterGoodBlob.contentHash,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      laterGoodBlob.sizeBytes
    );
    const fourth = await runtime.reparseWorkbooks({ sourceCollectionId: "src_wb" });
    expect(fourth.ok).toBe(true);
    if (!fourth.ok) throw new Error("Expected rerun after non-retryable failure to succeed");
    expect(fourth.upgradedEvidenceIds).toEqual(["ev_z_later_xlsx"]);
    expect(fourth.skippedEvidenceIds).toContain("ev_a_corrupt_xlsx");
  });

  it("upgrades legacy-limit-failed and older-extractor-version PDFs when includePdfs is true while preserving default workbook-only behavior and skipping current non-retryable, Mistral OCR, and quarantined/tombstoned PDFs", async () => {
    const workspace = createFakeMountedWorkspace();
    roots.push(workspace.rootDir);
    const mockPdfTools: PdfToolRunner = async (tool, args) => {
      if (tool === "pdfinfo") return { stdout: "Pages:          1\nEncrypted:      no\n", stderr: "" };
      if (tool === "pdftotext" && args[0] === "-v") return { stdout: "", stderr: "pdftotext version 24.08.0\n" };
      if (tool === "pdftotext") return { stdout: "Upgraded PDF body text.\f", stderr: "" };
      throw new Error(`Unexpected PDF tool ${tool}`);
    };
    const runtime = createIngestionRuntime({
      mountedWorkspace: workspace,
      actor,
      localExtraction: { runPdfTool: mockPdfTools }
    });
    const sourceRoot = join(workspace.rootDir, "pdf_source");
    mkdirSync(sourceRoot);
    await runtime.registerSource({
      sourceCollectionId: "src_pdfs",
      label: "PDF Upgrade Source",
      rootUri: `file://${sourceRoot}`,
      sourceRoot
    });

    const context = {
      actor,
      occurredAt: "2026-08-05T12:00:00.000Z",
      correlationId: "corr_reparse_pdfs_test",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0" }
    };
    const seedPdf = async (evidenceId: string, text: string, sizeBytesOverride?: number) => {
      const blob = await workspace.blobStore.put(syntheticPdf([text]));
      await workspace.ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: `evidence_${evidenceId}`,
        context,
        payload: {
          evidenceId,
          source: { kind: "file", label: `${evidenceId}.pdf` },
          contentHash: blob.contentHash,
          mediaType: "application/pdf",
          sizeBytes: sizeBytesOverride ?? blob.sizeBytes
        }
      });
      await workspace.ledger.append({
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: "ingestion_source_src_pdfs",
        context,
        payload: {
          sourceCollectionId: "src_pdfs",
          importBatchId: "imp_pdfs",
          evidenceId,
          contentHash: blob.contentHash,
          occurrenceIds: [`occ_${evidenceId}`]
        }
      });
      return blob;
    };

    const legacyLimitBlob = await seedPdf("ev_pdf_legacy_limit", "Legacy 32 MiB limit failure PDF", 35 * 1024 * 1024);
    await seedPdf("ev_pdf_legacy_pagelimit", "Legacy 20 MiB 501-page PDF", 20 * 1024 * 1024);
    const olderVersionBlob = await seedPdf("ev_pdf_older_version", "Older extractor version PDF");
    await seedPdf("ev_pdf_current_corrupt", "Current extractor non-retryable failure PDF");
    const currentOkBlob = await seedPdf("ev_pdf_current_ok", "Already current PDF");
    await seedPdf("ev_pdf_mistral_ocr", "Mistral OCR parsed PDF");
    await seedPdf("ev_pdf_quarantined", "Quarantined PDF");
    await seedPdf("ev_pdf_tombstoned", "Tombstoned PDF");

    const parser = new LocalParseService({ ledger: workspace.ledger, derivativeStore: workspace.derivativeStore, actor });

    const legacyLimitJob = {
      parseJobId: "parse_imp_pdfs_extraction_v2_legacy_limit",
      sourceCollectionId: "src_pdfs",
      importBatchId: "imp_pdfs",
      evidenceId: "ev_pdf_legacy_limit",
      parser: { name: "cestus-local-extraction", version: "1.4.0" }
    };
    const legacyLimitCreated = await parser.createLocalParseJob(legacyLimitJob);
    await workspace.ledger.append({
      type: "ingestion.parse.failed",
      version: 1,
      streamId: legacyLimitCreated.streamId,
      context: { ...context, causationId: legacyLimitCreated.id },
      payload: {
        parseJobId: legacyLimitJob.parseJobId,
        sourceCollectionId: legacyLimitJob.sourceCollectionId,
        importBatchId: legacyLimitJob.importBatchId,
        evidenceId: legacyLimitJob.evidenceId,
        lane: "local",
        parser: legacyLimitJob.parser,
        failedAt: "2026-08-05T12:01:00.000Z",
        message: "Document exceeds local extraction limits (32 MiB input or table passages, 8 MiB text, 500 PDF pages, 100000 passages or spreadsheet rows).",
        retryable: false
      }
    });

    const legacyPageLimitJob = {
      parseJobId: "parse_imp_pdfs_extraction_v2_legacy_pagelimit",
      sourceCollectionId: "src_pdfs",
      importBatchId: "imp_pdfs",
      evidenceId: "ev_pdf_legacy_pagelimit",
      parser: { name: "cestus-local-extraction", version: "1.4.0" }
    };
    const legacyPageLimitCreated = await parser.createLocalParseJob(legacyPageLimitJob);
    await workspace.ledger.append({
      type: "ingestion.parse.failed",
      version: 1,
      streamId: legacyPageLimitCreated.streamId,
      context: { ...context, causationId: legacyPageLimitCreated.id },
      payload: {
        parseJobId: legacyPageLimitJob.parseJobId,
        sourceCollectionId: legacyPageLimitJob.sourceCollectionId,
        importBatchId: legacyPageLimitJob.importBatchId,
        evidenceId: legacyPageLimitJob.evidenceId,
        lane: "local",
        parser: legacyPageLimitJob.parser,
        failedAt: "2026-08-05T12:01:00.000Z",
        message: "Document exceeds local extraction limits (32 MiB input or table passages, 8 MiB text, 500 PDF pages, 100000 passages or spreadsheet rows).",
        retryable: false
      }
    });

    await seedPdf("ev_pdf_current_limit", "Current 200 MiB limit failure PDF");
    const currentLimitJob = {
      parseJobId: "parse_imp_pdfs_extraction_v2_current_limit",
      sourceCollectionId: "src_pdfs",
      importBatchId: "imp_pdfs",
      evidenceId: "ev_pdf_current_limit",
      parser: { name: "cestus-local-extraction", version: "1.4.0" }
    };
    await parser.createLocalParseJob(currentLimitJob);
    await parser.failParseJob({ ...currentLimitJob, message: extractionFailureMessages.limit, retryable: false });

    const olderVersionJob = {
      parseJobId: "parse_imp_pdfs_extraction_v2_older",
      sourceCollectionId: "src_pdfs",
      importBatchId: "imp_pdfs",
      evidenceId: "ev_pdf_older_version",
      parser: { name: "cestus-local-extraction", version: "1.3.0" }
    };
    await parser.createLocalParseJob(olderVersionJob);
    await parser.failParseJob({ ...olderVersionJob, message: extractionFailureMessages.scan, retryable: false });

    const currentCorruptJob = {
      parseJobId: "parse_imp_pdfs_extraction_v2_corrupt",
      sourceCollectionId: "src_pdfs",
      importBatchId: "imp_pdfs",
      evidenceId: "ev_pdf_current_corrupt",
      parser: { name: "cestus-local-extraction", version: "1.4.0" }
    };
    await parser.createLocalParseJob(currentCorruptJob);
    await parser.failParseJob({ ...currentCorruptJob, message: extractionFailureMessages.invalidPdf, retryable: false });

    const currentOkJob = {
      parseJobId: "parse_imp_pdfs_extraction_v2_ok",
      sourceCollectionId: "src_pdfs",
      importBatchId: "imp_pdfs",
      evidenceId: "ev_pdf_current_ok",
      parser: { name: "cestus-local-extraction", version: "1.4.0" }
    };
    await parser.createLocalParseJob(currentOkJob);
    await parser.completeExtraction(
      currentOkJob,
      extractionArtifactSchema.parse({
        schemaVersion: "evidence-extraction.v1",
        extractionId: currentOkJob.parseJobId,
        evidenceId: "ev_pdf_current_ok",
        sourceContentHash: currentOkBlob.contentHash,
        extractor: { name: "cestus-local-extraction", version: "1.4.0", engine: "poppler-pdftotext", engineVersion: "24.08.0" },
        format: "pdf",
        text: "Existing current PDF text",
        passages: [{ locator: { kind: "pdf", page: 1, block: 1, start: 0, end: 25 }, text: "Existing current PDF text" }]
      })
    );

    await workspace.ledger.append({
      type: "ingestion.parse.job.created",
      version: 1,
      streamId: "ingestion_parse_mistral_ocr_1",
      context,
      payload: {
        parseJobId: "parse_imp_pdfs_mistral_ocr_1",
        sourceCollectionId: "src_pdfs",
        importBatchId: "imp_pdfs",
        evidenceId: "ev_pdf_mistral_ocr",
        lane: "provider",
        parser: { ...mistralOcrParserIdentity },
        state: "queued"
      }
    });

    const governance = new GovernanceService({ ledger: workspace.ledger, actor });
    await governance.quarantineEvidence({
      evidenceId: "ev_pdf_quarantined",
      quarantineId: "quarantine_pdf_1",
      quarantinedBy: actor.id,
      reason: "Held for legal review",
      lockLevel: "all"
    });
    await governance.tombstoneEvidence({
      evidenceId: "ev_pdf_tombstoned",
      tombstoneId: "tombstone_pdf_1",
      tombstonedBy: actor.id,
      reason: "Removed under retention policy"
    });

    const defaultRun = await runtime.reparseWorkbooks({ sourceCollectionId: "src_pdfs" });
    expect(defaultRun.ok).toBe(true);
    if (!defaultRun.ok) throw new Error("Expected default reparse to succeed");
    expect(defaultRun.upgradedEvidenceIds).toEqual([]);
    expect(defaultRun.eventIds).toEqual([]);

    const pdfRun = await runtime.reparseWorkbooks({ sourceCollectionId: "src_pdfs", includePdfs: true });
    expect(pdfRun.ok).toBe(true);
    if (!pdfRun.ok) throw new Error("Expected PDF reparse to succeed");
    expect(pdfRun.upgradedEvidenceIds).toEqual(["ev_pdf_legacy_limit", "ev_pdf_older_version"]);
    expect(pdfRun.failedEvidenceIds).toEqual([]);
    expect(pdfRun.skippedEvidenceIds).toEqual([
      "ev_pdf_current_corrupt",
      "ev_pdf_current_limit",
      "ev_pdf_current_ok",
      "ev_pdf_legacy_pagelimit",
      "ev_pdf_mistral_ocr",
      "ev_pdf_quarantined",
      "ev_pdf_tombstoned"
    ]);

    const afterFirst = buildIngestionProjection(await workspace.ledger.readAll());
    expect(
      [...afterFirst.parseJobs.values()].some(
        (job) =>
          job.evidenceId === "ev_pdf_legacy_limit" &&
          job.parseJobId.includes("_upgrade_v1_4_0_") &&
          job.state === "succeeded"
      )
    ).toBe(true);
    expect(
      [...afterFirst.parseJobs.values()].some(
        (job) =>
          job.evidenceId === "ev_pdf_older_version" &&
          job.parseJobId.includes("_upgrade_v1_4_0_") &&
          job.state === "succeeded"
      )
    ).toBe(true);
    expect(
      [...afterFirst.parseJobs.values()].filter((job) => job.evidenceId === "ev_pdf_current_corrupt")
    ).toHaveLength(1);
    expect(
      [...afterFirst.parseJobs.values()].filter((job) => job.evidenceId === "ev_pdf_mistral_ocr")
    ).toHaveLength(1);

    const legacyHashCheck = await workspace.blobStore.get(legacyLimitBlob.contentHash);
    expect(legacyHashCheck.byteLength).toBeGreaterThan(0);
    const olderHashCheck = await workspace.blobStore.get(olderVersionBlob.contentHash);
    expect(olderHashCheck.byteLength).toBeGreaterThan(0);

    const secondPdfRun = await runtime.reparseWorkbooks({ sourceCollectionId: "src_pdfs", includePdfs: true });
    expect(secondPdfRun).toMatchObject({
      ok: true,
      upgradedEvidenceIds: [],
      failedEvidenceIds: [],
      skippedEvidenceIds: [
        "ev_pdf_current_corrupt",
        "ev_pdf_current_limit",
        "ev_pdf_current_ok",
        "ev_pdf_legacy_limit",
        "ev_pdf_legacy_pagelimit",
        "ev_pdf_mistral_ocr",
        "ev_pdf_older_version",
        "ev_pdf_quarantined",
        "ev_pdf_tombstoned"
      ],
      eventIds: []
    });
  });
});
