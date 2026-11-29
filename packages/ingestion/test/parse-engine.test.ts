import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planHelixReplayFromLedger } from "../../ontology/src/helix-adapter.js";
import { prepareTextSpanNode } from "../../helix-contrib/src/index.js";
import { extractionArtifactSchema } from "../../ontology/src/extraction-contracts.js";
import { createIngestionRuntime } from "../src/runtime.js";
import { buildIngestionProjection } from "../src/projection.js";
import { imageBytesMatch, type MistralOcrCall } from "../src/mistral-ocr.js";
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

function clientFor(ready = true) {
  const calls: MistralOcrCall[] = [];
  return {
    calls,
    ready: () => ready,
    recognize: vi.fn(async (call: MistralOcrCall) => {
      calls.push(call);
      return structuredClone(recorded);
    })
  };
}

async function workspaceWith(name: string, bytes: Buffer, ready = true) {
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
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    expect(client.recognize).toHaveBeenCalledTimes(1);
    expect(client.calls[0]?.mediaType).toBe("image/png");
    expect(client.calls[0]?.pages).toBeUndefined();
    expect(Buffer.from(client.calls[0]!.bytes).equals(png)).toBe(true);
    const jobs = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()];
    const ocr = jobs.find((job) => job.parser.name === "mistral-ocr")!;
    const artifact = extractionArtifactSchema.parse(JSON.parse((await workspace.derivativeStore.get(ocr.outputHash as `sha256:${string}`)).toString("utf8")));
    expect(artifact.format).toBe("image");
    expect(artifact.extractor).toMatchObject({ engine: "mistral-ocr-2505", engineVersion: "mistral-ocr-2505" });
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

  it("fails a PDF clearly when the workspace engine is Mistral and the environment variable is unset", async () => {
    const { workspace, runtime, client } = await workspaceWith("scan.pdf", Buffer.from("%PDF-1.4\n%%EOF\n"), false);
    await runtime.configureParseEngine({ engine: "mistral-ocr", approvedBy: actor.id, regionRetention: disclosure });
    expect(await runtime.runParseJobs({})).toMatchObject({ ok: true });
    const failed = [...buildIngestionProjection(await workspace.ledger.readAll()).parseJobs.values()][0]!;
    expect(failed).toMatchObject({ state: "failed", retryable: true, message: expect.stringContaining("environment variable is unset") });
    expect(client.recognize).not.toHaveBeenCalled();
  });
});
