import { describe, expect, it } from "vitest";
import { runPlannerLatencyBenchmark } from "../../../scripts/perf/planner-latency.js";

describe("mounted investigation planner latency", () => {
  it("verifies each synthetic source blob once per planner run over a large synthetic ledger", async () => {
    const docs = 6;
    const blobBytes = 256 * 1024;
    const result = await runPlannerLatencyBenchmark({ docs, blobBytes, fillerEvents: 300, modelDelayMs: 0 });

    expect(result.modelCalls).toBe(1);
    expect(result.ledgerEventsBeforeRun).toBeGreaterThan(300);
    expect(result.sourceBlobReads).toBe(docs);
    expect(result.sourceBlobReadBytes).toBe(docs * blobBytes);
    expect(result.handoffMaterialBytes).toBeGreaterThanOrEqual(docs * blobBytes);
    expect(result.handoffManifestBytes).toBeGreaterThanOrEqual(docs * blobBytes);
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
});
