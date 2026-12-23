import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { createAgentRuntime } from "../../packages/agent/src/runtime.js";
import { InMemoryHelixGraphTransport, WATERMARK_NODE_LABEL, type HelixClient } from "../../packages/helix-contrib/src/index.js";
import { extractDocument } from "../../packages/ingestion/src/extraction.js";
import { FileBlobStore } from "../../packages/ontology/src/blob-store.js";
import { extractionMediaType } from "../../packages/ontology/src/extraction-contracts.js";
import { rebuildHelixFromLedger } from "../../packages/ontology/src/helix-adapter.js";
import type { AppendableKnowledgeEvent, KnowledgeEvent } from "../../packages/ontology/src/contracts.js";
import { createPortableWorkspace } from "../../packages/workspace/src/index.js";
import { handleAgentHttpRoute } from "../../packages/local-runtime/src/agent-http-routes.js";
import { bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory } from "../../packages/local-runtime/src/agent-runtime-factory.js";
import { createMountedSourcedInvestigationExecutionPort } from "../../packages/local-runtime/src/agent-runtime-mounted-task.js";
import { resolveLocalRuntimeConfig } from "../../packages/local-runtime/src/config.js";
import { createSqlitePrrRuntime } from "../../packages/local-runtime/src/runtime-factory.js";
import type { MountedSpecialistGraph } from "../../packages/local-runtime/src/specialist-graph-context.js";
import { createResidentSupervisionRuntime } from "../../packages/local-runtime/src/wake-supervisor-runtime.js";

export interface PlannerLatencyBenchmarkOptions {
  readonly docs: number;
  readonly blobBytes: number;
  readonly fillerEvents: number;
  readonly modelDelayMs: number;
  readonly keepWorkspace?: boolean;
  readonly tamperFirstSourceBlob?: boolean;
  readonly tamperMidRunSourceBlob?: boolean;
  readonly tabularPassages?: number;
}

export interface PlannerLatencyBenchmarkResult {
  readonly docs: number;
  readonly blobBytes: number;
  readonly sourceBytes: number;
  readonly ledgerEventsBeforeRun: number;
  readonly modelDelayMs: number;
  readonly modelCalls: number;
  readonly contextBuildMs: number;
  readonly plannerRunMs: number;
  readonly readAllCalls: number;
  readonly readAllMs: number;
  readonly sourceBlobReads: number;
  readonly sourceBlobReadBytes: number;
  readonly blobReads: number;
  readonly blobReadBytes: number;
  readonly blobWrites: number;
  readonly blobWriteBytes: number;
  readonly handoffMaterialBytes: number;
  readonly handoffManifestBytes: number;
  readonly tabularPassages: number;
  readonly tabularExtractionBytes: number;
  readonly tabularExtractionReads: number;
}

const now = () => "2026-08-03T12:00:00.000Z";
const investigationId = "inv_planner_bench";
const operator = Object.freeze({ id: "actor_planner_bench_operator", kind: "human" as const, label: "Planner Bench Operator" });
const actor = Object.freeze({ id: "agent_default" as const, kind: "agent" as const, label: "Cestus Agent" as const });

function syntheticBlob(index: number, size: number): Buffer {
  const bytes = Buffer.alloc(size);
  let seed = createHash("sha256").update(`synthetic-planner-blob-${index}`).digest();
  for (let offset = 0; offset < bytes.length; offset += seed.length) {
    seed.copy(bytes, offset);
    seed = createHash("sha256").update(seed).digest();
  }
  Buffer.from(`synthetic evidence document ${index} for planner latency\n`).copy(bytes, 0);
  return bytes;
}

function directoryBytes(root: string): number {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) total += directoryBytes(path);
    else if (entry.isFile()) total += statSync(path).size;
  }
  return total;
}

function syntheticPlannerOutput(evidenceId: string) {
  return {
    planSummary: "Review the synthetic evidence and decide the next local task.",
    objectiveRefs: [investigationId],
    gapIds: ["gap_planner_bench"],
    prioritizedGaps: [{
      gapId: "gap_planner_bench",
      priority: "high",
      linkedEvidenceRefs: [evidenceId],
      timelineRefs: [],
      contradictionRefs: [],
      rationale: "The synthetic evidence leaves a bounded question for investigator review.",
      dependencyRefs: [investigationId]
    }],
    taskCandidates: [{
      taskId: "task_candidate_planner_bench",
      summary: "Review the synthetic evidence and document the remaining gap.",
      priorityRationale: "This local review preserves provenance before any later action.",
      linkedRefs: [investigationId, "gap_planner_bench"],
      approvalRequirements: ["human-review"]
    }],
    prrDrafts: [],
    safeNextSteps: ["Review the local plan and decide whether to create a separate task."]
  };
}

