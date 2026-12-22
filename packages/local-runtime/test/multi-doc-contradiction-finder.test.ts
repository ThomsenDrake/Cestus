import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HelixClient,
  InMemoryHelixGraphTransport,
  WATERMARK_NODE_LABEL
} from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { extractionMediaType, localExtractorIdentity } from "../../ontology/src/extraction-contracts.js";
import { activeGovernancePolicyRef } from "../../ontology/src/governance-read-model.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { rebuildHelixFromLedger } from "../../ontology/src/helix-adapter.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { handleAgentHttpRoute } from "../src/agent-http-routes.js";
import { createAgentRuntime } from "../../agent/src/runtime.js";
import {
  bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory,
  bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory
} from "../src/agent-runtime-factory.js";
import { createMountedSourcedInvestigationExecutionPort } from "../src/agent-runtime-mounted-task.js";
import { resolveLocalRuntimeConfig } from "../src/config.js";
import { createSqlitePrrRuntime, type LocalRuntimeHandle } from "../src/runtime-factory.js";
import type { MountedSpecialistGraph } from "../src/specialist-graph-context.js";
import {
  createResidentSupervisionRuntime,
  type ResidentSupervisionRuntime
} from "../src/wake-supervisor-runtime.js";

const tempDirs: string[] = [];
const handles: LocalRuntimeHandle[] = [];
const supervisions: ResidentSupervisionRuntime[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (supervisions.length > 0) {
    await supervisions.pop()!.stop();
  }
  while (handles.length > 0) {
    handles.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const sha256Hex = (bytes: Buffer | string): `sha256:${string}` =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function readManifestArtifact(
  handle: LocalRuntimeHandle,
  contentHash: `sha256:${string}`
): Promise<unknown> {
  const manifestStore = new FileBlobStore(join(handle.mountedWorkspace!.paths.derivativeRoot, "specialist-handoff-manifest"));
  const bytes = await manifestStore.get(contentHash);
  return JSON.parse(bytes.toString("utf8"));
}

async function createColdStartContradictionFixture(options?: {
  readonly includeWithheldDocs?: boolean;
  readonly emptyCorpusPassages?: boolean;
  readonly contractText?: string;
  readonly auditMemoText?: string;
}) {
  const root = mkdtempSync(join(tmpdir(), "cestus-cf-multidoc-"));
  tempDirs.push(root);
  let clockMs = Date.parse("2026-08-10T12:00:00.000Z");
  const now = () => new Date(clockMs).toISOString();
  const advanceClock = (ms: number) => {
    clockMs += ms;
  };
  const workspace = createPortableWorkspace({
    rootDir: root,
    workspaceId: "ws_cf_multidoc_001",
    label: "Synthetic Contradiction Corpus",
    createdAt: now(),
    createdBy: "agent_default"
  });
  const config = resolveLocalRuntimeConfig({
    cwd: root,
    env: {
      CESTUS_LOCAL_STORAGE: "portable-workspace",
      CESTUS_WORKSPACE_ROOT: root
    }
  });
  const actor = { id: "agent_default" as const, kind: "agent" as const, label: "Cestus Agent" as const };
  const operator = { id: "actor_cf_operator", kind: "human" as const, label: "Contradiction Operator" };
  const handle = createSqlitePrrRuntime({
    config,
    actor: { id: "actor_cf_test", kind: "system", label: "Contradiction Test" },
    now
  });
  handles.push(handle);
  const setupRuntime = createAgentRuntime({ ledger: handle.ledger, actor, now, providers: [] });
  await setupRuntime.initializeDefaultIdentity({
    workspaceId: "ws_cf_multidoc_001",
    allowedRunTypes: ["contradiction-finder", "investigation-planner"]
  });

  const mount = handle.mountedWorkspace!;
  const blobStore = new FileBlobStore(mount.paths.blobRoot);
  const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
  const databaseName = "ws_cf_multidoc_001";
  const sourceEventIds: string[] = [];
  const inputArtifactHashes: `sha256:${string}`[] = [];
  const evidenceHashes = new Map<string, `sha256:${string}`>();

  const ingestDoc = async (doc: {
    readonly evidenceId: string;
    readonly label: string;
    readonly mediaType: string;
    readonly sourceBytes: Buffer;
    readonly passages: readonly string[];
  }) => {
    const context = {
      actor: operator,
      occurredAt: now(),
      correlationId: `corr_${doc.evidenceId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    };
    const stored = await blobStore.put(doc.sourceBytes);
    evidenceHashes.set(doc.evidenceId, stored.contentHash);
    const occurrenceId = `occ_${doc.evidenceId}`;
    const observed = await handle.ledger.append({
      type: "ingestion.occurrence.observed",
      version: 1,
      streamId: `ingestion_occurrence_${occurrenceId}`,
      context,
      payload: {
        occurrenceId,
        scanBatchId: "scan_cf_multidoc",
        sourceCollectionId: "src_cf_multidoc",
        contentHash: stored.contentHash,
        sourcePath: `county_records/2026/${doc.label}`,
        sizeBytes: stored.sizeBytes,
        observedAt: now(),
        status: "new"
      }
    });
    const ingested = await handle.ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: `evidence_${doc.evidenceId}`,
      context: { ...context, causationId: observed.id },
      payload: {
        evidenceId: doc.evidenceId,
        contentHash: stored.contentHash,
        mediaType: doc.mediaType,
        sizeBytes: stored.sizeBytes,
        source: { kind: "dataset", label: "Public ingestion import src_cf_multidoc/imp_cf_multidoc" }
      }
    });
    const linked = await handle.ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: `ingestion_evidence_link_${doc.evidenceId}`,
      context: { ...context, causationId: ingested.id },
      payload: {
        sourceCollectionId: "src_cf_multidoc",
        importBatchId: "imp_cf_multidoc",
        evidenceId: doc.evidenceId,
        contentHash: stored.contentHash,
        occurrenceIds: [occurrenceId]
      }
    });
    const extractionId = `parse_${doc.evidenceId}`;
    const derivative = await derivativeStore.put(Buffer.from(JSON.stringify({
      schemaVersion: "evidence-extraction.v1",
      extractionId,
      evidenceId: doc.evidenceId,
      sourceContentHash: stored.contentHash,
      extractor: localExtractorIdentity,
      format: doc.mediaType === "text/csv" ? "csv" : "text",
      text: doc.passages.join("\n\n"),
      passages: doc.passages.map((text, index) => ({
        locator: { kind: "text", block: index + 1, start: 0, end: text.length },
        text
      }))
    })));
    await handle.ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: extractionId,
      context: { ...context, causationId: linked.id },
      payload: {
        sourceCollectionId: "src_cf_multidoc",
        importBatchId: "imp_cf_multidoc",
        evidenceId: doc.evidenceId,
        parseJobId: extractionId,
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: derivative.contentHash,
        outputMediaType: extractionMediaType,
        completedAt: now()
      }
    });
    sourceEventIds.push(ingested.id, linked.id);
    inputArtifactHashes.push(stored.contentHash);
  };

  const rosterRows = Array.from({ length: 200 }, (_, index) =>
    `Detention roster row ${index}: County ${index % 12}, Agency ${index % 7}, bed rate schedule line ${index}.`
  );
  await ingestDoc({
    evidenceId: "ev_roster_dominant",
    label: "county_detention_roster.csv",
    mediaType: "text/csv",
    sourceBytes: Buffer.from(rosterRows.join("\n"), "utf8"),
    passages: rosterRows
  });

  const contractText = options?.contractText ??
    "Agreement IGSA-24-0991 establishes a guaranteed daily base rate of $82.50 per bed starting 2025-03-01 for up to 450 beds.";
  const auditMemoText = options?.auditMemoText ??
    "County Audit Memo 2025-Q2 reports Harbor Transport billed $114.00 per bed effective 2025-03-01 with zero signed contract amendment.";
  const billingSummaryText = "Harbor Billing Summary 2025 lists routine transport mileage invoices for March 2025 with no base rate change.";

  await ingestDoc({
    evidenceId: "ev_contract_01",
    label: "IGSA-24-0991_Detention_Contract.pdf",
    mediaType: "text/plain",
    sourceBytes: Buffer.from(contractText, "utf8"),
    passages: [contractText]
  });
  await ingestDoc({
    evidenceId: "ev_audit_02",
    label: "County_Audit_Memo_2025_Q2.pdf",
    mediaType: "text/plain",
    sourceBytes: Buffer.from(auditMemoText, "utf8"),
    passages: [auditMemoText]
  });
  await ingestDoc({
    evidenceId: "ev_billing_03",
    label: "Harbor_Billing_Summary_2025.txt",
    mediaType: "text/plain",
    sourceBytes: Buffer.from(billingSummaryText, "utf8"),
    passages: [billingSummaryText]
  });

  const selectedEvidenceIds = ["ev_roster_dominant", "ev_contract_01", "ev_audit_02", "ev_billing_03"];
  const leakedSentinels: string[] = [];

  if (options?.includeWithheldDocs !== false) {
    const governance = new GovernanceService({ ledger: handle.ledger, actor: operator });

    const quarantinedText = "RESTRICTED_QUARANTINE_SENTINEL_ALPHA confidential whistleblower interview on county detention bed rates.";
    leakedSentinels.push("RESTRICTED_QUARANTINE_SENTINEL_ALPHA");
    await ingestDoc({
      evidenceId: "ev_quarantined_04",
      label: "Whistleblower_Confidential_Notes.txt",
      mediaType: "text/plain",
      sourceBytes: Buffer.from(quarantinedText, "utf8"),
      passages: [quarantinedText]
    });
    await governance.quarantineEvidence({
      evidenceId: "ev_quarantined_04",
      quarantineId: "quarantine_cf_multidoc_04",
      quarantinedBy: operator.id,
      reason: "Restricted draft.",
      lockLevel: "workflow"
    });
    selectedEvidenceIds.push("ev_quarantined_04");

    const nearDupSharedSegmentA = "RESTRICTED_NEARDUP_SEGMENT_BRAVO internal procurement audit reconciliation note covering regional custody invoices and compliance verification across quarterly filings.";
    const nearDupSharedSegmentB = "Confidential detention rate reconciliation annex comparing county invoice adjustments against regional compliance audit worksheets.";
    const nearDupOriginPassages = [
      nearDupSharedSegmentA,
      nearDupSharedSegmentB,
      "Original sealed docket copy Alpha."
    ];
    const nearDupCopyPassages = [
      nearDupSharedSegmentA.replace(/ /g, "  "),
      nearDupSharedSegmentB.replace(/ /g, "  "),
      "External archive mirror copy Bravo."
    ];
    leakedSentinels.push("RESTRICTED_NEARDUP_SEGMENT_BRAVO");
    await ingestDoc({
      evidenceId: "ev_restricted_origin_05",
      label: "Sealed_Audit_Origin.txt",
      mediaType: "text/plain",
      sourceBytes: Buffer.from(nearDupOriginPassages.join("\n\n"), "utf8"),
      passages: nearDupOriginPassages
    });
    await governance.quarantineEvidence({
      evidenceId: "ev_restricted_origin_05",
      quarantineId: "quarantine_cf_origin_05",
      quarantinedBy: operator.id,
      reason: "Sealed audit origin.",
      lockLevel: "workflow"
    });
    await ingestDoc({
      evidenceId: "ev_neardup_copy_06",
      label: "Mirror_Audit_Copy.txt",
      mediaType: "text/plain",
      sourceBytes: Buffer.from(nearDupCopyPassages.join("\n\n"), "utf8"),
      passages: nearDupCopyPassages
    });
    selectedEvidenceIds.push("ev_neardup_copy_06");

    const tombstonedText = "RESTRICTED_TOMBSTONE_SENTINEL_CHARLIE withdrawn detention billing draft.";
    leakedSentinels.push("RESTRICTED_TOMBSTONE_SENTINEL_CHARLIE");
    await ingestDoc({
      evidenceId: "ev_tombstoned_07",
      label: "Withdrawn_Billing_Draft.txt",
      mediaType: "text/plain",
      sourceBytes: Buffer.from(tombstonedText, "utf8"),
      passages: [tombstonedText]
    });
    await governance.tombstoneEvidence({
      evidenceId: "ev_tombstoned_07",
      tombstoneId: "tombstone_cf_07",
      tombstonedBy: operator.id,
      reason: "Withdrawn from review."
    });
    selectedEvidenceIds.push("ev_tombstoned_07");

    const credText = "RESTRICTED_CREDENTIAL_SENTINEL_DELTA vendor portal fixture-sensitive-value for detention billing.";
    leakedSentinels.push("RESTRICTED_CREDENTIAL_SENTINEL_DELTA", "fixture-sensitive-value");
    await ingestDoc({
      evidenceId: "ev_keylog_08",
      label: "Portal_Access_Log.txt",
      mediaType: "text/plain",
      sourceBytes: Buffer.from(credText, "utf8"),
      passages: [credText]
    });
    await governance.classifyEvidence({
      evidenceId: "ev_keylog_08",
      policy: activeGovernancePolicyRef(await handle.ledger.readAll()),
      classifier: { actorId: operator.id, kind: "human", label: operator.label },
      tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic key-leak risk marker." }]
    });
    selectedEvidenceIds.push("ev_keylog_08");
  }

  let transport = new InMemoryHelixGraphTransport();
  await rebuildHelixFromLedger({
    databaseName,
    transport,
    events: await handle.ledger.readAll(),
    blobStore,
    derivativeStore
  });

  let batchSearchQueries = 0;
  let markerReads = 0;
  const graph: MountedSpecialistGraph = {
    databaseName,
    client: {
      async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
        const json = batch.toQueryJson();
        const { query } = JSON.parse(json) as {
          readonly query: {
            readonly read: {
              readonly returns: readonly string[];
              readonly entries?: readonly { readonly query?: { readonly name?: string; readonly root?: unknown } }[];
            };
          };
        };
        const returns = query.read.returns;
        const entryByName = new Map(
          (query.read.entries ?? []).flatMap((entry) =>
            typeof entry.query?.name === "string" ? [[entry.query.name, entry.query.root] as const] : []
          )
        );
        const labels: Record<string, string> = {
          nodes: WATERMARK_NODE_LABEL,
          marker: "InvestigativeProjection",
          gaps: "Document",
          snapshots: "ExtractionRecord",
          result0: "Passage",
          result1: "Date"
        };
        const entries = await Promise.all(returns.map(async (binding): Promise<[string, unknown]> => {
          if (binding === "marker") markerReads += 1;
          if (binding === "documentaryGaps" || binding === "producers" || binding === "bridges" || binding === "result1") {
            return [binding, []];
          }
          const entryJson = JSON.stringify(entryByName.get(binding) ?? {});
          if ((binding === "passages" || binding.startsWith("passages_")) && entryJson.includes("text_search_nodes")) {
            batchSearchQueries += 1;
            if (options?.emptyCorpusPassages === true) return [binding, []];
            const queryText = JSON.parse(`"${/"query_text":\{"value":\{"string":"((?:[^"\\]|\\.)*)"\}\}/.exec(entryJson)?.[1] ?? ""}"`) as string;
            const kMatch = /"k":\{"literal":(\d+)\}/.exec(entryJson);
            const k = kMatch === null ? 20 : Number(kMatch[1]);
            const terms = queryText.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
            const allowed = /"string_array":(\[[^\]]*\])/.exec(entryJson);
            const candidates = allowed === null ? undefined : JSON.parse(allowed[1]!) as string[];
            const nodes = await transport.findNodesByLabel(databaseName, "Passage");
            return [binding, nodes
              .filter((node) => candidates === undefined || candidates.includes(String(node.properties.extractionId)))
              .map((node) => ({
                node,
                score: terms.filter((term) => String(node.properties.text).toLowerCase().includes(term)).length +
                  (node.properties.evidenceId === "ev_roster_dominant" ? 5 : 0)
              }))
              .filter((entry) => entry.score > 0)
              .sort((left, right) => right.score - left.score || left.node.stableKey.localeCompare(right.node.stableKey))
              .slice(0, k)
              .map(({ node, score }) => ({
                $id: node.stableKey,
                $label: node.label,
                $score: score,
                stableKey: node.stableKey,
                ...node.properties
              }))];
          }
          const label = labels[binding];
          if (label === undefined) return [binding, []];
          const nodes = await transport.findNodesByLabel(databaseName, label);
          const allowedMatch = /"string_array":(\[[^\]]*\])/.exec(json);
          const allowedIds = allowedMatch === null ? undefined : JSON.parse(allowedMatch[1]!) as string[];
          const selected = binding === "result0"
            ? nodes.filter((node) => json.includes(`doc:${String(node.properties.evidenceId)}`)).slice(0, 9)
            : binding === "gaps" && allowedIds !== undefined
              ? nodes.filter((node) =>
                  allowedIds.includes(String(node.properties.evidenceId)) ||
                  allowedIds.includes(node.stableKey)
                )
              : nodes;
          return [binding, selected.map((node) => ({ $label: node.label, stableKey: node.stableKey, ...node.properties }))];
        }));
        return Object.fromEntries(entries) as R;
      }
    }
  };

  const passageNodes = await transport.findNodesByLabel(databaseName, "Passage");
  const passageIdByEvidence = new Map<string, string>();
  for (const node of passageNodes) {
    const evId = typeof node.properties.evidenceId === "string" ? node.properties.evidenceId : undefined;
    if (evId !== undefined && !passageIdByEvidence.has(evId)) {
      passageIdByEvidence.set(evId, node.stableKey);
    }
  }

  const taskId = "task_cf_multidoc_001";
  const created = await setupRuntime.createTask({
    taskId,
    title: "Compare county detention contract rates against audit memo and billing summaries",
    requestedBy: operator.id,
    priority: "normal",
    sourceEventIds,
    inputArtifactHashes
  });
  expect(created.ok).toBe(true);

  const supervision = createResidentSupervisionRuntime({
    runtimeHandle: handle,
    actor,
    now,
    issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
      if (task.runType === "investigation-planner") {
        return await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: task.taskId,
          runId: task.runId,
          runType: "investigation-planner",
          investigationId: task.investigationId!
        });
      }
      if (task.runType !== "contradiction-finder") {
        throw new Error(`unexpected run type ${task.runType}`);
      }
      return await bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory({
        wakeRuntime,
        taskId: task.taskId,
        runId: task.runId,
        runType: task.runType,
        ...(task.investigationId === undefined ? {} : { investigationId: task.investigationId })
      });
    },
    sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({
      handle,
      now,
      operator,
      specialistGraph: graph
    })
  });
  supervisions.push(supervision);

  const rebuildGraph = async () => {
    transport = new InMemoryHelixGraphTransport();
    await rebuildHelixFromLedger({
      databaseName,
      transport,
      events: await handle.ledger.readAll(),
      blobStore,
      derivativeStore
    });
  };

  return {
    handle,
    operator,
    supervision,
    setupRuntime,
    sourceEventIds,
    inputArtifactHashes,
    rebuildGraph,
    taskId,
    selectedEvidenceIds,
    evidenceHashes,
    passageIdByEvidence,
    leakedSentinels,
    now,
    advanceClock,
    getBatchSearchQueries: () => batchSearchQueries,
    getMarkerReads: () => markerReads
  };
}

