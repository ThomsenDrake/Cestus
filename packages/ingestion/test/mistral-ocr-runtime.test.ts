import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryHelixGraphTransport, prepareTextSpanNode } from "../../helix-contrib/src/index.js";
import { containsCredentialShapedEvidenceText } from "../../ontology/src/credential-text.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { planHelixReplayFromLedger, rebuildHelixFromLedger } from "../../ontology/src/helix-adapter.js";
import { extractionArtifactSchema, mistralOcrParserIdentity } from "../../ontology/src/extraction-contracts.js";
import { createVerifiedExtractionCache } from "../../ontology/src/verified-extraction-cache.js";
import { sha256ContentHash } from "../../helix-contrib/src/provenance.js";
import { createIngestionRuntime } from "../src/runtime.js";
import { extractionFailureMessages } from "../src/extraction.js";
import { buildIngestionProjection } from "../src/projection.js";
import { composeMistralOcrArtifact, validateMistralOcrResponse, type MistralOcrCall } from "../src/mistral-ocr.js";
import { mistralOcrRecomposeParseJobId } from "../src/mistral-ocr-job.js";
import { mistralOcrParseJobId } from "../src/ocr-approval.js";
import { LocalParseService } from "../src/parser.js";
import { syntheticPdf } from "./fixtures/synthetic-pdf.js";
import { createFakeMountedWorkspace } from "./runtime-test-helpers.js";
import { readFileSync } from "node:fs";
import { strToU8, zipSync } from "fflate";

const actor = { id: "actor_extraction_test", kind: "human" as const, label: "Extraction test" };
const recorded = JSON.parse(readFileSync(new URL("./fixtures/mistral-ocr-page.json", import.meta.url), "utf8")) as { pages: Array<{ index: number; markdown: string }> };
const disclosure = "Mistral processes this file in the European Union under the operator's published retention schedule.";
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  roots.splice(0).forEach((root) => rmSync(root, { force: true, recursive: true }));
});

function transport() {
  const calls: MistralOcrCall[] = [];
  return {
    calls,
    ready: () => true,
    recognize: vi.fn(async (call: MistralOcrCall) => {
      calls.push({ ...call, bytes: Buffer.from(call.bytes) });
      if (call.pages === undefined) return structuredClone(recorded);
      return {
        model: "mistral-ocr-2512",
        usage_info: { pages_processed: call.pages.length, doc_size_bytes: null },
        pages: call.pages.map((index) => ({
          ...structuredClone(recorded.pages[0]),
          index,
          markdown: `Page ${index} detainer`,
          blocks: [{ type: "text", content: `Page ${index} detainer`, top_left_x: 0, top_left_y: 0, bottom_right_x: 10, bottom_right_y: 10 }],
          confidence_scores: {
            average_page_confidence_score: 0.8,
            word_confidence_scores: [{ confidence: 0.8, start_index: 0, text: `Page ${index} detainer` }]
          }
        }))
      };
    })
  };
}

async function imported(name: string, bytes: Buffer) {
  vi.stubGlobal("fetch", () => { throw new Error("network"); });
  const workspace = createFakeMountedWorkspace();
  roots.push(workspace.rootDir);
  const sourceRoot = join(workspace.rootDir, "source");
  mkdirSync(sourceRoot);
  writeFileSync(join(sourceRoot, name), bytes);
  const client = transport();
  const runtime = createIngestionRuntime({
    mountedWorkspace: workspace,
    actor,
    mistralOcr: {
      transport: client,
      countPdfPages: async (content) => content.toString("latin1").match(/\/Type\s*\/Page(?!s)/g)?.length ?? 0
    }
  });
  await runtime.registerSource({ sourceCollectionId: "src_test", label: "Synthetic", rootUri: `file://${sourceRoot}`, sourceRoot });
  await runtime.dryRunScan({ sourceCollectionId: "src_test", scanBatchId: "scan_one" });
  await runtime.approveRawImport({ sourceCollectionId: "src_test", scanBatchId: "scan_one", importBatchId: "imp_one", approvedBy: actor.id });
  await runtime.importApproved({ sourceCollectionId: "src_test", scanBatchId: "scan_one", importBatchId: "imp_one" });
  return { workspace, runtime, client };
}