function syntheticRosterCsv(rows: number): Buffer {
  const lines = ["Agency,Name,County,Amount"];
  for (let index = 0; index < rows; index += 1) {
    const county = index >= rows - 3 ? "N/A" : `County ${index % 67}`;
    lines.push(`Agency ${index % 37},Person ${index},${county},${index * 3}`);
  }
  return Buffer.from(lines.join("\n"), "utf8");
}

function syntheticSpecialistGraph(databaseName: string, transport: InMemoryHelixGraphTransport): MountedSpecialistGraph {
  const rowBudget = 200;
  const nodesFor = async (label: string): Promise<Record<string, unknown>[]> =>
    (await transport.findNodesByLabel(databaseName, label))
      .map(node => ({ $label: node.label, stableKey: node.stableKey, ...node.properties }));
  return {
    databaseName,
    client: {
      async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
        const json = batch.toQueryJson();
        const returns = (JSON.parse(json) as { query: { read: { returns: string[] } } }).query.read.returns;
        const binding = returns[0];
        if (binding === "documentaryGaps") {
          if (json.includes("blindspotKind")) {
            const passages = (await nodesFor("Passage"))
              .filter(node => node.blindspotKind === "county-na")
              .sort((left, right) => String(left.stableKey) < String(right.stableKey) ? -1 : 1)
              .slice(0, rowBudget + 1);
            return { documentaryGaps: passages } as R;
          }
          if (!json.includes("locatorKind")) return { documentaryGaps: [], producers: [] } as R;
          const passages = (await nodesFor("Passage"))
            .filter(node => node.locatorKind === "csv" || node.locatorKind === "xlsx")
            .sort((left, right) => String(left.stableKey) < String(right.stableKey) ? -1 : 1)
            .slice(0, rowBudget + 1);
          return { documentaryGaps: passages } as R;
        }
        if (returns.every(name => name === "passages" || name.startsWith("passages_"))) {
          return Object.fromEntries(returns.map(name => [name, []])) as R;
        }
        const labels: Record<string, string> = { nodes: WATERMARK_NODE_LABEL, marker: "InvestigativeProjection", gaps: "Document" };
        const label = binding === undefined ? undefined : labels[binding];
        if (binding === undefined || label === undefined) throw new Error(`Unexpected synthetic graph query ${binding}.`);
        const nodes = await nodesFor(label);
        if (binding !== "gaps") return { [binding]: nodes } as R;
        return { gaps: nodes.sort((left, right) => String(left.stableKey) < String(right.stableKey) ? -1 : 1).slice(0, 9) } as R;
      }
    }
  };
}

