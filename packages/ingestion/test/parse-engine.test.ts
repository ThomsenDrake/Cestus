import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planHelixReplayFromLedger } from "../../ontology/src/helix-adapter.js";
import { prepareTextSpanNode } from "../../helix-contrib/src/index.js";
import { extractionArtifactSchema } from "../../ontology/src/extraction-contracts.js";
import { createIngestionRuntime } from "../src/runtime.js";
import { buildIngestionProjection } from "../src/projection.js";
import { imageBytesMatch, type MistralOcrCall } from "../src/mistral-ocr.js";
import { recordDefaultParseEngine } from "../src/parse-engine.js";
import { syntheticPdf } from "./fixtures/synthetic-pdf.js";
import { createFakeMountedWorkspace } from "./runtime-test-helpers.js";

const actor = { id: "actor_extraction_test", kind: "human" as const, label: "Extraction test" };
const disclosure = "Mistral processes this file in the European Union under the operator's published retention schedule.";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const recorded = JSON.parse(readFileSync(new URL("./fixtures/mistral-ocr-page.json", import.meta.url), "utf8")) as { pages: Array<{ index: number }> };
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  roots.splice(0).forEach((root) => rmSync(root, { force: true, recursive: true }));
});

function clientFor(ready: boolean | (() => boolean) = true) {
  const calls: MistralOcrCall[] = [];
  return {
    calls,
    ready: () => (typeof ready === "function" ? ready() : ready),
    recognize: vi.fn(async (call: MistralOcrCall): Promise<unknown> => {
      calls.push(call);
      return { ...structuredClone(recorded), model: "mistral-ocr-2512" };
    })
  };
}

async function workspaceWith(name: string, bytes: Buffer, ready: boolean | (() => boolean) = true) {
  vi.stubGlobal("fetch", () => { throw new Error("network"); });
  const workspace = createFakeMountedWorkspace();
  roots.push(workspace.rootDir);
  const sourceRoot = join(workspace.rootDir, "source");
  mkdirSync(sourceRoot);
  writeFileSync(join(sourceRoot, name), bytes);
  const client = clientFor(ready);
  const runtime = createIngestionRuntime({ mountedWorkspace: workspace, actor, mistralOcr: { transport: client, countPdfPages: async () => 1 } });
  await runtime.registerSource({ sourceCollectionId: "src_test", label: "Synthetic", rootUri: `file://${sourceRoot}`, sourceRoot });
  await runtime.dryRunScan({ sourceCollectionId: "src_test", scanBatchId: "scan_one" });
  await runtime.approveRawImport({ sourceCollectionId: "src_test", scanBatchId: "scan_one", importBatchId: "imp_one", approvedBy: actor.id });
  await runtime.importApproved({ sourceCollectionId: "src_test", scanBatchId: "scan_one", importBatchId: "imp_one" });
  return { workspace, runtime, client };
}

function spans(events: readonly unknown[], workspace: { blobStore: { get(hash: `sha256:${string}`): Promise<Buffer> }; derivativeStore: { get(hash: `sha256:${string}`): Promise<Buffer> } }) {
  return planHelixReplayFromLedger({ events, databaseName: "ws_engine", blobStore: workspace.blobStore, derivativeStore: workspace.derivativeStore }).then((plan) =>
    plan.entries.filter((entry) => entry.kind === "text-span").map((entry) => {
      const prepared = prepareTextSpanNode(entry);
      return { stableKey: prepared.stableKey, spanHash: prepared.spanHash, locator: prepared.locator };
    }));
}

