import { describe, expect, it } from "vitest";
import { runPlannerLatencyBenchmark } from "../../../scripts/perf/planner-latency.js";

describe("mounted investigation planner latency", () => {
  it("avoids duplicating source blobs into handoff stores and bounds ledger reads over a large synthetic ledger", async () => {
    const docs = 6;
    const blobBytes = 256 * 1024;
    const result = await runPlannerLatencyBenchmark({ docs, blobBytes, fillerEvents: 300, modelDelayMs: 0 });

    expect(result.modelCalls).toBe(1);
    expect(result.ledgerEventsBeforeRun).toBeGreaterThan(300);
    expect(result.handoffMaterialBytes).toBeLessThan(docs * blobBytes);
    expect(result.handoffManifestBytes).toBeLessThan(docs * blobBytes);
    expect(result.blobWriteBytes).toBeLessThan(docs * blobBytes);
    expect(result.sourceBlobReads).toBe(docs * 5);
    expect(result.sourceBlobReadBytes).toBe(docs * blobBytes * 5);
    expect(result.blobReadBytes).toBeLessThanOrEqual(docs * blobBytes * 5 + 2 * 1024 * 1024);
    expect(result.readAllCalls).toBeLessThan(400);
  }, 120_000);

  it("reads a large tabular extraction a bounded number of times while planning over its passages", async () => {
    const result = await runPlannerLatencyBenchmark({
      docs: 2, blobBytes: 64 * 1024, fillerEvents: 0, modelDelayMs: 0, tabularPassages: 2_000
    });

    expect(result.modelCalls).toBe(1);
    expect(result.tabularPassages).toBe(2_000);
    expect(result.tabularExtractionReads).toBeGreaterThan(0);
    expect(result.tabularExtractionReads).toBeLessThanOrEqual(4);
  }, 120_000);

  it("still fails closed before any model call when a source blob no longer matches its content hash", async () => {
    await expect(runPlannerLatencyBenchmark({
      docs: 3,
      blobBytes: 64 * 1024,
      fillerEvents: 0,
      modelDelayMs: 0,
      tamperFirstSourceBlob: true
    })).rejects.toThrow(/planner run failed with status 409 after 0 model calls/);
  }, 120_000);

  it("fails closed before recording a handoff when a canonical source blob is tampered mid-run", async () => {
    await expect(runPlannerLatencyBenchmark({
      docs: 3,
      blobBytes: 64 * 1024,
      fillerEvents: 0,
      modelDelayMs: 0,
      tamperMidRunSourceBlob: true
    })).rejects.toThrow(/planner run failed with status 409 after 1 model calls/);
  }, 120_000);
});
