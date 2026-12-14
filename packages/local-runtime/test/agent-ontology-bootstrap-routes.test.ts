import { createAuthenticatedTestHandler as createLocalRuntimeHttpHandler } from "./support/authenticated-handler.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initializingResidentIdentityLifecycle } from "../../agent/src/index.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import type { AppendableKnowledgeEvent, KnowledgeEvent } from "../../ontology/src/contracts.js";
import { goldenOntologyWorkspaceEvents } from "../../ontology/test/fixtures/golden-ontology-workspace.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { resolveLocalRuntimeConfig, type ResolvedLocalRuntimeConfig } from "../src/config.js";
import { type LocalRuntimeHttpHandler } from "../src/http-handler.js";

let cwd: string;
let sourceRoot: string;
let workspaceRoot: string;
let handler: LocalRuntimeHttpHandler | undefined;
let config: ResolvedLocalRuntimeConfig;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "cestus-bootstrap-route-"));
  sourceRoot = mkdtempSync(join(tmpdir(), "cestus-bootstrap-source-"));
  workspaceRoot = join(cwd, "workspace");
  createPortableWorkspace({
    rootDir: workspaceRoot,
    workspaceId: "ws_bootstrap_route",
    label: "Bootstrap route workspace",
    createdAt: "2026-07-08T16:00:00.000Z",
    createdBy: "agent-ontology-bootstrap-route-test"
  });
  config = resolveLocalRuntimeConfig({
    cwd,
    env: {
      CESTUS_LOCAL_STORAGE: "portable-workspace",
      CESTUS_WORKSPACE_ROOT: workspaceRoot
    }
  });
});

afterEach(() => {
  handler?.close();
  handler = undefined;
  rmSync(cwd, { recursive: true, force: true });
  rmSync(sourceRoot, { recursive: true, force: true });
});