function validContradictionReply(
  evidenceHashes: ReadonlyMap<string, `sha256:${string}`>,
  passageIdByEvidence: ReadonlyMap<string, string>,
  overrides?: Partial<Record<string, unknown>>
) {
  return {
    candidates: [{
      candidateId: "contradiction_bed_rate_001",
      comparedSourceRefs: ["ev_contract_01", "ev_audit_02"],
      evidenceIds: ["ev_contract_01", "ev_audit_02"],
      evidenceContentHashes: [
        evidenceHashes.get("ev_contract_01")!,
        evidenceHashes.get("ev_audit_02")!
      ].sort(),
      assertionIds: [],
      timelineItemIds: [],
      prrEventRefs: [],
      category: "quantitative-conflict",
      confidence: 0.88,
      confidenceCaveat: "Confidence is bounded to the two cited documents.",
      rationale: "Agreement IGSA-24-0991 states a daily base rate of $82.50 per bed starting 2025-03-01, whereas County Audit Memo 2025-Q2 states Harbor Transport billed $114.00 per bed effective 2025-03-01 with zero signed contract amendment.",
      uncertaintyRefs: ["ev_contract_01", "ev_audit_02"],
      alternativeExplanations: ["An unproduced side amendment or rate tier schedule may account for the higher billed rate."],
      requestedFollowupEvidence: ["Request the full executed amendments and itemized March 2025 billing schedules."],
      requiredReviewerAction: "review",
      passageCitations: [
        {
          passageId: passageIdByEvidence.get("ev_contract_01")!,
          quote: "guaranteed daily base rate of $82.50 per bed starting 2025-03-01"
        },
        {
          passageId: passageIdByEvidence.get("ev_audit_02")!,
          quote: "billed $114.00 per bed effective 2025-03-01 with zero signed contract amendment"
        }
      ],
      ...overrides
    }]
  };
}