describe("approved Mistral OCR", () => {
  it("stores a concrete-model derivative, then reruns and rebuilds with no network call", async () => {
    const { workspace, runtime, client } = await imported("scan.pdf", syntheticPdf([{ imageOnly: true }]));
    await runtime.runParseJobs({});
    const local = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()][0]!;
    expect(local.parser).toMatchObject({ name: "cestus-local-extraction", version: "1.4.0" });
    expect(local.coverageStatus).toBe("partial");
    const evidence = buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.get(local.evidenceId)!;
    const approved = await runtime.approveMistralOcr({ evidenceId: evidence.evidenceId, contentHash: evidence.contentHash, approvedBy: actor.id, regionRetention: disclosure });
    expect(approved).toMatchObject({ ok: true, plan: { pageCount: 1, callCount: 1, repeatedTransferBytes: evidence.sizeBytes } });
    expect((await workspace.ledger.readAll()).some((event) => event.type === "ingestion.provider.approved")).toBe(false);
    if (!approved.ok) throw new Error(approved.error.message);
    const first = await runtime.runMistralOcr({ evidenceId: evidence.evidenceId, approvalEventId: approved.eventIds[0]!, acknowledgedCallCount: approved.plan.callCount });
    expect(first).toMatchObject({ ok: true, networkCalls: 1 });
    if (!first.ok) throw new Error(first.error.message);
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]?.pages).toEqual([0]);
    expect(JSON.stringify(client.calls)).not.toContain("MISTRAL_API_KEY");
    const artifact = extractionArtifactSchema.parse(JSON.parse((await workspace.derivativeStore.get(first.job.outputHash as `sha256:${string}`)).toString("utf8")));
    expect(artifact.extractor).toMatchObject({ engine: "mistral-ocr-2512", engineVersion: "mistral-ocr-2512" });
    expect(artifact.pageConfidence).toEqual([{ page: 1, confidence: 0.8 }]);
    expect(artifact.ocrBlocks?.[0]?.page).toBe(0);
    expect(artifact.passages[0]?.locator).toMatchObject({ kind: "pdf", page: 1 });
    const completed = (await workspace.ledger.readAll()).find((event) => event.type === "ingestion.parse.completed" && event.payload.parseJobId === first.job.parseJobId);
    expect(completed?.payload).toMatchObject({ parser: { name: "mistral-ocr", version: "1.1.0" }, outputHash: first.job.outputHash, coverageStatus: "complete" });

    const eventsBeforeRerun = await workspace.ledger.readAll();
    const second = await runtime.runMistralOcr({ evidenceId: evidence.evidenceId, approvalEventId: approved.eventIds[0]!, acknowledgedCallCount: 1 });
    expect(second).toMatchObject({ ok: true, networkCalls: 0, job: { parseJobId: first.job.parseJobId, outputHash: first.job.outputHash } });
    expect(client.recognize).toHaveBeenCalledTimes(1);
    expect(await workspace.ledger.readAll()).toEqual(eventsBeforeRerun);

    const events = await workspace.ledger.readAll();
    const input = { events, databaseName: "ws_ocr", blobStore: workspace.blobStore, derivativeStore: workspace.derivativeStore };
    const spans = (plan: Awaited<ReturnType<typeof planHelixReplayFromLedger>>) => plan.entries.filter((entry) => entry.kind === "text-span").map((entry) => {
      const prepared = prepareTextSpanNode(entry);
      return { stableKey: prepared.stableKey, spanHash: prepared.spanHash, locator: prepared.locator };
    });
    const firstPlan = await planHelixReplayFromLedger(input);
    const secondPlan = await planHelixReplayFromLedger(input);
    expect(spans(secondPlan)).toEqual(spans(firstPlan));
    expect(spans(firstPlan).map((span) => span.stableKey)).toEqual([`passage:${evidence.evidenceId}:${first.job.parseJobId}:0`]);
    expect(spans(firstPlan)[0]?.spanHash).toBe(sha256ContentHash(artifact.passages[0]!.text));
    const rebuilt = await rebuildHelixFromLedger({ ...input, transport: new InMemoryHelixGraphTransport() });
    expect(rebuilt.ledgerEventCount).toBe(events.length);
    expect((await workspace.ledger.readAll()).length).toBe(events.length);
    expect(client.recognize).toHaveBeenCalledTimes(1);
  });

  it("chunks a 120-page PDF into 50-page windows and does not call again on rerun", async () => {
    const { workspace, runtime, client } = await imported("large.pdf", syntheticPdf(Array.from({ length: 120 }, () => ({ imageOnly: true }))));
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    const approved = await runtime.approveMistralOcr({ evidenceId: evidence.evidenceId, contentHash: evidence.contentHash, approvedBy: actor.id, regionRetention: disclosure });
    if (!approved.ok) throw new Error(approved.error.message);
    expect(approved.plan.windows).toEqual([{ firstPage: 0, lastPage: 49 }, { firstPage: 50, lastPage: 99 }, { firstPage: 100, lastPage: 119 }]);
    expect(approved.plan.repeatedTransferBytes).toBe(evidence.sizeBytes * 3);
    const ran = await runtime.runMistralOcr({ evidenceId: evidence.evidenceId, approvalEventId: approved.eventIds[0]!, acknowledgedCallCount: 3 });
    expect(ran).toMatchObject({ ok: true, networkCalls: 3 });
    expect(client.calls.map((call) => call.pages)).toEqual([Array.from({ length: 50 }, (_, index) => index), Array.from({ length: 50 }, (_, index) => index + 50), Array.from({ length: 20 }, (_, index) => index + 100)]);
    const again = await runtime.runMistralOcr({ evidenceId: evidence.evidenceId, approvalEventId: approved.eventIds[0]!, acknowledgedCallCount: 3 });
    expect(again).toMatchObject({ ok: true, networkCalls: 0 });
    expect(client.recognize).toHaveBeenCalledTimes(3);
  });

  it("does not send bytes when the approval hash or page cap does not match", async () => {
    const { workspace, runtime, client } = await imported("scan.pdf", syntheticPdf([{ imageOnly: true }]));
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    expect(await runtime.approveMistralOcr({ evidenceId: evidence.evidenceId, contentHash: `sha256:${"cd".repeat(32)}`, approvedBy: actor.id, regionRetention: disclosure })).toMatchObject({ ok: false, error: { code: "INGESTION_OCR_SEND_BLOCKED" } });
    const runtimeOverCap = createIngestionRuntime({
      mountedWorkspace: workspace,
      actor,
      mistralOcr: { transport: client, countPdfPages: async () => 1001 }
    });
    expect(await runtimeOverCap.approveMistralOcr({ evidenceId: evidence.evidenceId, contentHash: evidence.contentHash, approvedBy: actor.id, regionRetention: disclosure })).toMatchObject({ ok: false, error: { code: "INGESTION_OCR_SEND_BLOCKED" } });
    expect(client.recognize).not.toHaveBeenCalled();
    expect((await workspace.ledger.readAll()).some((event) => event.type === "ingestion.ocr.approved" || event.type === "ingestion.provider.approved")).toBe(false);
  });

  it("keeps a legacy alias approval readable but does not let it send bytes", async () => {
    const { workspace, runtime, client } = await imported("scan.pdf", syntheticPdf([{ imageOnly: true }]));
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    const approved = await runtime.approveMistralOcr({ evidenceId: evidence.evidenceId, contentHash: evidence.contentHash, approvedBy: actor.id, regionRetention: disclosure });
    if (!approved.ok) throw new Error(approved.error.message);
    const event = (await workspace.ledger.readAll()).find((candidate) => candidate.id === approved.eventIds[0]);
    if (event?.type !== "ingestion.ocr.approved") throw new Error("Missing approval");
    expect(event.payload.modelAlias).toBe("mistral-ocr-2512");
    const legacy = await workspace.ledger.append({
      type: event.type,
      version: event.version,
      streamId: event.streamId,
      context: event.context,
      payload: { ...event.payload, modelAlias: "mistral-ocr-latest" }
    });
    const before = await workspace.ledger.readAll();
    expect(await runtime.runMistralOcr({ evidenceId: evidence.evidenceId, approvalEventId: legacy.id, acknowledgedCallCount: 1 }))
      .toMatchObject({ ok: false, error: { code: "INGESTION_OCR_SEND_BLOCKED" } });
    expect(client.recognize).not.toHaveBeenCalled();
    expect(await workspace.ledger.readAll()).toEqual(before);

    const parseJobId = mistralOcrParseJobId(evidence.evidenceId, legacy.id);
    const parser = new LocalParseService({ ledger: workspace.ledger, derivativeStore: workspace.derivativeStore, actor });
    const job = { parseJobId, sourceCollectionId: "src_test", importBatchId: "imp_one", evidenceId: evidence.evidenceId, parser: mistralOcrParserIdentity };
    await parser.createLocalParseJob(job);
    await parser.startParseJob(job);
    const completed = await parser.completeExtraction(job, composeMistralOcrArtifact({
      evidenceId: evidence.evidenceId,
      extractionId: parseJobId,
      sourceContentHash: evidence.contentHash,
      kind: "pdf",
      invocationId: parseJobId,
      windows: [{ windowId: "win_0_0", validated: validateMistralOcrResponse(recorded, [0]) }]
    }));
    const after = await workspace.ledger.readAll();
    expect(await runtime.runMistralOcr({ evidenceId: evidence.evidenceId, approvalEventId: legacy.id, acknowledgedCallCount: 1 }))
      .toMatchObject({ ok: true, networkCalls: 0, job: { parseJobId, outputHash: completed.payload.outputHash } });
    expect(client.recognize).not.toHaveBeenCalled();
    expect(await workspace.ledger.readAll()).toEqual(after);
  });

  it("resends a rejected window only after a new exact-file approval", async () => {
    const { workspace, runtime, client } = await imported("scan.pdf", syntheticPdf([{ imageOnly: true }]));
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    const approval = { evidenceId: evidence.evidenceId, contentHash: evidence.contentHash, approvedBy: actor.id, regionRetention: disclosure };
    const command = { evidenceId: evidence.evidenceId, acknowledgedCallCount: 1 };
    const first = await runtime.approveMistralOcr(approval);
    if (!first.ok) throw new Error(first.error.message);
    const earlierApproval = { ...approval, regionRetention: `${disclosure} The operator reviewed the terms twice.` };
    const earlier = await runtime.approveMistralOcr(earlierApproval);
    if (!earlier.ok) throw new Error(earlier.error.message);
    const invalid = { ...recorded, document_annotation: "unexpected" };
    client.recognize.mockResolvedValueOnce(invalid);
    const firstRun = { ...command, approvalEventId: first.eventIds[0]! };
    expect(await runtime.runMistralOcr(firstRun)).toMatchObject({ ok: false, error: { message: extractionFailureMessages.ocrInvalid } });
    expect(await runtime.runMistralOcr({ ...command, approvalEventId: earlier.eventIds[0]! }))
      .toMatchObject({ ok: false, error: { message: extractionFailureMessages.ocrUncertain } });
    expect(await runtime.runMistralOcr(firstRun)).toMatchObject({ ok: false, error: { message: extractionFailureMessages.ocrInvalid } });
    expect(client.recognize).toHaveBeenCalledTimes(1);
    expect((await workspace.ledger.readAll()).some((event) => event.type === "ingestion.ocr.window.stored")).toBe(false);

    const refreshed = await runtime.approveMistralOcr(earlierApproval);
    if (!refreshed.ok) throw new Error(refreshed.error.message);
    expect(refreshed.eventIds[0]).not.toBe(earlier.eventIds[0]);
    const recovery = await runtime.approveMistralOcr(approval);
    if (!recovery.ok) throw new Error(recovery.error.message);
    expect(recovery.eventIds[0]).not.toBe(first.eventIds[0]);
    expect(await runtime.approveMistralOcr(approval)).toMatchObject({ ok: true, eventIds: recovery.eventIds });
    expect(await runtime.runMistralOcr({ ...command, approvalEventId: recovery.eventIds[0]! })).toMatchObject({ ok: true, networkCalls: 1 });
    expect(client.recognize).toHaveBeenCalledTimes(2);
    const dispatches = (await workspace.ledger.readAll()).flatMap((event) => event.type === "ingestion.ocr.window.dispatched" ? [event.payload] : []);
    expect(dispatches.map((event) => event.windowId)).toEqual(["win_0_0", "win_0_0"]);
    expect(dispatches[0]?.parseJobId).not.toBe(dispatches[1]?.parseJobId);
  });

  it.each(["transport failure", "dispatch-only crash"])("does not resend an uncertain window after a %s", async (scenario) => {
    const { workspace, runtime, client } = await imported("scan.pdf", syntheticPdf([{ imageOnly: true }]));
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    const approval = { evidenceId: evidence.evidenceId, contentHash: evidence.contentHash, approvedBy: actor.id, regionRetention: disclosure };
    const command = { evidenceId: evidence.evidenceId, acknowledgedCallCount: 1 };
    const first = await runtime.approveMistralOcr(approval);
    if (!first.ok) throw new Error(first.error.message);
    if (scenario === "transport failure") client.recognize.mockRejectedValueOnce(new Error("interrupted"));
    else vi.spyOn(workspace.derivativeStore, "put").mockRejectedValueOnce(new Error("interrupted before storing the response"));
    expect(await runtime.runMistralOcr({ ...command, approvalEventId: first.eventIds[0]! })).toMatchObject({ ok: false });
    const events = await workspace.ledger.readAll();
    expect(events.filter((event) => event.type === "ingestion.ocr.window.dispatched")).toHaveLength(1);
    expect(events.some((event) => event.type === "ingestion.ocr.window.stored")).toBe(false);
    const failures = events.flatMap((event) => event.type === "ingestion.parse.failed" ? [event.payload.message] : []);
    expect(failures).toEqual(scenario === "transport failure" ? [extractionFailureMessages.ocrUncertain] : []);

    const recovery = await runtime.approveMistralOcr({ ...approval, regionRetention: `${disclosure} The operator rechecked the terms.` });
    if (!recovery.ok) throw new Error(recovery.error.message);
    expect(recovery.eventIds[0]).not.toBe(first.eventIds[0]);
    expect(await runtime.runMistralOcr({ ...command, approvalEventId: recovery.eventIds[0]! }))
      .toMatchObject({ ok: false, error: { message: extractionFailureMessages.ocrUncertain } });
    expect(client.recognize).toHaveBeenCalledTimes(1);
  });

  it.each(["different model", "invalid response"])("replaces a stored window with a %s after its job was rejected", async (scenario) => {
    const pdf = syntheticPdf(Array.from({ length: 51 }, () => ({ imageOnly: true })));
    const { workspace, runtime, client } = await imported("scan.pdf", pdf);
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    const approval = { evidenceId: evidence.evidenceId, contentHash: evidence.contentHash, approvedBy: actor.id, regionRetention: disclosure };
    const first = await runtime.approveMistralOcr(approval);
    if (!first.ok) throw new Error(first.error.message);
    const recognize = client.recognize.getMockImplementation()!;
    if (scenario === "different model") {
      client.recognize.mockImplementationOnce(async (call) => ({ ...await recognize(call), model: "mistral-ocr-2505" }));
    } else {
      client.recognize.mockImplementationOnce(recognize);
    }
    client.recognize.mockResolvedValueOnce({ pages: [] });
    const command = { evidenceId: evidence.evidenceId, acknowledgedCallCount: 2 };
    expect(await runtime.runMistralOcr({ ...command, approvalEventId: first.eventIds[0]! }))
      .toMatchObject({ ok: false, error: { message: extractionFailureMessages.ocrInvalid } });
    expect((await workspace.ledger.readAll()).filter((event) => event.type === "ingestion.ocr.window.stored")).toHaveLength(1);
    if (scenario === "invalid response") {
      vi.spyOn(workspace.derivativeStore, "get").mockResolvedValueOnce(Buffer.from('{"pages":[]}'));
    }

    const refreshed = await runtime.approveMistralOcr(approval);
    if (!refreshed.ok) throw new Error(refreshed.error.message);
    const result = await runtime.runMistralOcr({ ...command, approvalEventId: refreshed.eventIds[0]! });
    expect(result).toMatchObject({ ok: true, networkCalls: 2 });
    expect(client.recognize).toHaveBeenCalledTimes(4);
  });

  it("still rejects an invalid stored response without a recorded response rejection for its job", async () => {
    const { workspace, runtime, client } = await imported("scan.pdf", syntheticPdf([{ imageOnly: true }]));
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    const approval = { evidenceId: evidence.evidenceId, contentHash: evidence.contentHash, approvedBy: actor.id, regionRetention: disclosure };
    const first = await runtime.approveMistralOcr(approval);
    if (!first.ok) throw new Error(first.error.message);
    const command = { evidenceId: evidence.evidenceId, acknowledgedCallCount: 1 };
    expect(await runtime.runMistralOcr({ ...command, approvalEventId: first.eventIds[0]! })).toMatchObject({ ok: true });
    const next = await runtime.approveMistralOcr({ ...approval, regionRetention: `${disclosure} The operator rechecked the terms.` });
    if (!next.ok) throw new Error(next.error.message);
    vi.spyOn(workspace.derivativeStore, "get").mockResolvedValueOnce(Buffer.from('{"pages":[]}'));
    expect(await runtime.runMistralOcr({ ...command, approvalEventId: next.eventIds[0]! }))
      .toMatchObject({ ok: false, error: { message: extractionFailureMessages.ocrInvalid } });
    expect(client.recognize).toHaveBeenCalledTimes(1);
  });

  it("keeps a text-bearing PDF on Poppler and reads an xlsx workbook locally", async () => {
    const { workspace, runtime, client } = await imported("notes.pdf", syntheticPdf(["Visible agreement text"]));
    const sourceRoot = join(workspace.rootDir, "source");
    writeFileSync(join(sourceRoot, "rates.xlsx"), Buffer.from(zipSync({
      "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Rates" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/sharedStrings.xml": strToU8(`<?xml version="1.0"?><sst><si><t>Housing per diem</t></si></sst>`),
      "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2"><v>9</v></c><c r="B2"><f>1+1</f></c></row></sheetData></worksheet>`)
    })));
    writeFileSync(join(sourceRoot, "formulas.xlsx"), Buffer.from(zipSync({
      "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Blank" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0"?><worksheet><sheetData><c r="A1"><f>1+1</f></c></sheetData></worksheet>`)
    })));
    await runtime.dryRunScan({ sourceCollectionId: "src_test", scanBatchId: "scan_two" });
    await runtime.approveRawImport({ sourceCollectionId: "src_test", scanBatchId: "scan_two", importBatchId: "imp_two", approvedBy: actor.id });
    await runtime.importApproved({ sourceCollectionId: "src_test", scanBatchId: "scan_two", importBatchId: "imp_two" });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    const projection = buildIngestionProjection(await workspace.ledger.readAll());
    const jobs = [...projection.parseJobs.values()];
    const pdf = jobs.find((job) => projection.evidenceById.get(job.evidenceId)?.mediaType === "application/pdf")!;
    const workbooks = await Promise.all(jobs.filter((job) => projection.evidenceById.get(job.evidenceId)?.mediaType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").map(async (job) => ({
      job,
      artifact: extractionArtifactSchema.parse(JSON.parse((await workspace.derivativeStore.get(job.outputHash as `sha256:${string}`)).toString("utf8")))
    })));
    const sheetArtifact = workbooks.find((item) => item.artifact.passages.some((passage) => passage.text.includes("Housing per diem")))?.artifact;
    const formula = workbooks.find((item) => item.artifact.passages.length === 0);
    const pdfArtifact = extractionArtifactSchema.parse(JSON.parse((await workspace.derivativeStore.get(pdf.outputHash as `sha256:${string}`)).toString("utf8")));
    expect(pdfArtifact.extractor.engine).toBe("poppler-pdftotext");
    expect(sheetArtifact?.passages).toEqual([
      expect.objectContaining({ locator: expect.objectContaining({ kind: "xlsx", sheet: "Rates", row: 2, omittedColumns: [2] }), text: "Housing per diem: 9" })
    ]);
    expect(formula?.artifact.passages).toEqual([]);
    const plan = await planHelixReplayFromLedger({ events: await workspace.ledger.readAll(), databaseName: "ws_xlsx", blobStore: workspace.blobStore, derivativeStore: workspace.derivativeStore });
    expect(plan.documents.find((document) => document.evidenceId === formula?.job.evidenceId)).toMatchObject({ extractionStatus: "unextracted", passageCount: 0 });
    expect(plan.entries.some((entry) => entry.kind === "text-span" && entry.provenance.sourceId === formula?.job.evidenceId)).toBe(false);
    expect(client.recognize).not.toHaveBeenCalled();
  });

  it("recomposes legacy 1.0.0 Mistral OCR extractions from stored window blobs with zero network calls, recovers tables, runs Helix sync, and is idempotent", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("unexpected network call");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const workspace = createFakeMountedWorkspace();
    roots.push(workspace.rootDir);
    const sourceRoot = join(workspace.rootDir, "source");
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, "invoice.pdf"), syntheticPdf([{ imageOnly: true }, { imageOnly: true }]));
    const afterLedgerCommit = vi.fn(async () => ({
      ok: true,
      stale: false,
      databaseName: workspace.workspaceId,
      endpoint: "http://127.0.0.1:6969",
      ledgerEventCount: (await workspace.ledger.readAll()).length
    }));
    const client = transport();
    const runtime = createIngestionRuntime({
      mountedWorkspace: workspace,
      actor,
      afterLedgerCommit,
      mistralOcr: {
        transport: client,
        countPdfPages: async (content) => content.toString("latin1").match(/\/Type\s*\/Page(?!s)/g)?.length ?? 0
      }
    });
    await runtime.registerSource({ sourceCollectionId: "src_test", label: "Synthetic", rootUri: `file://${sourceRoot}`, sourceRoot });
    await runtime.dryRunScan({ sourceCollectionId: "src_test", scanBatchId: "scan_one" });
    await runtime.approveRawImport({ sourceCollectionId: "src_test", scanBatchId: "scan_one", importBatchId: "imp_one", approvedBy: actor.id });
    await runtime.importApproved({ sourceCollectionId: "src_test", scanBatchId: "scan_one", importBatchId: "imp_one" });

    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    const approved = await runtime.approveMistralOcr({ evidenceId: evidence.evidenceId, contentHash: evidence.contentHash, approvedBy: actor.id, regionRetention: disclosure });
    if (!approved.ok) throw new Error(approved.error.message);
    const approvalEventId = approved.eventIds[0]!;
    const legacyParseJobId = mistralOcrParseJobId(evidence.evidenceId, approvalEventId);

    const rawWindow = {
      model: "mistral-ocr-2512",
      document_annotation: null,
      usage_info: { pages_processed: 2, doc_size_bytes: evidence.sizeBytes },
      pages: [
        {
          index: 0,
          markdown: "Sheriff Billing Invoice\n\n[tbl-0.md](tbl-0.md)\n\nSubtotal confirmed.",
          dimensions: { dpi: 200, width: 1700, height: 2200 },
          images: [],
          blocks: [],
          tables: [{
            id: "tbl-0.md",
            content: "| Facility | Days | Rate | Total |\n|---|---|---|---| \n| County Jail | 30 | $85.00 | $2,550.00 |",
            format: "markdown"
          }],
          confidence_scores: { average_page_confidence_score: 0.96, word_confidence_scores: [] }
        },
        {
          index: 1,
          markdown: "Detention Roster",
          dimensions: { dpi: 200, width: 1700, height: 2200 },
          images: [],
          blocks: [],
          tables: [{
            id: "tbl-1.md",
            content: "| Detainee | Status |\n|---|---|\n| Redacted | Transferred |",
            format: "markdown"
          }],
          confidence_scores: { average_page_confidence_score: 0.94, word_confidence_scores: [] }
        }
      ]
    };
    const storedWindow = await workspace.derivativeStore.put(Buffer.from(JSON.stringify(rawWindow), "utf8"));
    const baseContext = {
      actor: { id: "actor_local_parser", kind: "system" as const, label: "Local Parser" },
      occurredAt: "2026-08-05T12:00:00.000Z",
      correlationId: `corr_${legacyParseJobId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    };
    const windowStreamId = `ingestion_ocr_window_${legacyParseJobId}_win_0_1`;
    const dispatched = await workspace.ledger.append({
      type: "ingestion.ocr.window.dispatched",
      version: 1,
      streamId: windowStreamId,
      context: baseContext,
      payload: {
        evidenceId: evidence.evidenceId,
        contentHash: evidence.contentHash,
        approvalEventId,
        parseJobId: legacyParseJobId,
        windowId: "win_0_1",
        invocationId: legacyParseJobId,
        dispatchedAt: "2026-08-05T12:00:01.000Z"
      }
    });
    await workspace.ledger.append({
      type: "ingestion.ocr.window.stored",
      version: 1,
      streamId: windowStreamId,
      context: { ...baseContext, causationId: dispatched.id },
      payload: {
        evidenceId: evidence.evidenceId,
        contentHash: evidence.contentHash,
        approvalEventId,
        parseJobId: legacyParseJobId,
        windowId: "win_0_1",
        invocationId: legacyParseJobId,
        responseHash: storedWindow.contentHash,
        concreteModel: "mistral-ocr-2512",
        pagesProcessed: 2,
        storedAt: "2026-08-05T12:00:02.000Z"
      }
    });

    const legacyJobInput = {
      parseJobId: legacyParseJobId,
      sourceCollectionId: "src_test",
      importBatchId: "imp_one",
      evidenceId: evidence.evidenceId,
      parser: { name: "mistral-ocr", version: "1.0.0" }
    };
    const parser = new LocalParseService({
      ledger: workspace.ledger,
      derivativeStore: workspace.derivativeStore,
      actor: { id: "actor_local_parser", kind: "system", label: "Local Parser" }
    });
    await parser.createLocalParseJob(legacyJobInput);
    await parser.startParseJob(legacyJobInput);
    const legacyArtifact = extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId: legacyParseJobId,
      evidenceId: evidence.evidenceId,
      sourceContentHash: evidence.contentHash,
      extractor: { name: "mistral-ocr", version: "1.0.0", engine: "mistral-ocr-2512", engineVersion: "mistral-ocr-2512" },
      format: "pdf",
      text: "Sheriff Billing Invoice\n\n[tbl-0.md](tbl-0.md)\n\nSubtotal confirmed.\n\nDetention Roster",
      pdfCoverage: {
        status: "complete",
        pages: [{ page: 1, status: "text-extracted" }, { page: 2, status: "text-extracted" }]
      },
      pageConfidence: [{ page: 1, confidence: 0.96 }, { page: 2, confidence: 0.94 }],
      passages: [
        { locator: { kind: "pdf", page: 1, block: 1, start: 0, end: 64 }, text: "Sheriff Billing Invoice\n\n[tbl-0.md](tbl-0.md)\n\nSubtotal confirmed." },
        { locator: { kind: "pdf", page: 2, block: 1, start: 0, end: 16 }, text: "Detention Roster" }
      ]
    });
    const legacyCompleted = await parser.completeExtraction(legacyJobInput, legacyArtifact);
    const legacyArtifactBytesBefore = await workspace.derivativeStore.get(legacyCompleted.payload.outputHash as `sha256:${string}`);
    afterLedgerCommit.mockClear();

    const first = await runtime.recomposeMistralOcr({ sourceCollectionId: "src_test" });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.error.message);
    expect(first.recomposedEvidenceIds).toEqual([evidence.evidenceId]);
    expect(first.skippedEvidenceIds).toEqual([]);
    expect(first.eventIds.length).toBeGreaterThan(0);
    expect(first.helixSync).toMatchObject({ ok: true, stale: false });
    expect(afterLedgerCommit).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    expect(client.recognize).toHaveBeenCalledTimes(0);

    expect(await workspace.derivativeStore.get(legacyCompleted.payload.outputHash as `sha256:${string}`)).toEqual(legacyArtifactBytesBefore);

    const afterEvents = await workspace.ledger.readAll();
    expect(afterEvents.filter((event) => event.type === "ingestion.ocr.window.dispatched")).toHaveLength(1);
    expect(afterEvents.filter((event) => event.type === "ingestion.ocr.window.stored")).toHaveLength(1);
    const recomposedJob = [...buildIngestionProjection(afterEvents).parseJobs.values()].find(
      (job) => job.evidenceId === evidence.evidenceId && job.parser.name === "mistral-ocr" && job.parser.version === "1.1.0"
    )!;
    expect(recomposedJob).toMatchObject({ state: "succeeded", coverageStatus: "complete" });
    const recomposedArtifact = extractionArtifactSchema.parse(
      JSON.parse((await workspace.derivativeStore.get(recomposedJob.outputHash as `sha256:${string}`)).toString("utf8"))
    );
    expect(recomposedArtifact.extractor).toMatchObject({ name: "mistral-ocr", version: "1.1.0", engine: "mistral-ocr-2512", engineVersion: "mistral-ocr-2512" });
    expect(recomposedArtifact.text).toContain("$2,550.00");
    expect(recomposedArtifact.text).toContain("| Detainee | Status |");
    expect(recomposedArtifact.text).not.toContain("[tbl-0.md](tbl-0.md)");
    expect(recomposedArtifact.ocrBlocks?.every((block) => block.invocationId === legacyParseJobId && block.windowId === "win_0_1")).toBe(true);

    const replayPlan = await planHelixReplayFromLedger({
      events: afterEvents,
      databaseName: workspace.workspaceId,
      blobStore: workspace.blobStore,
      derivativeStore: workspace.derivativeStore
    });
    const recomposedSpans = replayPlan.entries.filter(
      (entry) => entry.kind === "text-span" && entry.properties?.extractionId === recomposedJob.parseJobId
    );
    expect(recomposedSpans.some((entry) => entry.kind === "text-span" && entry.text.includes("$2,550.00"))).toBe(true);

    const second = await runtime.recomposeMistralOcr({ sourceCollectionId: "src_test" });
    expect(second).toMatchObject({
      ok: true,
      recomposedEvidenceIds: [],
      skippedEvidenceIds: [evidence.evidenceId],
      eventIds: []
    });
    expect(afterLedgerCommit).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    expect(client.recognize).toHaveBeenCalledTimes(0);
  });

  it("fails closed on stored window blob hash mismatch and skips tombstoned, quarantined, or revoked docs during recomposeMistralOcr", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("unexpected network call");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const workspace = createFakeMountedWorkspace();
    roots.push(workspace.rootDir);
    const sourceRoot = join(workspace.rootDir, "source");
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, "tampered.pdf"), syntheticPdf(["Tampered marker"]));
    writeFileSync(join(sourceRoot, "quarantined.pdf"), syntheticPdf(["Quarantined marker"]));
    writeFileSync(join(sourceRoot, "tombstoned.pdf"), syntheticPdf(["Tombstoned marker"]));
    writeFileSync(join(sourceRoot, "credential-table.pdf"), syntheticPdf(["Credential table marker"]));

    const runtime = createIngestionRuntime({
      mountedWorkspace: workspace,
      actor,
      mistralOcr: {
        transport: transport(),
        countPdfPages: async (content) => content.toString("latin1").match(/\/Type\s*\/Page(?!s)/g)?.length ?? 0
      }
    });
    await runtime.registerSource({ sourceCollectionId: "src_sec", label: "Security", rootUri: `file://${sourceRoot}`, sourceRoot });
    await runtime.dryRunScan({ sourceCollectionId: "src_sec", scanBatchId: "scan_sec" });
    await runtime.approveRawImport({ sourceCollectionId: "src_sec", scanBatchId: "scan_sec", importBatchId: "imp_sec", approvedBy: actor.id });
    await runtime.importApproved({ sourceCollectionId: "src_sec", scanBatchId: "scan_sec", importBatchId: "imp_sec" });

    const projection = buildIngestionProjection(await workspace.ledger.readAll());
    const byLabel = new Map<string, { evidenceId: string; contentHash: string; sizeBytes: number }>();
    for (const link of projection.evidenceLinks.values()) {
      const ev = projection.evidenceById.get(link.evidenceId);
      const occ = link.occurrenceIds.map((id) => projection.occurrencesById.get(id)).find((item) => item !== undefined);
      if (ev !== undefined && occ !== undefined) {
        const base = occ.sourcePath.split(/[\\/]/).at(-1)!;
        byLabel.set(base, { evidenceId: ev.evidenceId, contentHash: ev.contentHash, sizeBytes: ev.sizeBytes });
      }
    }
    const tamperedEv = byLabel.get("tampered.pdf")!;
    const quarantinedEv = byLabel.get("quarantined.pdf")!;
    const tombstonedEv = byLabel.get("tombstoned.pdf")!;
    const credEv = byLabel.get("credential-table.pdf")!;

    const seedLegacyOcr = async (
      ev: { evidenceId: string; contentHash: string; sizeBytes: number },
      tableContent: string
    ) => {
      const approved = await runtime.approveMistralOcr({
        evidenceId: ev.evidenceId,
        contentHash: ev.contentHash,
        approvedBy: actor.id,
        regionRetention: disclosure
      });
      if (!approved.ok) throw new Error(approved.error.message);
      const approvalEventId = approved.eventIds[0]!;
      const parseJobId = mistralOcrParseJobId(ev.evidenceId, approvalEventId);
      const rawWindow = {
        model: "mistral-ocr-2512",
        document_annotation: null,
        usage_info: { pages_processed: 1, doc_size_bytes: ev.sizeBytes },
        pages: [{
          index: 0,
          markdown: "Header\n\n[tbl-0.md](tbl-0.md)",
          dimensions: null,
          images: [],
          blocks: [],
          tables: [{ id: "tbl-0.md", content: tableContent, format: "markdown" }],
          confidence_scores: { average_page_confidence_score: 0.9, word_confidence_scores: [] }
        }]
      };
      const stored = await workspace.derivativeStore.put(Buffer.from(JSON.stringify(rawWindow), "utf8"));
      const ctx = {
        actor: { id: "actor_local_parser", kind: "system" as const, label: "Local Parser" },
        occurredAt: "2026-08-05T12:00:00.000Z",
        correlationId: `corr_${parseJobId}`,
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", ingestion: "0.1.0" }
      };
      const streamId = `ingestion_ocr_window_${parseJobId}_win_0_0`;
      const dispatched = await workspace.ledger.append({
        type: "ingestion.ocr.window.dispatched",
        version: 1,
        streamId,
        context: ctx,
        payload: {
          evidenceId: ev.evidenceId,
          contentHash: ev.contentHash,
          approvalEventId,
          parseJobId,
          windowId: "win_0_0",
          invocationId: parseJobId,
          dispatchedAt: "2026-08-05T12:00:01.000Z"
        }
      });
      await workspace.ledger.append({
        type: "ingestion.ocr.window.stored",
        version: 1,
        streamId,
        context: { ...ctx, causationId: dispatched.id },
        payload: {
          evidenceId: ev.evidenceId,
          contentHash: ev.contentHash,
          approvalEventId,
          parseJobId,
          windowId: "win_0_0",
          invocationId: parseJobId,
          responseHash: stored.contentHash,
          concreteModel: "mistral-ocr-2512",
          pagesProcessed: 1,
          storedAt: "2026-08-05T12:00:02.000Z"
        }
      });
      const parser = new LocalParseService({
        ledger: workspace.ledger,
        derivativeStore: workspace.derivativeStore,
        actor: { id: "actor_local_parser", kind: "system", label: "Local Parser" }
      });
      const jobInput = {
        parseJobId,
        sourceCollectionId: "src_sec",
        importBatchId: "imp_sec",
        evidenceId: ev.evidenceId,
        parser: { name: "mistral-ocr", version: "1.0.0" }
      };
      await parser.createLocalParseJob(jobInput);
      await parser.startParseJob(jobInput);
      await parser.completeExtraction(jobInput, extractionArtifactSchema.parse({
        schemaVersion: "evidence-extraction.v1",
        extractionId: parseJobId,
        evidenceId: ev.evidenceId,
        sourceContentHash: ev.contentHash,
        extractor: { name: "mistral-ocr", version: "1.0.0", engine: "mistral-ocr-2512", engineVersion: "mistral-ocr-2512" },
        format: "pdf",
        text: "Header\n\n[tbl-0.md](tbl-0.md)",
        pdfCoverage: { status: "complete", pages: [{ page: 1, status: "text-extracted" }] },
        pageConfidence: [{ page: 1, confidence: 0.9 }],
        passages: [{ locator: { kind: "pdf", page: 1, block: 1, start: 0, end: 28 }, text: "Header\n\n[tbl-0.md](tbl-0.md)" }]
      }));
      return { responseHash: stored.contentHash };
    };

    const tamperedWindow = await seedLegacyOcr(tamperedEv, "| Key | Value |\n|---|---|\n| Row | 1 |");
    await seedLegacyOcr(quarantinedEv, "| Restricted | 1 |");
    await seedLegacyOcr(tombstonedEv, "| Deleted | 1 |");
    await seedLegacyOcr(credEv, "| Header | Value |\n|---|---|\n| Authorization | Bearer fixture-authorization-value |");

    const governance = new GovernanceService({ ledger: workspace.ledger, actor });
    await governance.quarantineEvidence({
      evidenceId: quarantinedEv.evidenceId,
      quarantineId: "quarantine_ocr_1",
      quarantinedBy: actor.id,
      reason: "Held for legal review",
      lockLevel: "all"
    });
    await governance.tombstoneEvidence({
      evidenceId: tombstonedEv.evidenceId,
      tombstoneId: "tombstone_ocr_1",
      tombstonedBy: actor.id,
      reason: "Withdrawn production"
    });

    const originalGet = workspace.derivativeStore.get.bind(workspace.derivativeStore);
    const getSpy = vi.spyOn(workspace.derivativeStore, "get").mockImplementation(async (hash) => {
      if (hash === tamperedWindow.responseHash) {
        return Buffer.from(JSON.stringify({ tampered: "secret-should-not-leak" }), "utf8");
      }
      return originalGet(hash);
    });

    const beforeTampered = await workspace.ledger.readAll();
    const tamperedResult = await runtime.recomposeMistralOcr({ evidenceId: tamperedEv.evidenceId });
    expect(tamperedResult.ok).toBe(false);
    if (tamperedResult.ok) throw new Error("Expected hash mismatch to fail closed");
    expect(tamperedResult.error.code).toBe("INGESTION_OCR_SEND_BLOCKED");
    expect(tamperedResult.error.diagnostics[0]?.message).toContain("SHA-256");
    expect(JSON.stringify(tamperedResult)).not.toContain("secret-should-not-leak");
    expect(await workspace.ledger.readAll()).toEqual(beforeTampered);
    getSpy.mockRestore();

    const qResult = await runtime.recomposeMistralOcr({ evidenceId: quarantinedEv.evidenceId });
    expect(qResult).toMatchObject({ ok: true, recomposedEvidenceIds: [], skippedEvidenceIds: [quarantinedEv.evidenceId], eventIds: [] });

    const tResult = await runtime.recomposeMistralOcr({ evidenceId: tombstonedEv.evidenceId });
    expect(tResult).toMatchObject({ ok: true, recomposedEvidenceIds: [], skippedEvidenceIds: [tombstonedEv.evidenceId], eventIds: [] });

    const credResult = await runtime.recomposeMistralOcr({ evidenceId: credEv.evidenceId });
    expect(credResult).toMatchObject({ ok: true, recomposedEvidenceIds: [credEv.evidenceId], skippedEvidenceIds: [] });
    const credJob = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()].find(
      (job) => job.evidenceId === credEv.evidenceId && job.parser.version === "1.1.0"
    )!;
    const cache = createVerifiedExtractionCache();
    const cached = await cache.getExtraction(credJob.outputHash as `sha256:${string}`, (hash) => workspace.derivativeStore.get(hash));
    expect(cached.textHasCredential).toBe(true);
    expect(containsCredentialShapedEvidenceText(cached.artifact.text)).toBe(true);
    const credPlan = await planHelixReplayFromLedger({
      events: await workspace.ledger.readAll(),
      databaseName: workspace.workspaceId,
      blobStore: workspace.blobStore,
      derivativeStore: workspace.derivativeStore
    });
    expect(credPlan.entries.some((entry) => entry.kind === "edge" && entry.edgeLabel === "MENTIONS_IDENTIFIER" && entry.provenance.sourceId === credEv.evidenceId)).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it("recomposes workspace-approved multi-window Mistral OCR PDFs from stored derivatives with zero network calls", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("unexpected network call");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const workspace = createFakeMountedWorkspace();
    roots.push(workspace.rootDir);
    const sourceRoot = join(workspace.rootDir, "source");
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, "multi.pdf"), syntheticPdf(Array.from({ length: 51 }, () => ({ imageOnly: true }))));
    const runtime = createIngestionRuntime({
      mountedWorkspace: workspace,
      actor,
      mistralOcr: {
        transport: transport(),
        countPdfPages: async (content) => content.toString("latin1").match(/\/Type\s*\/Page(?!s)/g)?.length ?? 0
      }
    });
    await runtime.registerSource({ sourceCollectionId: "src_multi", label: "Multi", rootUri: `file://${sourceRoot}`, sourceRoot });
    await runtime.dryRunScan({ sourceCollectionId: "src_multi", scanBatchId: "scan_multi" });
    await runtime.approveRawImport({ sourceCollectionId: "src_multi", scanBatchId: "scan_multi", importBatchId: "imp_multi", approvedBy: actor.id });
    await runtime.importApproved({ sourceCollectionId: "src_multi", scanBatchId: "scan_multi", importBatchId: "imp_multi" });
    const configured = await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure });
    if (!configured.ok) throw new Error(configured.error.message);
    const approvalEventId = configured.eventIds[0]!;
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    const legacyParseJobId = mistralOcrParseJobId(evidence.evidenceId, approvalEventId);

    const storeWindow = async (windowId: string, pageIndexes: number[]) => {
      const rawWindow = {
        model: "mistral-ocr-2512",
        document_annotation: null,
        usage_info: { pages_processed: pageIndexes.length, doc_size_bytes: evidence.sizeBytes },
        pages: pageIndexes.map((index) => ({
          index,
          markdown: index === 50 ? "Grand Total\n\n[tbl-50.md](tbl-50.md)" : `Page ${index} summary`,
          dimensions: null,
          images: [],
          blocks: [],
          tables: index === 50 ? [{ id: "tbl-50.md", content: "| Grand Total | $99,450.00 |", format: "markdown" }] : [],
          confidence_scores: { average_page_confidence_score: 0.91, word_confidence_scores: [] }
        }))
      };
      const stored = await workspace.derivativeStore.put(Buffer.from(JSON.stringify(rawWindow), "utf8"));
      const ctx = {
        actor: { id: "actor_local_parser", kind: "system" as const, label: "Local Parser" },
        occurredAt: "2026-08-05T12:00:00.000Z",
        correlationId: `corr_${legacyParseJobId}`,
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", ingestion: "0.1.0" }
      };
      const streamId = `ingestion_ocr_window_${legacyParseJobId}_${windowId}`;
      const dispatched = await workspace.ledger.append({
        type: "ingestion.ocr.window.dispatched",
        version: 1,
        streamId,
        context: ctx,
        payload: {
          evidenceId: evidence.evidenceId,
          contentHash: evidence.contentHash,
          approvalEventId,
          parseJobId: legacyParseJobId,
          windowId,
          invocationId: legacyParseJobId,
          dispatchedAt: "2026-08-05T12:00:01.000Z"
        }
      });
      await workspace.ledger.append({
        type: "ingestion.ocr.window.stored",
        version: 1,
        streamId,
        context: { ...ctx, causationId: dispatched.id },
        payload: {
          evidenceId: evidence.evidenceId,
          contentHash: evidence.contentHash,
          approvalEventId,
          parseJobId: legacyParseJobId,
          windowId,
          invocationId: legacyParseJobId,
          responseHash: stored.contentHash,
          concreteModel: "mistral-ocr-2512",
          pagesProcessed: pageIndexes.length,
          storedAt: "2026-08-05T12:00:02.000Z"
        }
      });
    };

    await storeWindow("win_0_49", Array.from({ length: 50 }, (_, index) => index));
    await storeWindow("win_50_50", [50]);

    const parser = new LocalParseService({
      ledger: workspace.ledger,
      derivativeStore: workspace.derivativeStore,
      actor: { id: "actor_local_parser", kind: "system", label: "Local Parser" }
    });
    const jobInput = {
      parseJobId: legacyParseJobId,
      sourceCollectionId: "src_multi",
      importBatchId: "imp_multi",
      evidenceId: evidence.evidenceId,
      parser: { name: "mistral-ocr", version: "1.0.0" }
    };
    await parser.createLocalParseJob(jobInput);
    await parser.startParseJob(jobInput);
    await parser.completeExtraction(jobInput, extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId: legacyParseJobId,
      evidenceId: evidence.evidenceId,
      sourceContentHash: evidence.contentHash,
      extractor: { name: "mistral-ocr", version: "1.0.0", engine: "mistral-ocr-2512", engineVersion: "mistral-ocr-2512" },
      format: "pdf",
      text: "Grand Total\n\n[tbl-50.md](tbl-50.md)",
      pdfCoverage: {
        status: "complete",
        pages: Array.from({ length: 51 }, (_, index) => ({ page: index + 1, status: "text-extracted" as const }))
      },
      pageConfidence: Array.from({ length: 51 }, (_, index) => ({ page: index + 1, confidence: 0.91 })),
      passages: Array.from({ length: 51 }, (_, index) => ({
        locator: { kind: "pdf" as const, page: index + 1, block: 1, start: 0, end: 10 },
        text: index === 50 ? "Grand Total\n\n[tbl-50.md](tbl-50.md)" : `Page ${index} summary`
      }))
    }));

    const recomposed = await runtime.recomposeMistralOcr({ sourceCollectionId: "src_multi" });
    expect(recomposed).toMatchObject({ ok: true, recomposedEvidenceIds: [evidence.evidenceId], skippedEvidenceIds: [] });
    const latestJob = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()].find(
      (job) => job.evidenceId === evidence.evidenceId && job.parser.version === "1.1.0"
    )!;
    const artifact = extractionArtifactSchema.parse(
      JSON.parse((await workspace.derivativeStore.get(latestJob.outputHash as `sha256:${string}`)).toString("utf8"))
    );
    expect(artifact.pageConfidence).toHaveLength(51);
    expect(artifact.text).toContain("$99,450.00");
    expect(artifact.text).not.toContain("[tbl-50.md](tbl-50.md)");
    expect(artifact.ocrBlocks?.some((block) => block.windowId === "win_50_50" && block.invocationId === legacyParseJobId)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it("recomposes a completed job that reused a valid window from a prior failed job, and resumes interrupted recompositions", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("unexpected network call");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const workspace = createFakeMountedWorkspace();
    roots.push(workspace.rootDir);
    const sourceRoot = join(workspace.rootDir, "source");
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, "reused.pdf"), syntheticPdf(Array.from({ length: 51 }, () => ({ imageOnly: true }))));
    const runtime = createIngestionRuntime({
      mountedWorkspace: workspace,
      actor,
      mistralOcr: {
        transport: transport(),
        countPdfPages: async (content) => content.toString("latin1").match(/\/Type\s*\/Page(?!s)/g)?.length ?? 0
      }
    });
    await runtime.registerSource({ sourceCollectionId: "src_reused", label: "Reused", rootUri: `file://${sourceRoot}`, sourceRoot });
    await runtime.dryRunScan({ sourceCollectionId: "src_reused", scanBatchId: "scan_reused" });
    await runtime.approveRawImport({ sourceCollectionId: "src_reused", scanBatchId: "scan_reused", importBatchId: "imp_reused", approvedBy: actor.id });
    await runtime.importApproved({ sourceCollectionId: "src_reused", scanBatchId: "scan_reused", importBatchId: "imp_reused" });
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;

    const firstApproval = await runtime.approveMistralOcr({
      evidenceId: evidence.evidenceId,
      contentHash: evidence.contentHash,
      approvedBy: actor.id,
      regionRetention: disclosure
    });
    if (!firstApproval.ok) throw new Error(firstApproval.error.message);
    const firstApprovalId = firstApproval.eventIds[0]!;
    const failedJobId = mistralOcrParseJobId(evidence.evidenceId, firstApprovalId);
    const parser = new LocalParseService({
      ledger: workspace.ledger,
      derivativeStore: workspace.derivativeStore,
      actor: { id: "actor_local_parser", kind: "system", label: "Local Parser" }
    });
    const failedJobInput = {
      parseJobId: failedJobId,
      sourceCollectionId: "src_reused",
      importBatchId: "imp_reused",
      evidenceId: evidence.evidenceId,
      parser: { name: "mistral-ocr", version: "1.0.0" }
    };
    await parser.createLocalParseJob(failedJobInput);
    await parser.startParseJob(failedJobInput);
    const win0Raw = {
      model: "mistral-ocr-2512",
      document_annotation: null,
      usage_info: { pages_processed: 50, doc_size_bytes: evidence.sizeBytes },
      pages: Array.from({ length: 50 }, (_, index) => ({
        index,
        markdown: index === 0 ? "Window 1\n\n[tbl-0.md](tbl-0.md)" : `Page ${index}`,
        dimensions: null,
        images: [],
        blocks: [],
        tables: index === 0 ? [{ id: "tbl-0.md", content: "| Reused Window | $1,111.00 |", format: "markdown" }] : [],
        confidence_scores: { average_page_confidence_score: 0.92, word_confidence_scores: [] }
      }))
    };
    const storedWin0 = await workspace.derivativeStore.put(Buffer.from(JSON.stringify(win0Raw), "utf8"));
    const ctx = {
      actor: { id: "actor_local_parser", kind: "system" as const, label: "Local Parser" },
      occurredAt: "2026-08-05T12:00:00.000Z",
      correlationId: `corr_${failedJobId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    };
    const win0Dispatched = await workspace.ledger.append({
      type: "ingestion.ocr.window.dispatched",
      version: 1,
      streamId: `ingestion_ocr_window_${failedJobId}_win_0_49`,
      context: ctx,
      payload: {
        evidenceId: evidence.evidenceId,
        contentHash: evidence.contentHash,
        approvalEventId: firstApprovalId,
        parseJobId: failedJobId,
        windowId: "win_0_49",
        invocationId: failedJobId,
        dispatchedAt: "2026-08-05T12:00:01.000Z"
      }
    });
    await workspace.ledger.append({
      type: "ingestion.ocr.window.stored",
      version: 1,
      streamId: `ingestion_ocr_window_${failedJobId}_win_0_49`,
      context: { ...ctx, causationId: win0Dispatched.id },
      payload: {
        evidenceId: evidence.evidenceId,
        contentHash: evidence.contentHash,
        approvalEventId: firstApprovalId,
        parseJobId: failedJobId,
        windowId: "win_0_49",
        invocationId: failedJobId,
        responseHash: storedWin0.contentHash,
        concreteModel: "mistral-ocr-2512",
        pagesProcessed: 50,
        storedAt: "2026-08-05T12:00:02.000Z"
      }
    });
    await parser.failParseJob({ ...failedJobInput, message: extractionFailureMessages.ocrInvalid, retryable: false });

    const secondApproval = await runtime.approveMistralOcr({
      evidenceId: evidence.evidenceId,
      contentHash: evidence.contentHash,
      approvedBy: actor.id,
      regionRetention: disclosure
    });
    if (!secondApproval.ok) throw new Error(secondApproval.error.message);
    const secondApprovalId = secondApproval.eventIds[0]!;
    const completedJobId = mistralOcrParseJobId(evidence.evidenceId, secondApprovalId);
    const completedJobInput = {
      parseJobId: completedJobId,
      sourceCollectionId: "src_reused",
      importBatchId: "imp_reused",
      evidenceId: evidence.evidenceId,
      parser: { name: "mistral-ocr", version: "1.0.0" }
    };
    await parser.createLocalParseJob(completedJobInput);
    await parser.startParseJob(completedJobInput);
    const win1Raw = {
      model: "mistral-ocr-2512",
      document_annotation: null,
      usage_info: { pages_processed: 1, doc_size_bytes: evidence.sizeBytes },
      pages: [{
        index: 50,
        markdown: "Window 2\n\n[tbl-50.md](tbl-50.md)",
        dimensions: null,
        images: [],
        blocks: [],
        tables: [{ id: "tbl-50.md", content: "| Second Window | $2,222.00 |", format: "markdown" }],
        confidence_scores: { average_page_confidence_score: 0.93, word_confidence_scores: [] }
      }]
    };
    const storedWin1 = await workspace.derivativeStore.put(Buffer.from(JSON.stringify(win1Raw), "utf8"));
    const win1Dispatched = await workspace.ledger.append({
      type: "ingestion.ocr.window.dispatched",
      version: 1,
      streamId: `ingestion_ocr_window_${completedJobId}_win_50_50`,
      context: { ...ctx, correlationId: `corr_${completedJobId}` },
      payload: {
        evidenceId: evidence.evidenceId,
        contentHash: evidence.contentHash,
        approvalEventId: secondApprovalId,
        parseJobId: completedJobId,
        windowId: "win_50_50",
        invocationId: completedJobId,
        dispatchedAt: "2026-08-05T12:01:01.000Z"
      }
    });
    await workspace.ledger.append({
      type: "ingestion.ocr.window.stored",
      version: 1,
      streamId: `ingestion_ocr_window_${completedJobId}_win_50_50`,
      context: { ...ctx, correlationId: `corr_${completedJobId}`, causationId: win1Dispatched.id },
      payload: {
        evidenceId: evidence.evidenceId,
        contentHash: evidence.contentHash,
        approvalEventId: secondApprovalId,
        parseJobId: completedJobId,
        windowId: "win_50_50",
        invocationId: completedJobId,
        responseHash: storedWin1.contentHash,
        concreteModel: "mistral-ocr-2512",
        pagesProcessed: 1,
        storedAt: "2026-08-05T12:01:02.000Z"
      }
    });
    await parser.completeExtraction(completedJobInput, extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId: completedJobId,
      evidenceId: evidence.evidenceId,
      sourceContentHash: evidence.contentHash,
      extractor: { name: "mistral-ocr", version: "1.0.0", engine: "mistral-ocr-2512", engineVersion: "mistral-ocr-2512" },
      format: "pdf",
      text: "Window 1\n\n[tbl-0.md](tbl-0.md)",
      pdfCoverage: {
        status: "complete",
        pages: Array.from({ length: 51 }, (_, index) => ({ page: index + 1, status: "text-extracted" as const }))
      },
      pageConfidence: Array.from({ length: 51 }, (_, index) => ({ page: index + 1, confidence: 0.92 })),
      passages: Array.from({ length: 51 }, (_, index) => ({
        locator: { kind: "pdf" as const, page: index + 1, block: 1, start: 0, end: 10 },
        text: index === 0 ? "Window 1\n\n[tbl-0.md](tbl-0.md)" : index === 50 ? "Window 2\n\n[tbl-50.md](tbl-50.md)" : `Page ${index}`
      }))
    }));

    const interruptedJobId = mistralOcrRecomposeParseJobId(completedJobId, mistralOcrParserIdentity.version);
    const interruptedJobInput = {
      parseJobId: interruptedJobId,
      sourceCollectionId: "src_reused",
      importBatchId: "imp_reused",
      evidenceId: evidence.evidenceId,
      parser: { ...mistralOcrParserIdentity }
    };
    await parser.createLocalParseJob(interruptedJobInput);
    await parser.startParseJob(interruptedJobInput);

    const resumed = await runtime.recomposeMistralOcr({ sourceCollectionId: "src_reused" });
    expect(resumed).toMatchObject({ ok: true, recomposedEvidenceIds: [evidence.evidenceId], skippedEvidenceIds: [] });
    const latestJob = buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.get(interruptedJobId)!;
    expect(latestJob.state).toBe("succeeded");
    const artifact = extractionArtifactSchema.parse(
      JSON.parse((await workspace.derivativeStore.get(latestJob.outputHash as `sha256:${string}`)).toString("utf8"))
    );
    expect(artifact.text).toContain("$1,111.00");
    expect(artifact.text).toContain("$2,222.00");
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it("resumes an unfinished 1.0.0 Mistral OCR job under the same approval without resending stored windows", async () => {
    const { workspace, runtime, client } = await imported("resume-v1.pdf", syntheticPdf([{ imageOnly: true }]));
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    const approved = await runtime.approveMistralOcr({
      evidenceId: evidence.evidenceId,
      contentHash: evidence.contentHash,
      approvedBy: actor.id,
      regionRetention: disclosure
    });
    if (!approved.ok) throw new Error(approved.error.message);
    const approvalEventId = approved.eventIds[0]!;
    const baseJobId = mistralOcrParseJobId(evidence.evidenceId, approvalEventId);

    const parser = new LocalParseService({
      ledger: workspace.ledger,
      derivativeStore: workspace.derivativeStore,
      actor: { id: "actor_local_parser", kind: "system", label: "Local Parser" }
    });
    const unfinishedV1 = {
      parseJobId: baseJobId,
      sourceCollectionId: "src_test",
      importBatchId: "imp_one",
      evidenceId: evidence.evidenceId,
      parser: { name: "mistral-ocr", version: "1.0.0" }
    };
    await parser.createLocalParseJob(unfinishedV1);
    await parser.startParseJob(unfinishedV1);

    const rawWindow = {
      model: "mistral-ocr-2512",
      document_annotation: null,
      usage_info: { pages_processed: 1, doc_size_bytes: evidence.sizeBytes },
      pages: [{
        index: 0,
        markdown: "Resumed\n\n[tbl-0.md](tbl-0.md)",
        dimensions: null,
        images: [],
        blocks: [],
        tables: [{ id: "tbl-0.md", content: "| Resumed | $3,333.00 |", format: "markdown" }],
        confidence_scores: { average_page_confidence_score: 0.95, word_confidence_scores: [] }
      }]
    };
    const storedWindow = await workspace.derivativeStore.put(Buffer.from(JSON.stringify(rawWindow), "utf8"));
    const ctx = {
      actor: { id: "actor_local_parser", kind: "system" as const, label: "Local Parser" },
      occurredAt: "2026-08-05T12:00:00.000Z",
      correlationId: `corr_${baseJobId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    };
    const dispatched = await workspace.ledger.append({
      type: "ingestion.ocr.window.dispatched",
      version: 1,
      streamId: `ingestion_ocr_window_${baseJobId}_win_0_0`,
      context: ctx,
      payload: {
        evidenceId: evidence.evidenceId,
        contentHash: evidence.contentHash,
        approvalEventId,
        parseJobId: baseJobId,
        windowId: "win_0_0",
        invocationId: baseJobId,
        dispatchedAt: "2026-08-05T12:00:01.000Z"
      }
    });
    await workspace.ledger.append({
      type: "ingestion.ocr.window.stored",
      version: 1,
      streamId: `ingestion_ocr_window_${baseJobId}_win_0_0`,
      context: { ...ctx, causationId: dispatched.id },
      payload: {
        evidenceId: evidence.evidenceId,
        contentHash: evidence.contentHash,
        approvalEventId,
        parseJobId: baseJobId,
        windowId: "win_0_0",
        invocationId: baseJobId,
        responseHash: storedWindow.contentHash,
        concreteModel: "mistral-ocr-2512",
        pagesProcessed: 1,
        storedAt: "2026-08-05T12:00:02.000Z"
      }
    });

    const resumed = await runtime.runMistralOcr({
      evidenceId: evidence.evidenceId,
      approvalEventId,
      acknowledgedCallCount: 1
    });
    expect(resumed).toMatchObject({ ok: true, networkCalls: 0 });
    if (!resumed.ok) throw new Error(resumed.error.message);
    expect(resumed.job.parser).toEqual({ name: "mistral-ocr", version: "1.1.0" });
    expect(client.recognize).toHaveBeenCalledTimes(0);
    const artifact = extractionArtifactSchema.parse(
      JSON.parse((await workspace.derivativeStore.get(resumed.job.outputHash as `sha256:${string}`)).toString("utf8"))
    );
    expect(artifact.text).toContain("$3,333.00");

    const rerun = await runtime.runMistralOcr({
      evidenceId: evidence.evidenceId,
      approvalEventId,
      acknowledgedCallCount: 1
    });
    expect(rerun).toMatchObject({ ok: true, networkCalls: 0, job: { parseJobId: resumed.job.parseJobId }, eventIds: [] });
    expect(client.recognize).toHaveBeenCalledTimes(0);
  });
});
