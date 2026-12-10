import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryHelixGraphTransport, prepareTextSpanNode } from "../../helix-contrib/src/index.js";
import { planHelixReplayFromLedger, rebuildHelixFromLedger } from "../../ontology/src/helix-adapter.js";
import { extractionArtifactSchema, mistralOcrParserIdentity } from "../../ontology/src/extraction-contracts.js";
import { sha256ContentHash } from "../../helix-contrib/src/provenance.js";
import { createIngestionRuntime } from "../src/runtime.js";
import { extractionFailureMessages } from "../src/extraction.js";
import { buildIngestionProjection } from "../src/projection.js";
import { composeMistralOcrArtifact, validateMistralOcrResponse, type MistralOcrCall } from "../src/mistral-ocr.js";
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
    expect(local.parser).toMatchObject({ name: "cestus-local-extraction", version: "1.2.0" });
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
    expect(completed?.payload).toMatchObject({ parser: { name: "mistral-ocr", version: "1.0.0" }, outputHash: first.job.outputHash, coverageStatus: "complete" });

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
});