describe("workspace parse engine", () => {
  it("sends an image through Mistral by default after one workspace approval, and does not resend after a mode switch", async () => {
    expect(imageBytesMatch("image/tiff", Buffer.from([0x49, 0x49, 0x2a, 0x00]))).toBe(true);
    expect(imageBytesMatch("image/tiff", Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))).toBe(true);
    const { workspace, runtime, client } = await workspaceWith("label.png", png);
    const configured = await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure });
    expect(configured).toMatchObject({ ok: true, engine: "mistral-ocr", approved: true });
    expect((await workspace.ledger.readAll()).find((event) => event.type === "ingestion.parse-engine.configured"))
      .toMatchObject({ payload: { modelAlias: "mistral-ocr-2512" } });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(client.recognize).toHaveBeenCalledTimes(1);
    expect(client.calls[0]?.mediaType).toBe("image/png");
    expect(client.calls[0]?.pages).toBeUndefined();
    expect(Buffer.from(client.calls[0]!.bytes).equals(png)).toBe(true);
    const jobs = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()];
    const ocr = jobs.find((job) => job.parser.name === "mistral-ocr")!;
    const artifact = extractionArtifactSchema.parse(JSON.parse((await workspace.derivativeStore.get(ocr.outputHash as `sha256:${string}`)).toString("utf8")));
    expect(artifact.format).toBe("image");
    expect(artifact.extractor).toMatchObject({ engine: "mistral-ocr-2512", engineVersion: "mistral-ocr-2512" });
    expect(artifact.pageConfidence).toEqual([{ page: 1, confidence: 0.91 }]);
    expect(artifact.passages[0]?.locator).toMatchObject({ kind: "pdf", page: 1 });
    expect(artifact.ocrBlocks?.[0]).toMatchObject({ page: 0, blockType: "text" });
    expect((await workspace.ledger.readAll()).some((event) => event.type === "ingestion.ocr.approved")).toBe(false);

    const afterOcr = await workspace.ledger.readAll();
    const ocrSpans = await spans(afterOcr, workspace);
    expect(await runtime.configureParseEngine({ engine: "poppler-with-approval", approvedBy: actor.id })).toMatchObject({ ok: true, engine: "poppler-with-approval", approved: false });
    expect(await spans(await workspace.ledger.readAll(), workspace)).toEqual(ocrSpans);
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure })).toMatchObject({ ok: true, approved: true });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(client.recognize).toHaveBeenCalledTimes(1);
    const events = await workspace.ledger.readAll();
    expect(await spans(events, workspace)).toEqual(await spans(events, workspace));
    expect((await workspace.ledger.readAll()).length).toBe(events.length);
  });

  it("keeps an image unparsed in poppler mode until the same per-file approval used for PDFs", async () => {
    const { workspace, runtime, client } = await workspaceWith("label.png", png);
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    const failed = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()][0]!;
    expect(failed).toMatchObject({ state: "failed", message: expect.stringContaining("no local parser") });
    expect(client.recognize).not.toHaveBeenCalled();
    const evidence = buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.get(failed.evidenceId)!;
    const approved = await runtime.approveMistralOcr({ evidenceId: evidence.evidenceId, contentHash: evidence.contentHash, approvedBy: actor.id, regionRetention: disclosure });
    if (!approved.ok) throw new Error(approved.error.message);
    const ran = await runtime.runMistralOcr({ evidenceId: evidence.evidenceId, approvalEventId: approved.eventIds[0]!, acknowledgedCallCount: approved.plan.callCount });
    expect(ran).toMatchObject({ ok: true, networkCalls: 1 });
    if (!ran.ok) throw new Error(ran.error.message);
    const artifact = extractionArtifactSchema.parse(JSON.parse((await workspace.derivativeStore.get(ran.job.outputHash as `sha256:${string}`)).toString("utf8")));
    expect(artifact.passages[0]?.locator).toMatchObject({ kind: "pdf", page: 1 });
    expect(artifact.pageConfidence).toEqual([{ page: 1, confidence: 0.91 }]);
  });

  it("requires a new workspace configuration before an old model alias can send bytes", async () => {
    const { workspace, runtime, client } = await workspaceWith("label.png", png);
    const command = { engine: "mistral-ocr" as const, approvedBy: actor.id, regionRetention: disclosure };
    const configured = await runtime.configureParseEngine(command);
    if (!configured.ok) throw new Error(configured.error.message);
    const event = (await workspace.ledger.readAll()).find((candidate) => candidate.id === configured.eventIds[0]);
    if (event?.type !== "ingestion.parse-engine.configured") throw new Error("Missing parse engine configuration");
    await workspace.ledger.append({
      type: event.type,
      version: event.version,
      streamId: event.streamId,
      context: event.context,
      payload: { ...event.payload, modelAlias: "mistral-ocr-latest" }
    });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(client.recognize).not.toHaveBeenCalled();
    const replacement = await runtime.configureParseEngine(command);
    expect(replacement).toMatchObject({ ok: true, approved: true });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(client.recognize).toHaveBeenCalledTimes(1);
  });

  it("fails a PDF clearly when the workspace engine is Mistral and the environment variable is unset", async () => {
    const { workspace, runtime, client } = await workspaceWith("scan.pdf", Buffer.from("%PDF-1.4\n%%EOF\n"), false);
    await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    const failed = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()][0]!;
    expect(failed).toMatchObject({ state: "failed", retryable: true, message: expect.stringContaining("environment variable is unset") });
    expect(client.recognize).not.toHaveBeenCalled();
  });

  it("keeps the workspace configuration and recovers a rejected file with a per-file approval", async () => {
    const { workspace, runtime, client } = await workspaceWith("label.png", png);
    const evidence = [...buildIngestionProjection(await workspace.ledger.readAll()).evidenceById.values()][0]!;
    const command = { engine: "mistral-ocr" as const, approvedBy: actor.id, regionRetention: disclosure };
    const first = await runtime.configureParseEngine(command);
    if (!first.ok) throw new Error(first.error.message);
    const approval = { evidenceId: evidence.evidenceId, contentHash: evidence.contentHash, approvedBy: actor.id, regionRetention: disclosure };
    const early = await runtime.approveMistralOcr(approval);
    if (!early.ok) throw new Error(early.error.message);
    const invalid = { ...recorded, document_annotation: "unexpected" };
    client.recognize.mockResolvedValueOnce(invalid);
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect((await workspace.ledger.readAll()).some((event) => event.type === "ingestion.ocr.window.stored")).toBe(false);
    expect(await runtime.configureParseEngine(command)).toMatchObject({ ok: true, eventIds: first.eventIds });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(client.recognize).toHaveBeenCalledTimes(1);

    const refreshed = await runtime.approveMistralOcr(approval);
    if (!refreshed.ok) throw new Error(refreshed.error.message);
    expect(refreshed.eventIds[0]).not.toBe(early.eventIds[0]);
    expect(await runtime.runMistralOcr({ evidenceId: evidence.evidenceId, approvalEventId: refreshed.eventIds[0]!, acknowledgedCallCount: 1 }))
      .toMatchObject({ ok: true, networkCalls: 1 });
    expect(client.recognize).toHaveBeenCalledTimes(2);
    expect((await workspace.ledger.readAll()).filter((event) => event.type === "ingestion.parse-engine.configured")).toHaveLength(1);
  });

  it("does not send when the default mistral-ocr event has no region sentence", async () => {
    const { workspace, runtime, client } = await workspaceWith("label.png", png);
    await recordDefaultParseEngine(workspace.ledger, workspace.workspaceId, "2026-11-29T00:00:00.000Z");
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(client.recognize).not.toHaveBeenCalled();
    const failed = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()][0]!;
    expect(failed).toMatchObject({ state: "failed", retryable: true, message: expect.stringContaining("workspace approval") });
    expect(await runtime.retryJob({ jobId: failed.parseJobId })).toMatchObject({ ok: true, job: { state: "failed", message: expect.stringContaining("workspace approval") } });
    expect(client.recognize).not.toHaveBeenCalled();
    expect((await workspace.ledger.readAll()).some((event) => event.type === "ingestion.ocr.window.dispatched")).toBe(false);
  });

  it("does not resend a dispatched window that has no stored response", async () => {
    const { workspace, runtime, client } = await workspaceWith("label.png", png);
    client.recognize.mockImplementation(async () => {
      throw new Error("down");
    });
    await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(client.recognize).toHaveBeenCalledTimes(1);
    const events = await workspace.ledger.readAll();
    expect(events.some((event) => event.type === "ingestion.ocr.window.dispatched")).toBe(true);
    expect(events.some((event) => event.type === "ingestion.ocr.window.stored")).toBe(false);
    const local = [...buildIngestionProjection(events).parseJobs.values()].find((job) => job.parser.name === "cestus-local-extraction");
    expect(local).toMatchObject({ state: "failed", retryable: false, message: expect.stringContaining("may have been processed") });
    expect(local?.message).not.toContain("parsed this file");
    await runtime.configureParseEngine({ engine: "poppler-with-approval", approvedBy: actor.id });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(client.recognize).toHaveBeenCalledTimes(1);
  });

  it("stores a received window that has a table, null dimensions, and a string image annotation", async () => {
    const { workspace, runtime, client } = await workspaceWith("label.png", png);
    const response = structuredClone(recorded) as typeof recorded & {
      pages: Array<{ index: number; dimensions: null; images: unknown; tables: unknown }>;
    };
    response.pages[0] = {
      ...response.pages[0]!,
      index: response.pages[0]!.index,
      dimensions: null,
      images: [{ id: "img-0", image_annotation: "{\"label\":\"seal\"}" }],
      tables: [{ id: "tbl-0", content: "| A |", format: "markdown", word_confidence_scores: [{ confidence: 0.5, start_index: 0, text: "A" }] }]
    };
    client.recognize.mockImplementation(async () => response);
    await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    const events = await workspace.ledger.readAll();
    expect(events.some((event) => event.type === "ingestion.ocr.window.stored")).toBe(true);
    const ocr = [...buildIngestionProjection(events).parseJobs.values()].find((job) => job.parser.name === "mistral-ocr");
    expect(ocr).toMatchObject({ state: "succeeded" });
    const artifact = extractionArtifactSchema.parse(JSON.parse((await workspace.derivativeStore.get(ocr!.outputHash as `sha256:${string}`)).toString("utf8")));
    expect(artifact.ocrBlocks?.[0]?.dimensions).toBeNull();
    expect(artifact.passages[0]?.text).toBe("Detainer received.");
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(client.recognize).toHaveBeenCalledTimes(1);
  });

  it("retries a Mistral failure through Mistral and does not fall back to Poppler", async () => {
    let ready = false;
    const { workspace, runtime, client } = await workspaceWith("scan.pdf", syntheticPdf(["Visible agreement text"]), () => ready);
    await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    const failed = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()][0]!;
    expect(failed).toMatchObject({ state: "failed", retryable: true, message: expect.stringContaining("environment variable is unset") });
    expect(client.recognize).not.toHaveBeenCalled();
    ready = true;
    expect(await runtime.retryJob({ jobId: failed.parseJobId })).toMatchObject({ ok: true });
    expect(client.recognize).toHaveBeenCalledTimes(1);
    const jobs = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()];
    expect(jobs.find((job) => job.parser.name === "mistral-ocr")).toMatchObject({ state: "succeeded" });
    expect(jobs.find((job) => job.parser.name === "cestus-local-extraction")).toMatchObject({ state: "failed", message: expect.stringContaining("local parser was not used") });
    expect(jobs.some((job) => job.state === "succeeded" && job.parser.name === "cestus-local-extraction")).toBe(false);
  });

  it("does not store a parsed response that contains the API key", async () => {
    const key = "test-only-ocr-value";
    const previous = process.env.MISTRAL_API_KEY;
    process.env.MISTRAL_API_KEY = key;
    try {
      const leaked = structuredClone(recorded) as unknown as {
        pages: Array<{ index: number; markdown: string; blocks: Array<{ content: string }> }>;
      };
      const text = `Detainer received. ${key}`;
      leaked.pages[0]!.markdown = text;
      leaked.pages[0]!.blocks[0]!.content = text;
      const { workspace, runtime, client } = await workspaceWith("label.png", png);
      client.recognize.mockImplementation(async () => leaked as typeof recorded);
      await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure });
      expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
      const events = await workspace.ledger.readAll();
      expect(events.some((event) => event.type === "ingestion.ocr.window.stored")).toBe(false);
      expect(events.some((event) => event.type === "ingestion.parse.failed" && event.payload.message.includes(key))).toBe(false);
      expect([...buildIngestionProjection(events).parseJobs.values()].some((job) => job.message?.includes("failed validation"))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.MISTRAL_API_KEY;
      else process.env.MISTRAL_API_KEY = previous;
    }
  });
});