describe("ontology-bootstrap agent routes", () => {
  it("rejects a new bootstrap launch without appending anything", async () => {
    handler = createLocalRuntimeHttpHandler({
      config,
      actor: { id: "actor_route_owner", kind: "human", label: "Route Owner" },
      residentIdentityBootstrapForTest: async ({ workspaceId }) => initializingResidentIdentityLifecycle(workspaceId)
    });
    const before = await eventTypes(config);
    const response = await handler(ontologyBootstrapLaunchRequest("task_retired", "run_retired"));
    expect(response.status).toBe(410);
    expect(JSON.parse(response.body)).not.toHaveProperty("reviewBundleHash");
    expect(await eventTypes(config)).toEqual(before);
  });

  it("does not expose historical assertions whose source ingestion has invalid stream provenance", async () => {
    await appendFixtureEvents(config, goldenOntologyWorkspaceEvents.map(event => event.type === "evidence.ingested" ? { ...event, streamId: `invalid_${event.id}` } : event));
    handler = createLocalRuntimeHttpHandler({ config, actor: { id: "actor_route_owner", kind: "human", label: "Route Owner" }, now: () => "2026-07-08T16:00:00.000Z" });
    const response = await handler({ method: "GET", url: "/api/ontology/workspace" });
    const body = JSON.parse(response.body);
    expect(body.entities).toEqual([]);
    expect(body.relationships).toEqual([]);
    expect(response.body).not.toContain("Example Agency");
  });
  it("reads deterministic ontology relationship provenance from the mounted ledger", async () => {
    await appendFixtureEvents(config, goldenOntologyWorkspaceEvents);
    handler = createLocalRuntimeHttpHandler({
      config,
      actor: { id: "actor_route_owner", kind: "human", label: "Route Owner" },
      now: () => "2026-07-08T16:00:00.000Z"
    });
    await handler({ method: "GET", url: "/api/agent/status" });

    const first = await handler({ method: "GET", url: "/api/ontology/workspace" });
    const replayed = await handler({ method: "GET", url: "/api/ontology/workspace" });
    const body = JSON.parse(first.body);

    expect(first.status).toBe(200);
    expect(JSON.parse(replayed.body)).toEqual(body);
    expect(body).toMatchObject({
      schemaVersion: "ontology-workspace.v1",
      status: "ready",
      relationships: [{
        relationshipId: "rel_agency_signed_contract",
        relationshipType: "signed",
        reviewState: "accepted",
        supportingAssertionIds: ["as_contract_party"],
        contradictingAssertionIds: ["as_contract_dispute"],
        evidenceIds: ["ev_contract_pdf"],
        packVersions: [
          { name: "core", version: "0.1.0" },
          { name: "public-records", version: "1.2.0" }
        ]
      }]
    });
    expect(body.assertions).toContainEqual(expect.objectContaining({
      assertionId: "as_contract_dispute",
      reviewState: "proposed"
    }));
    expect(body.relationships.map((relationship: { readonly relationshipId: string }) => relationship.relationshipId))
      .not.toContain("as_contract_dispute");
    expect(first.body).not.toContain("file:///fixtures");
    expect(first.body).not.toContain("contentHash");
  });

  it("returns a repairable fail-closed DTO while the ontology projection is lagging", async () => {
    const laggingCheckpoint: KnowledgeEvent = {
      id: "evt_route_ontology_checkpoint",
      type: "projection.checkpointed",
      version: 1,
      streamId: "projection_ontology_graph",
      sequence: 1,
      context: {
        actor: { id: "actor_system", kind: "system", label: "Projection worker" },
        occurredAt: "2026-07-08T16:00:00.000Z",
        correlationId: "corr_route_ontology_checkpoint",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        projectionName: "ontology-graph",
        highWaterMark: 0,
        status: "rebuilding"
      }
    };
    await appendFixtureEvents(config, [...goldenOntologyWorkspaceEvents, laggingCheckpoint]);
    handler = createLocalRuntimeHttpHandler({
      config,
      actor: { id: "actor_route_owner", kind: "human", label: "Route Owner" }
    });

    const response = await handler({ method: "GET", url: "/api/ontology/workspace" });
    const body = JSON.parse(response.body);

    expect(response.status).toBe(200);
    expect(body.status).toBe("degraded");
    expect(body.relationships).toEqual([]);
    expect(body.diagnostics).toContainEqual(expect.objectContaining({
      code: "projection-lag",
      repairActions: expect.arrayContaining([expect.stringMatching(/rebuild/i)])
    }));
  });

  it("reports an unknown stored event without exposing or inventing graph state", async () => {
    const ledger = new SQLiteEventLedger(config.storage.sqlitePath);
    ledger.close();
    const database = new DatabaseSync(config.storage.sqlitePath);
    try {
      database.prepare(`
        INSERT INTO ontology_events (id, type, version, stream_id, stream_sequence, context_json, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        "evt_unknown_ontology_route",
        "ontology.unknown",
        1,
        "ontology_unknown_route",
        1,
        JSON.stringify({
          actor: { id: "actor_system", kind: "system", label: "Projection worker" },
          occurredAt: "2026-07-08T16:00:00.000Z",
          correlationId: "corr_unknown_ontology_route",
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0" }
        }),
        JSON.stringify({ privateRawValue: "must not cross the route" })
      );
    } finally {
      database.close();
    }
    handler = createLocalRuntimeHttpHandler({
      config,
      actor: { id: "actor_route_owner", kind: "human", label: "Route Owner" }
    });

    const response = await handler({ method: "GET", url: "/api/ontology/workspace" });
    const body = JSON.parse(response.body);

    expect(response.status).toBe(503);
    expect(body.status).toBe("degraded");
    expect(body.entities).toEqual([]);
    expect(body.relationships).toEqual([]);
    expect(body.diagnostics).toContainEqual(expect.objectContaining({ code: "unknown-event" }));
    expect(response.body).not.toContain("privateRawValue");
  });

  it("replays a historical bootstrap run and leaves its stored artifact readable after restart", async () => {
    const runId = "run_ontology_bootstrap_route";
    const completedAt = "2026-07-08T16:00:00.000Z";
    const actor = { id: "actor_route_owner", kind: "human" as const, label: "Route Owner" };
    const context = { actor, occurredAt: completedAt, correlationId: "corr_bootstrap_history",
      coreVersion: "0.1.0", packVersions: { core: "0.1.0" } };
    const material = new FileBlobStore(join(workspaceRoot, "derivatives", "specialist-handoff-material"));
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: "historical-bootstrap-fixture", summary: "Stored bootstrap output" }));
    const artifact = await material.put(bytes);
    const ledger = new SQLiteEventLedger(config.storage.sqlitePath);
    try {
      const started = await ledger.append({ type: "agent.specialist-run.started", version: 1, streamId: `agent_run_${runId}`, context,
        payload: { runId, residentAgentId: "agent_default", runType: "ontology-bootstrap", startedBy: actor.id, workspaceId: "ws_bootstrap_route" } });
      await ledger.append({ type: "agent.specialist-run.completed", version: 1, streamId: started.streamId,
        context: { ...context, causationId: started.id }, payload: { runId, completedAt, outputArtifactHashes: [artifact.contentHash] } });
    } finally {
      ledger.close();
    }

    handler = createLocalRuntimeHttpHandler({ config, actor });
    const request = { method: "GET", url: `/api/agent/specialists/ontology-bootstrap/runs/${runId}` };
    const first = await handler(request);
    expect(first.status).toBe(200);
    await handler.close();

    handler = createLocalRuntimeHttpHandler({ config, actor });
    const eventsBeforeRead = await eventTypes(config);
    const read = await handler(request);
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body)).toMatchObject({
      schemaVersion: "agent-ontology-bootstrap-route.v1", runId, runState: "completed",
      reviewBundleHash: artifact.contentHash, outputArtifactHashes: [artifact.contentHash]
    });
    expect(await material.get(artifact.contentHash)).toEqual(bytes);
    expect(await eventTypes(config)).toEqual(eventsBeforeRead);
  });
});

async function eventTypes(runtimeConfig: ResolvedLocalRuntimeConfig): Promise<readonly string[]> {
  const ledger = new SQLiteEventLedger(runtimeConfig.storage.sqlitePath);
  try {
    return (await ledger.readAll()).map((event) => event.type);
  } finally {
    ledger.close();
  }
}

async function appendFixtureEvents(
  runtimeConfig: ResolvedLocalRuntimeConfig,
  events: readonly KnowledgeEvent[]
): Promise<void> {
  const ledger = new SQLiteEventLedger(runtimeConfig.storage.sqlitePath);
  const remappedEventIds = new Map<string, string>();
  try {
    for (const event of events) {
      const causationId = event.context.causationId === undefined
        ? undefined
        : remappedEventIds.get(event.context.causationId);
      const appendable = {
        type: event.type,
        version: event.version,
        streamId: event.streamId,
        context: {
          ...event.context,
          ...(causationId === undefined ? { causationId: undefined } : { causationId })
        },
        payload: event.payload
      } as AppendableKnowledgeEvent;
      const appended = await ledger.append(appendable);
      remappedEventIds.set(event.id, appended.id);
    }
  } finally {
    ledger.close();
  }
}

function ontologyBootstrapLaunchRequest(taskId: string, runId: string) {
  return {
    method: "POST",
    url: "/api/agent/specialists/ontology-bootstrap/runs",
    body: JSON.stringify({
      taskId,
      runId,
      sourceCollectionId: "src_old_cestus",
      sourceRoot,
      scanBatchId: "scan_old_cestus_001",
      importBatchId: "imp_old_cestus_001",
      selectedCandidateIds: ["legacy_candidate_001"],
      maxCandidatesPerBundle: 50
    })
  };
}