export async function runPlannerLatencyBenchmark(
  options: PlannerLatencyBenchmarkOptions
): Promise<PlannerLatencyBenchmarkResult> {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "cestus-planner-bench-"));
  const originalFetch = globalThis.fetch;
  const originalGet = FileBlobStore.prototype.get;
  const originalVerify = FileBlobStore.prototype.verify;
  const originalPut = FileBlobStore.prototype.put;
  const originalEnv = {
    model: process.env.CESTUS_AGENT_MISTRAL_MODEL,
    key: process.env.CESTUS_AGENT_MISTRAL_API_KEY
  };
  const handles: { close(): void }[] = [];
  const supervisions: { stop(): Promise<void> }[] = [];
  try {
    const workspaceId = "ws_planner_bench";
    createPortableWorkspace({
      rootDir: workspaceRoot,
      workspaceId,
      label: "Synthetic planner latency benchmark",
      createdAt: now(),
      createdBy: "agent_default"
    });
    const handle = createSqlitePrrRuntime({
      config: resolveLocalRuntimeConfig({
        cwd: workspaceRoot,
        env: { CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: workspaceRoot }
      }),
      actor: { id: "actor_planner_bench", kind: "system", label: "Planner Bench" },
      now
    });
    handles.push(handle);
    const setup = createAgentRuntime({ ledger: handle.ledger, actor, now, providers: [] });
    await setup.initializeDefaultIdentity({ workspaceId, allowedRunTypes: ["investigation-planner"] });
    const mounted = handle.mountedWorkspace;
    if (mounted === undefined) throw new Error("benchmark workspace is not mounted");
    const blobs = new FileBlobStore(mounted.paths.blobRoot);
    const context = {
      actor,
      occurredAt: now(),
      correlationId: "corr_planner_bench",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    };
    const sourceEventIds: string[] = [];
    const inputArtifactHashes: `sha256:${string}`[] = [];
    const evidenceIdFor = (index: number) => `ev_planner_bench_${String(index).padStart(3, "0")}`;
    for (let index = 0; index < options.docs; index += 1) {
      const evidenceId = evidenceIdFor(index);
      const stored = await blobs.put(syntheticBlob(index, options.blobBytes));
      const ingested = await handle.ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: `evidence_${evidenceId}`,
        context,
        payload: {
          evidenceId,
          source: { kind: "file", label: `synthetic-${index}.pdf` },
          contentHash: stored.contentHash,
          mediaType: "application/pdf",
          sizeBytes: stored.sizeBytes
        }
      } satisfies AppendableKnowledgeEvent<"evidence.ingested">);
      const linked = await handle.ledger.append({
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: `ingestion_evidence_link_${evidenceId}`,
        context: { ...context, causationId: ingested.id },
        payload: {
          evidenceId,
          sourceCollectionId: "src_planner_bench",
          importBatchId: "imp_planner_bench",
          contentHash: stored.contentHash,
          occurrenceIds: [`occ_${evidenceId}`]
        }
      } satisfies AppendableKnowledgeEvent<"ingestion.evidence.linked">);
      sourceEventIds.push(ingested.id, linked.id);
      inputArtifactHashes.push(stored.contentHash);
    }
    for (let index = 0; index < options.fillerEvents; index += 1) {
      const assertionId = `as_planner_bench_${index}`;
      await handle.ledger.append({
        type: "assertion.proposed",
        version: 1,
        streamId: `assertion_${assertionId}`,
        context: { ...context, packVersions: { core: "0.1.0" } },
        payload: {
          assertionId,
          evidenceId: evidenceIdFor(index % Math.max(options.docs, 1)),
          subjectRef: `subject_planner_bench_${index % 97}`,
          predicate: "mentions-synthetic-fact",
          object: `synthetic fact ${index} `.repeat(8),
          confidence: 0.5,
          reviewState: "proposed"
        }
      } satisfies AppendableKnowledgeEvent<"assertion.proposed">);
    }
    if (options.tamperFirstSourceBlob === true && inputArtifactHashes[0] !== undefined) {
      const digest = inputArtifactHashes[0].slice("sha256:".length);
      writeFileSync(join(mounted.paths.blobRoot, "sha256", digest.slice(0, 2), digest), syntheticBlob(-1, options.blobBytes));
    }
    const tabularPassages = options.tabularPassages ?? 0;
    let tabularExtractionHash: `sha256:${string}` | undefined;
    let tabularExtractionBytes = 0;
    if (tabularPassages > 0) {
      const evidenceId = "ev_planner_bench_roster";
      const extractionId = "parse_planner_bench_roster";
      const csv = syntheticRosterCsv(tabularPassages);
      const stored = await blobs.put(csv);
      const ingested = await handle.ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: `evidence_${evidenceId}`,
        context,
        payload: {
          evidenceId,
          source: { kind: "file", label: "synthetic-roster.csv" },
          contentHash: stored.contentHash,
          mediaType: "text/csv",
          sizeBytes: stored.sizeBytes
        }
      } satisfies AppendableKnowledgeEvent<"evidence.ingested">);
      const linked = await handle.ledger.append({
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: `ingestion_evidence_link_${evidenceId}`,
        context: { ...context, causationId: ingested.id },
        payload: {
          evidenceId,
          sourceCollectionId: "src_planner_bench",
          importBatchId: "imp_planner_bench",
          contentHash: stored.contentHash,
          occurrenceIds: [`occ_${evidenceId}`]
        }
      } satisfies AppendableKnowledgeEvent<"ingestion.evidence.linked">);
      const artifact = await extractDocument({
        evidenceId, extractionId, sourceContentHash: stored.contentHash, content: csv, mediaType: "text/csv", sheetLabel: "Roster"
      });
      const artifactBytes = Buffer.from(JSON.stringify(artifact), "utf8");
      const derivative = await new FileBlobStore(mounted.paths.derivativeRoot).put(artifactBytes);
      tabularExtractionHash = derivative.contentHash;
      tabularExtractionBytes = artifactBytes.byteLength;
      await handle.ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: extractionId,
        context: { ...context, causationId: linked.id },
        payload: {
          sourceCollectionId: "src_planner_bench", importBatchId: "imp_planner_bench", evidenceId,
          parseJobId: extractionId, lane: "local", parser: artifact.extractor, outputHash: derivative.contentHash,
          outputMediaType: extractionMediaType, completedAt: now()
        }
      } satisfies AppendableKnowledgeEvent<"ingestion.parse.completed">);
      sourceEventIds.push(ingested.id, linked.id);
      inputArtifactHashes.push(stored.contentHash);
    }
    const taskId = "task_planner_bench";
    const created = await setup.createTask({
      taskId,
      title: "Plan the synthetic investigation",
      requestedBy: actor.id,
      priority: "normal",
      sourceEventIds,
      inputArtifactHashes
    });
    if (!created.ok) throw new Error("benchmark planner task was not created");
    let specialistGraph: MountedSpecialistGraph | undefined;
    if (tabularPassages > 0) {
      const databaseName = "ws_planner_bench_graph";
      const transport = new InMemoryHelixGraphTransport();
      await rebuildHelixFromLedger({
        databaseName, transport, events: await handle.ledger.readAll(),
        blobStore: new FileBlobStore(mounted.paths.blobRoot),
        derivativeStore: new FileBlobStore(mounted.paths.derivativeRoot)
      });
      specialistGraph = syntheticSpecialistGraph(databaseName, transport);
    }
    const supervision = createResidentSupervisionRuntime({
      runtimeHandle: handle,
      actor,
      now,
      issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
        const advisory = task as unknown as { readonly taskId: string; readonly runId: string };
        return await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: advisory.taskId,
          runId: advisory.runId,
          runType: "investigation-planner",
          investigationId
        });
      },
      sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({ handle, now, operator, specialistGraph })
    });
    supervisions.push(supervision);

    process.env.CESTUS_AGENT_MISTRAL_MODEL = "synthetic-bench-model";
    process.env.CESTUS_AGENT_MISTRAL_API_KEY = "synthetic-bench-key";
    let modelCalls = 0;
    let firstModelCallMs: number | undefined;
    let runStartedMs = 0;
    const plannerOutput = syntheticPlannerOutput(evidenceIdFor(0));
    globalThis.fetch = async () => {
      modelCalls += 1;
      if (firstModelCallMs === undefined) firstModelCallMs = performance.now() - runStartedMs;
      if (options.tamperMidRunSourceBlob === true && inputArtifactHashes[0] !== undefined) {
        const digest = inputArtifactHashes[0].slice("sha256:".length);
        writeFileSync(join(mounted.paths.blobRoot, "sha256", digest.slice(0, 2), digest), syntheticBlob(-2, options.blobBytes));
      }
      await new Promise<void>((resolve) => setTimeout(resolve, options.modelDelayMs));
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(plannerOutput) } }],
        usage: { prompt_tokens: 12, completion_tokens: 34 }
      }), { status: 200 });
    };

    const ledgerEventsBeforeRun = (await handle.ledger.readAll()).length;
    const originalReadAll = handle.ledger.readAll.bind(handle.ledger);
    let readAllCalls = 0;
    let readAllMs = 0;
    handle.ledger.readAll = async (): Promise<KnowledgeEvent[]> => {
      readAllCalls += 1;
      const started = performance.now();
      try {
        return await originalReadAll();
      } finally {
        readAllMs += performance.now() - started;
      }
    };
    let blobReads = 0;
    let blobReadBytes = 0;
    let blobWrites = 0;
    let blobWriteBytes = 0;
    let sourceBlobReads = 0;
    let sourceBlobReadBytes = 0;
    let tabularExtractionReads = 0;
    const sourceRoot = mounted.paths.blobRoot;
    FileBlobStore.prototype.get = async function (this: FileBlobStore, contentHash) {
      const bytes = await originalGet.call(this, contentHash);
      blobReads += 1;
      blobReadBytes += bytes.byteLength;
      if ((this as unknown as { readonly rootDir: string }).rootDir === sourceRoot) {
        sourceBlobReads += 1;
        sourceBlobReadBytes += bytes.byteLength;
      }
      if (contentHash === tabularExtractionHash) tabularExtractionReads += 1;
      return bytes;
    };
    FileBlobStore.prototype.verify = async function (this: FileBlobStore, contentHash) {
      const verified = await originalVerify.call(this, contentHash);
      blobReads += 1;
      blobReadBytes += verified.sizeBytes;
      if ((this as unknown as { readonly rootDir: string }).rootDir === sourceRoot) {
        sourceBlobReads += 1;
        sourceBlobReadBytes += verified.sizeBytes;
      }
      if (contentHash === tabularExtractionHash) tabularExtractionReads += 1;
      return verified;
    };
    FileBlobStore.prototype.put = async function (this: FileBlobStore, content, options) {
      const stored = await originalPut.call(this, content, options);
      blobWrites += 1;
      blobWriteBytes += stored.sizeBytes;
      return stored;
    };

    const started = performance.now();
    runStartedMs = started;
    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${taskId}/sourced-investigation`,
        body: JSON.stringify({ runId: "run_planner_bench", runType: "investigation-planner", investigationId })
      },
      handle,
      actor: operator,
      now,
      supervision
    });
    const plannerRunMs = performance.now() - started;
    FileBlobStore.prototype.get = originalGet;
    FileBlobStore.prototype.verify = originalVerify;
    FileBlobStore.prototype.put = originalPut;
    if (response === undefined || response.status !== 200) {
      throw new Error(`planner run failed with status ${response?.status ?? "none"} after ${modelCalls} model calls`);
    }
    return Object.freeze({
      docs: options.docs,
      blobBytes: options.blobBytes,
      sourceBytes: options.docs * options.blobBytes,
      ledgerEventsBeforeRun,
      modelDelayMs: options.modelDelayMs,
      modelCalls,
      contextBuildMs: Math.round(firstModelCallMs ?? plannerRunMs),
      plannerRunMs: Math.round(plannerRunMs),
      readAllCalls,
      readAllMs: Math.round(readAllMs),
      sourceBlobReads,
      sourceBlobReadBytes,
      blobReads,
      blobReadBytes,
      blobWrites,
      blobWriteBytes,
      handoffMaterialBytes: directoryBytes(join(mounted.paths.derivativeRoot, "specialist-handoff-material")),
      handoffManifestBytes: directoryBytes(join(mounted.paths.derivativeRoot, "specialist-handoff-manifest")),
      tabularPassages,
      tabularExtractionBytes,
      tabularExtractionReads
    });
  } finally {
    FileBlobStore.prototype.get = originalGet;
    FileBlobStore.prototype.verify = originalVerify;
    FileBlobStore.prototype.put = originalPut;
    globalThis.fetch = originalFetch;
    restoreEnv("CESTUS_AGENT_MISTRAL_MODEL", originalEnv.model);
    restoreEnv("CESTUS_AGENT_MISTRAL_API_KEY", originalEnv.key);
    for (const supervision of supervisions) await supervision.stop();
    for (const handle of handles) handle.close();
    if (options.keepWorkspace === true) process.stderr.write(`workspace kept at ${workspaceRoot}\n`);
    else rmSync(workspaceRoot, { recursive: true, force: true });
  }
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function nonNegativeInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer.`);
  return value;
}

const entrypoint = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href;

if (import.meta.url === entrypoint) {
  const result = await runPlannerLatencyBenchmark({
    docs: nonNegativeInteger("CESTUS_BENCH_DOCS", 38),
    blobBytes: nonNegativeInteger("CESTUS_BENCH_BLOB_KB", 1024) * 1024,
    fillerEvents: nonNegativeInteger("CESTUS_BENCH_FILLER_EVENTS", 2000),
    modelDelayMs: nonNegativeInteger("CESTUS_BENCH_MODEL_DELAY_MS", 1000),
    keepWorkspace: process.env.CESTUS_BENCH_KEEP === "1",
    tabularPassages: nonNegativeInteger("CESTUS_BENCH_TABULAR_PASSAGES", 0)
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