describe("mounted multi-doc contradiction-finder HTTP workflow", () => {
  it("runs cold-start multi-doc contradiction-finder over HTTP with mistral-5-flash, full withholding, verbatim quote verification, wire audit, and no-double-copy stores", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-cf-test-key");
    const fixture = await createColdStartContradictionFixture();
    const runId = "run_cf_multidoc_001";
    const replyWithExtraBadQuote = validContradictionReply(
      fixture.evidenceHashes,
      fixture.passageIdByEvidence,
      {
        passageCitations: [
          {
            passageId: fixture.passageIdByEvidence.get("ev_contract_01")!,
            quote: "guaranteed daily base rate of $82.50 per bed starting 2025-03-01"
          },
          {
            passageId: fixture.passageIdByEvidence.get("ev_audit_02")!,
            quote: "billed $114.00 per bed effective 2025-03-01 with zero signed contract amendment"
          },
          {
            passageId: fixture.passageIdByEvidence.get("ev_audit_02")!,
            quote: "nonexistent extra quote to be dropped and counted"
          }
        ]
      }
    );

    const modelFetch = vi.fn(async () => {
      fixture.advanceClock(3_500);
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(replyWithExtraBadQuote) } }],
        usage: { prompt_tokens: 420, completion_tokens: 210 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId,
          runType: "contradiction-finder",
          investigationId: "inv_cf_cold_start_001",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status, response?.body).toBe(200);
    const body = JSON.parse(response!.body) as {
      recorded: {
        handoff: {
          status: string;
          safeSummary: string;
          outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[];
        };
      };
      cockpit: { selectedRun?: { runId: string; handoff?: { status: string } } };
    };
    expect(body.recorded.handoff.status).toBe("ready-for-review");
    expect(body.recorded.handoff.safeSummary).toContain("Passage citations: 2 cited, 1 dropped");
    expect(body.cockpit.selectedRun?.runId).toBe(runId);
    expect(body.cockpit.selectedRun?.handoff?.status).toBe("ready-for-review");

    const dossierRef = body.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "contradiction-candidate-dossier");
    expect(dossierRef).toBeDefined();
    const dossier = await readManifestArtifact(fixture.handle, dossierRef!.artifactHash) as {
      schemaVersion: string;
      candidates: readonly {
        candidateId: string;
        evidence: readonly { evidenceId: string; contentHash: string }[];
        evidenceContentHashes: readonly string[];
        passageCitations: readonly { passageId: string; evidenceId: string; contentHash: string; quote: string; startUtf16: number; endUtf16: number }[];
      }[];
      citationAudit: { offeredPassageCount: number; citedPassageCount: number; droppedCitationCount: number };
      contextPackRefs: readonly { contextPackId: string; contentHash: `sha256:${string}` }[];
    };
    expect(dossier.schemaVersion).toBe("contradiction-candidate-dossier.v1");
    expect(dossier.candidates).toHaveLength(1);
    expect(dossier.candidates[0]!.passageCitations).toHaveLength(2);
    expect(dossier.citationAudit).toMatchObject({
      citedPassageCount: 2,
      droppedCitationCount: 1
    });
    expect(dossier.citationAudit.offeredPassageCount).toBeGreaterThanOrEqual(4);

    const corpusRef = dossier.contextPackRefs.find((ref) => ref.contextPackId === "corpus-passages.v1");
    expect(corpusRef).toBeDefined();
    const corpusPack = await readManifestArtifact(fixture.handle, corpusRef!.contentHash) as {
      status: string;
      queryPlan: { exact: string[]; bm25: string[] };
      passages: readonly { evidenceId: string; text: string }[];
      omitted: { governance: number; secretRisk: number };
    };
    expect(corpusPack.status).toBe("bound");
    expect(fixture.getBatchSearchQueries()).toBeGreaterThan(0);

    const countsByDoc = new Map<string, number>();
    for (const passage of corpusPack.passages) {
      countsByDoc.set(passage.evidenceId, (countsByDoc.get(passage.evidenceId) ?? 0) + 1);
    }
    expect(countsByDoc.get("ev_roster_dominant") ?? 0).toBeLessThanOrEqual(4);
    expect(countsByDoc.get("ev_contract_01")).toBe(1);
    expect(countsByDoc.get("ev_audit_02")).toBe(1);
    expect(countsByDoc.get("ev_billing_03")).toBe(1);
    expect(countsByDoc.has("ev_quarantined_04")).toBe(false);
    expect(countsByDoc.has("ev_neardup_copy_06")).toBe(false);
    expect(countsByDoc.has("ev_tombstoned_07")).toBe(false);
    expect(countsByDoc.has("ev_keylog_08")).toBe(false);
    expect(corpusPack.omitted.governance).toBeGreaterThanOrEqual(3);

    expect(modelFetch).toHaveBeenCalledTimes(1);
    const wireBodyText = String((modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body);
    const wireBody = JSON.parse(wireBodyText) as {
      model: string;
      reasoning_effort: string;
      max_tokens: number;
      messages: readonly { content: string }[];
    };
    expect(wireBody.model).toBe("mistral-5-flash");
    expect(wireBody.reasoning_effort).toBe("max");
    expect(wireBody.max_tokens).toBe(65_536);
    for (const sentinel of fixture.leakedSentinels) {
      expect(wireBodyText).not.toContain(sentinel);
    }
    expect(wireBodyText).not.toContain("Whistleblower");

    const events = await fixture.handle.ledger.readAll();
    const requested = events.find((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
      event.type === "agent.model-invocation.requested" && event.payload.runId === runId);
    const completed = events.find((event): event is KnowledgeEventOf<"agent.model-invocation.completed"> =>
      event.type === "agent.model-invocation.completed" && event.payload.runId === runId);
    expect(requested?.payload.safetyClass).toBe("policy-authorized");
    expect(requested?.payload.requestBodyHash).toBe(sha256Hex(wireBodyText));
    expect(requested?.payload.requestBodySizeBytes).toBe(Buffer.byteLength(wireBodyText, "utf8"));
    expect(Date.parse(completed!.context.occurredAt)).toBeGreaterThan(Date.parse(requested!.context.occurredAt));

    const materialStore = new FileBlobStore(join(fixture.handle.mountedWorkspace!.paths.derivativeRoot, "specialist-handoff-material"));
    const manifestStore = new FileBlobStore(join(fixture.handle.mountedWorkspace!.paths.derivativeRoot, "specialist-handoff-manifest"));
    for (const sourceHash of fixture.evidenceHashes.values()) {
      await expect(materialStore.verify(sourceHash)).rejects.toThrow();
      await expect(manifestStore.verify(sourceHash)).rejects.toThrow();
    }
  });

  it("succeeds cleanly with an honest empty candidates list when verified passages contain no contradiction", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-cf-test-key");
    const fixture = await createColdStartContradictionFixture({ includeWithheldDocs: false });
    const runId = "run_cf_empty_001";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify({ candidates: [] }) } }],
      usage: { prompt_tokens: 180, completion_tokens: 20 }
    }), { status: 200 })));

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId,
          runType: "contradiction-finder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status, response?.body).toBe(200);
    const body = JSON.parse(response!.body) as {
      recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } };
    };
    expect(body.recorded.handoff.status).toBe("ready-for-review");
    const dossierRef = body.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "contradiction-candidate-dossier");
    const dossier = await readManifestArtifact(fixture.handle, dossierRef!.artifactHash) as {
      candidates: readonly unknown[];
      citationAudit: { offeredPassageCount: number; citedPassageCount: number; droppedCitationCount: number };
    };
    expect(dossier.candidates).toEqual([]);
    expect(dossier.citationAudit.offeredPassageCount).toBeGreaterThanOrEqual(4);
    expect(dossier.citationAudit.citedPassageCount).toBe(0);
    expect(dossier.citationAudit.droppedCitationCount).toBe(0);
  });

  it.each([
    "single-source",
    "wrong-hash",
    "unoffered-passage",
    "fabricated-quote",
    "withheld-evidence"
  ] as const)("fails closed with HTTP 409 model-output-invalid (retryable: false) on %s candidates", async (scenario) => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-cf-test-key");
    const fixture = await createColdStartContradictionFixture();
    const runId = `run_cf_invalid_${scenario.replace(/-/g, "_")}`;
    let badReply: unknown;
    if (scenario === "single-source") {
      badReply = validContradictionReply(fixture.evidenceHashes, fixture.passageIdByEvidence, {
        passageCitations: [
          { passageId: fixture.passageIdByEvidence.get("ev_contract_01")!, quote: "daily base rate of $82.50" },
          { passageId: fixture.passageIdByEvidence.get("ev_contract_01")!, quote: "starting 2025-03-01" }
        ]
      });
    } else if (scenario === "wrong-hash") {
      badReply = validContradictionReply(fixture.evidenceHashes, fixture.passageIdByEvidence, {
        evidenceContentHashes: [fixture.evidenceHashes.get("ev_contract_01")!, sha256Hex("tampered-hash")].sort()
      });
    } else if (scenario === "unoffered-passage") {
      badReply = validContradictionReply(fixture.evidenceHashes, fixture.passageIdByEvidence, {
        passageCitations: [
          { passageId: fixture.passageIdByEvidence.get("ev_contract_01")!, quote: "guaranteed daily base rate of $82.50 per bed starting 2025-03-01" },
          { passageId: "passage_never_offered_999", quote: "billed $114.00 per bed effective 2025-03-01 with zero signed contract amendment" }
        ]
      });
    } else if (scenario === "fabricated-quote") {
      badReply = validContradictionReply(fixture.evidenceHashes, fixture.passageIdByEvidence, {
        passageCitations: [
          { passageId: fixture.passageIdByEvidence.get("ev_contract_01")!, quote: "guaranteed daily base rate of $82.50 per bed starting 2025-03-01" },
          { passageId: fixture.passageIdByEvidence.get("ev_audit_02")!, quote: "billed $999.00 per bed in December 2029" }
        ]
      });
    } else {
      badReply = validContradictionReply(fixture.evidenceHashes, fixture.passageIdByEvidence, {
        comparedSourceRefs: ["ev_contract_01", "ev_quarantined_04"],
        evidenceIds: ["ev_contract_01", "ev_quarantined_04"],
        evidenceContentHashes: [
          fixture.evidenceHashes.get("ev_contract_01")!,
          fixture.evidenceHashes.get("ev_quarantined_04")!
        ].sort(),
        uncertaintyRefs: ["ev_contract_01", "ev_quarantined_04"]
      });
    }

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(badReply) } }],
      usage: { prompt_tokens: 200, completion_tokens: 150 }
    }), { status: 200 })));

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId,
          runType: "contradiction-finder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status, response?.body).toBe(409);
    expect(JSON.parse(response!.body)).toMatchObject({
      ok: false,
      diagnostic: {
        category: "model-output-invalid",
        allowedRepairActions: ["inspect-model-output"]
      }
    });
    const events = await fixture.handle.ledger.readAll();
    expect(events.some((event) => event.type === "agent.specialist-handoff.recorded" && event.payload.runId === runId)).toBe(false);
    expect(events.find((event) => event.type === "agent.specialist-run.failed" && event.payload.runId === runId)?.payload)
      .toMatchObject({ category: "model-output-invalid", retryable: false });
    expect(events.find((event) => event.type === "agent.task.orchestration.failed" && event.payload.runId === runId)?.payload)
      .toMatchObject({ category: "model-output-invalid", retryable: false, allowedActions: ["inspect-model-output"] });
    expect(events.filter((event) => event.type === "agent.task.status.changed" && event.payload.taskId === fixture.taskId).at(-1)?.payload)
      .toMatchObject({ status: "failed" });
  });

  it.each([
    ["repairs one flagged contradiction rationale in a single audited repair turn", "repaired"],
    ["fails closed with HTTP 409 model-output-invalid when the repaired rationale still fails", "still-flagged"]
  ] as const)("%s", async (_label, scenario) => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-cf-test-key");
    const fixture = await createColdStartContradictionFixture({ includeWithheldDocs: false });
    const runId = `run_cf_repair_${scenario.replace(/-/g, "_")}`;
    const flaggedFirstReply = validContradictionReply(fixture.evidenceHashes, fixture.passageIdByEvidence, {
      rationale: "The reviewer rejected the contract rate and superseded the prior claim."
    });
    const repairText = scenario === "repaired"
      ? "Agreement IGSA-24-0991 states $82.50 per bed starting 2025-03-01 while County Audit Memo 2025-Q2 states $114.00 per bed effective 2025-03-01."
      : "The specialist finalized and accepted the newer billing figure.";
    const replies = [
      JSON.stringify(flaggedFirstReply),
      JSON.stringify({ repairs: [{ path: "candidates.0.rationale", text: repairText }] })
    ];
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: replies.shift() ?? "{}" } }],
      usage: { prompt_tokens: 150, completion_tokens: 90 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId,
          runType: "contradiction-finder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(modelFetch).toHaveBeenCalledTimes(2);
    const events = await fixture.handle.ledger.readAll();
    const sends = events.filter((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
      event.type === "agent.model-invocation.requested" && event.payload.runId === runId);
    expect(sends).toHaveLength(2);
    expect(sends[1]!.payload.invocationId).toBe(`inv_${runId}_contradiction_finder_repair`);
    expect(sends[1]!.payload.safetyClass).toBe("policy-authorized");

    if (scenario === "repaired") {
      expect(response?.status, response?.body).toBe(200);
      expect(JSON.parse(response!.body)).toMatchObject({
        recorded: { handoff: { status: "ready-for-review" } }
      });
    } else {
      expect(response?.status, response?.body).toBe(409);
      expect(JSON.parse(response!.body)).toMatchObject({
        ok: false,
        diagnostic: {
          category: "model-output-invalid",
          allowedRepairActions: ["inspect-model-output"],
          message: expect.stringContaining("after one repair turn")
        }
      });
    }
  });

  it("keeps the mounted contradiction wake lease alive via heartbeat across a 360s model turn and returns HTTP 200", async () => {
    vi.useFakeTimers();
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-cf-test-key");
    const fixture = await createColdStartContradictionFixture({ includeWithheldDocs: false });
    const runId = "run_cf_heartbeat_001";
    const modelEntered = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", vi.fn(async () => {
      modelEntered.resolve();
      await releaseModel.promise;
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify(validContradictionReply(fixture.evidenceHashes, fixture.passageIdByEvidence))
          }
        }],
        usage: { prompt_tokens: 240, completion_tokens: 180 }
      }), { status: 200 });
    }));

    const requestPromise = handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId,
          runType: "contradiction-finder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    await modelEntered.promise;
    for (let step = 0; step < 6; step += 1) {
      fixture.advanceClock(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    releaseModel.resolve();
    const response = await requestPromise;

    expect(response?.status, response?.body).toBe(200);
    expect(JSON.parse(response!.body)).toMatchObject({
      recorded: { handoff: { status: "ready-for-review" } }
    });
    const leases = (await fixture.handle.ledger.readAll()).filter((event) =>
      event.type === "agent.wake.supervisor.lease.claimed.v1"
    );
    expect(leases.length).toBeGreaterThanOrEqual(2);
  });

  it("leaves later unrelated planner tasks runnable after a contradiction run returns invalid JSON", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-cf-test-key");
    const fixture = await createColdStartContradictionFixture({ includeWithheldDocs: false });

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "{not valid json" } }],
      usage: { prompt_tokens: 180, completion_tokens: 20 }
    }), { status: 200 })));

    const failedCf = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: "run_cf_bad_json_001",
          runType: "contradiction-finder",
          investigationId: "inv_cf_bad_json",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(failedCf?.status, failedCf?.body).toBe(409);
    expect(JSON.parse(failedCf!.body)).toMatchObject({
      ok: false,
      diagnostic: {
        category: "model-output-invalid",
        allowedRepairActions: ["inspect-model-output"]
      }
    });
    const failedJsonEvents = (await fixture.handle.ledger.readAll()).filter(
      (event): event is KnowledgeEventOf<"agent.specialist-run.failed"> =>
        event.type === "agent.specialist-run.failed" && event.payload.runId === "run_cf_bad_json_001"
    );
    expect(failedJsonEvents).toHaveLength(1);
    expect(failedJsonEvents[0]!.payload.retryable).toBe(false);
    fixture.advanceClock(360_000);

    const plannerTaskId = "task_planner_after_cf_fail";
    const plannerTask = await fixture.setupRuntime.createTask({
      taskId: plannerTaskId,
      title: "Plan follow-up review of county audit memo",
      requestedBy: fixture.operator.id,
      priority: "normal",
      sourceEventIds: fixture.sourceEventIds,
      inputArtifactHashes: [
        fixture.evidenceHashes.get("ev_audit_02")!,
        fixture.evidenceHashes.get("ev_billing_03")!
      ]
    });
    expect(plannerTask.ok).toBe(true);
    await fixture.rebuildGraph();

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: JSON.stringify({
            planSummary: "Review County Audit Memo 2025-Q2 for billing variance against monthly summaries.",
            objectiveRefs: ["ev_audit_02"],
            gapIds: ["gap_audit_rate_01"],
            prioritizedGaps: [{
              gapId: "gap_audit_rate_01",
              priority: "high",
              linkedEvidenceRefs: ["ev_audit_02"],
              timelineRefs: [],
              contradictionRefs: [],
              rationale: "County Audit Memo 2025-Q2 lists $114.00 per bed without a signed amendment.",
              dependencyRefs: []
            }],
            taskCandidates: [],
            prrDrafts: [],
            safeNextSteps: ["Review County Audit Memo 2025-Q2 for billing variance."],
            researchActions: [],
            contentHashRefs: [fixture.evidenceHashes.get("ev_audit_02")!],
            claims: [{
              claimId: "claim_audit_001",
              statement: "County Audit Memo 2025-Q2 states Harbor Transport billed $114.00 per bed.",
              passageId: fixture.passageIdByEvidence.get("ev_audit_02")!,
              quote: "billed $114.00 per bed effective 2025-03-01"
            }]
          })
        }
      }],
      usage: { prompt_tokens: 240, completion_tokens: 140 }
    }), { status: 200 })));

    const plannerResponse = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${plannerTaskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: "run_planner_after_cf_fail",
          runType: "investigation-planner",
          investigationId: "inv_unrelated_planner"
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(plannerResponse?.status, plannerResponse?.body).toBe(200);
    expect(JSON.parse(plannerResponse!.body)).toMatchObject({
      recorded: { handoff: { status: "ready-for-review" } }
    });
  });

  it("fails closed with HTTP 409 model-output-invalid when a bound corpus returns zero passages and the model emits an unquoted candidate", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-cf-test-key");
    const fixture = await createColdStartContradictionFixture({
      includeWithheldDocs: false,
      emptyCorpusPassages: true
    });

    const unquotedReply = validContradictionReply(fixture.evidenceHashes, fixture.passageIdByEvidence, {
      passageCitations: []
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(unquotedReply) } }],
      usage: { prompt_tokens: 200, completion_tokens: 120 }
    }), { status: 200 })));

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: "run_cf_empty_bound_corpus_001",
          runType: "contradiction-finder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(response?.status, response?.body).toBe(409);
    expect(JSON.parse(response!.body)).toMatchObject({
      ok: false,
      diagnostic: {
        category: "model-output-invalid",
        allowedRepairActions: ["inspect-model-output"]
      }
    });
    const failedEmptyEvents = (await fixture.handle.ledger.readAll()).filter(
      (event): event is KnowledgeEventOf<"agent.specialist-run.failed"> =>
        event.type === "agent.specialist-run.failed" && event.payload.runId === "run_cf_empty_bound_corpus_001"
    );
    expect(failedEmptyEvents).toHaveLength(1);
    expect(failedEmptyEvents[0]!.payload.retryable).toBe(false);
  });

  it("accepts verbatim source quotes describing external requests sent on conflicting dates on pass 1", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-cf-test-key");
    const quoteA = "The public records request was sent on March 2 by the county clerk.";
    const quoteB = "The public records request was sent on March 18 according to the dispatch log.";
    const fixture = await createColdStartContradictionFixture({
      includeWithheldDocs: false,
      contractText: `Detention contract filing note: ${quoteA}`,
      auditMemoText: `County audit reconciliation memo: ${quoteB}`
    });

    const reply = validContradictionReply(fixture.evidenceHashes, fixture.passageIdByEvidence, {
      category: "timeline-conflict",
      rationale: "The contract filing note states a March 2 date whereas the audit memo states a March 18 date.",
      passageCitations: [
        { passageId: fixture.passageIdByEvidence.get("ev_contract_01")!, quote: quoteA },
        { passageId: fixture.passageIdByEvidence.get("ev_audit_02")!, quote: quoteB }
      ]
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
      usage: { prompt_tokens: 240, completion_tokens: 180 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: "run_cf_verbatim_sent_quote_001",
          runType: "contradiction-finder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(response?.status, response?.body).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(response!.body)).toMatchObject({
      recorded: { handoff: { status: "ready-for-review" } }
    });
  });

  it("withholds a previously stored contradiction rationale from a later cloud planner prompt after a cited document is quarantined", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-cf-test-key");
    const fixture = await createColdStartContradictionFixture({ includeWithheldDocs: false });
    const investigationId = "inv_cf_post_quarantine_001";
    const rationaleSentinel = "RATIONALE_SENTINEL_CONTRACT_RATE_8250_VS_11400";

    const cfReply = validContradictionReply(fixture.evidenceHashes, fixture.passageIdByEvidence, {
      rationale: `${rationaleSentinel}: IGSA-24-0991 lists $82.50 per bed while County Audit Memo 2025-Q2 lists $114.00 per bed.`
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(cfReply) } }],
      usage: { prompt_tokens: 240, completion_tokens: 180 }
    }), { status: 200 })));

    const cfResponse = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: "run_cf_before_quarantine_001",
          runType: "contradiction-finder",
          investigationId,
          evidenceIds: ["ev_contract_01", "ev_audit_02"]
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(cfResponse?.status, cfResponse?.body).toBe(200);

    const governance = new GovernanceService({ ledger: fixture.handle.ledger, actor: fixture.operator });
    await governance.quarantineEvidence({
      evidenceId: "ev_contract_01",
      quarantineId: "quarantine_post_cf_01",
      quarantinedBy: fixture.operator.id,
      reason: "Post-review quarantine of contract document.",
      lockLevel: "workflow"
    });
    await fixture.rebuildGraph();
    fixture.advanceClock(360_000);

    const plannerTaskId = "task_planner_after_quarantine";
    const plannerTask = await fixture.setupRuntime.createTask({
      taskId: plannerTaskId,
      title: "Plan follow-up review after contract quarantine",
      requestedBy: fixture.operator.id,
      priority: "normal",
      sourceEventIds: fixture.sourceEventIds,
      inputArtifactHashes: [
        fixture.evidenceHashes.get("ev_contract_01")!,
        fixture.evidenceHashes.get("ev_audit_02")!
      ]
    });
    expect(plannerTask.ok).toBe(true);
    await fixture.rebuildGraph();

    let plannerWireBody = "";
    vi.stubGlobal("fetch", vi.fn(async (_url?: unknown, init?: { body?: unknown }) => {
      plannerWireBody = String(init?.body ?? "");
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              planSummary: "Review unquarantined County Audit Memo 2025-Q2 for billing variance.",
              objectiveRefs: ["ev_audit_02"],
              gapIds: ["gap_post_quarantine_01"],
              prioritizedGaps: [{
                gapId: "gap_post_quarantine_01",
                priority: "high",
                linkedEvidenceRefs: ["ev_audit_02"],
                timelineRefs: [],
                contradictionRefs: [],
                rationale: "County Audit Memo 2025-Q2 lists $114.00 per bed effective 2025-03-01.",
                dependencyRefs: []
              }],
              taskCandidates: [],
              prrDrafts: [],
              safeNextSteps: ["Review unquarantined County Audit Memo 2025-Q2."],
              researchActions: [],
              contentHashRefs: [fixture.evidenceHashes.get("ev_audit_02")!],
              claims: [{
                claimId: "claim_post_quarantine_001",
                statement: "County Audit Memo 2025-Q2 states Harbor Transport billed $114.00 per bed.",
                passageId: fixture.passageIdByEvidence.get("ev_audit_02")!,
                quote: "billed $114.00 per bed effective 2025-03-01"
              }]
            })
          }
        }],
        usage: { prompt_tokens: 240, completion_tokens: 140 }
      }), { status: 200 });
    }));

    const plannerResponse = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${plannerTaskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: "run_planner_after_quarantine_001",
          runType: "investigation-planner",
          investigationId
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(plannerResponse?.status, plannerResponse?.body).toBe(200);
    expect(plannerWireBody).not.toContain(rationaleSentinel);
    expect(plannerWireBody).not.toContain("guaranteed daily base rate of $82.50");
    expect(plannerWireBody).toContain("withheld from model input by governance");
  });
});
