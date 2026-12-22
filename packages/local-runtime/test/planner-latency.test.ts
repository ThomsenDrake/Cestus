import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAgentRuntime } from "../../agent/src/runtime.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { AppendableKnowledgeEvent } from "../../ontology/src/contracts.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { runPlannerLatencyBenchmark } from "../../../scripts/perf/planner-latency.js";
import { mountedResidentTaskLocalAgentRuntimeFactory } from "../src/agent-runtime-factory.js";
import { runMountedEvidenceTriageTask } from "../src/agent-runtime-mounted-task.js";
import { resolveLocalRuntimeConfig } from "../src/config.js";
import { createSqlitePrrRuntime } from "../src/runtime-factory.js";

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

  it("rejects remote-gated evidence triage without recording a transfer approval when an unretained source blob disappears after preflight", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "cestus-remote-triage-missing-"));
    const now = () => "2026-08-03T12:00:00.000Z";
    const actor = Object.freeze({ id: "agent_default" as const, kind: "agent" as const, label: "Cestus Agent" as const });
    try {
      const workspaceId = "ws_remote_triage_missing";
      createPortableWorkspace({
        rootDir: workspaceRoot,
        workspaceId,
        label: "Remote triage missing source test",
        createdAt: now(),
        createdBy: "agent_default"
      });
      const mountedHandle = createSqlitePrrRuntime({
        config: resolveLocalRuntimeConfig({
          cwd: workspaceRoot,
          env: { CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: workspaceRoot }
        }),
        actor: { id: "actor_remote_triage_test", kind: "system", label: "Remote Triage Test" },
        now
      });
      try {
        const runtime = mountedResidentTaskLocalAgentRuntimeFactory({ handle: mountedHandle, actor, now });
        const setup = createAgentRuntime({ ledger: mountedHandle.ledger, actor, now, providers: [] });
        await setup.initializeDefaultIdentity({ workspaceId, allowedRunTypes: ["evidence-triage"] });
        const mounted = mountedHandle.mountedWorkspace!;
        const blobs = new FileBlobStore(mounted.paths.blobRoot);
        const stored = await blobs.put(Buffer.from("remote-triage-source-bytes", "utf8"));
        const context = {
          actor,
          occurredAt: now(),
          correlationId: "corr_remote_triage_missing",
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0", ingestion: "0.1.0" }
        };
        const ingested = await mountedHandle.ledger.append({
          type: "evidence.ingested",
          version: 1,
          streamId: "evidence_ev_remote_triage_001",
          context,
          payload: {
            evidenceId: "ev_remote_triage_001",
            source: { kind: "file", label: "remote-source.txt" },
            contentHash: stored.contentHash,
            mediaType: "text/plain",
            sizeBytes: stored.sizeBytes
          }
        } satisfies AppendableKnowledgeEvent<"evidence.ingested">);
        const linked = await mountedHandle.ledger.append({
          type: "ingestion.evidence.linked",
          version: 1,
          streamId: "ingestion_evidence_link_ev_remote_triage_001",
          context: { ...context, causationId: ingested.id },
          payload: {
            evidenceId: "ev_remote_triage_001",
            sourceCollectionId: "src_remote_triage",
            importBatchId: "imp_remote_triage",
            contentHash: stored.contentHash,
            occurrenceIds: ["occ_ev_remote_triage_001"]
          }
        } satisfies AppendableKnowledgeEvent<"ingestion.evidence.linked">);
        await setup.createTask({
          taskId: "task_remote_triage_missing",
          title: "Remote triage missing source",
          requestedBy: actor.id,
          priority: "normal",
          sourceEventIds: [ingested.id, linked.id],
          inputArtifactHashes: [stored.contentHash]
        });

        await expect(runMountedEvidenceTriageTask({
          handle: mountedHandle,
          runtime,
          now,
          taskId: "task_remote_triage_missing",
          runId: "run_remote_triage_missing",
          evidenceIds: ["ev_remote_triage_001"],
          providerMode: "remote-gated",
          verifiedSourceArtifactCacheBytesForTest: 0,
          beforeTaskRunningForTest: () => {
            unlinkSync(stored.path);
          }
        })).rejects.toMatchObject({ status: 409 });

        const events = await mountedHandle.ledger.readAll();
        expect(events.some((event) => event.type === "agent.tool.requested")).toBe(false);
      } finally {
        mountedHandle.close();
      }
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  }, 120_000);
});
