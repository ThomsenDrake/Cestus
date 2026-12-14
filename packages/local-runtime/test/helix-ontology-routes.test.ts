import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HelixClient,
  HttpHelixGraphTransport,
  InMemoryHelixGraphTransport,
  WATERMARK_NODE_LABEL
} from "../../helix-contrib/src/index.js";
import { createPortableIngestionMountResolver } from "../../ingestion/src/portable-mount.js";
import { createIngestionRuntime } from "../../ingestion/src/runtime.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { rebuildHelixFromLedger, syncLedgerToHelix } from "../../ontology/src/helix-adapter.js";
import { KnowledgeService } from "../../ontology/src/knowledge-service.js";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { runNodeWorkspaceOperation } from "../../workspace-ops/src/node-runner.js";
import {
  createHelixProjectionBuilder,
  rebuildProjection,
  type ProjectionArtifactFileSystem
} from "../../workspace-ops/src/projection-rebuild.js";
import { createProvisionalWorkspaceLayout } from "../../workspace-ops/src/layout.js";
import { resolveLocalRuntimeConfig } from "../src/config.js";
import { createLocalRuntimeHttpHandler, type LocalRuntimeHttpHandler } from "../src/http-handler.js";
import { startLocalRuntimeServer, type LocalRuntimeServerHandle } from "../src/server.js";

const tempDirs: string[] = [];
let activeServer: LocalRuntimeServerHandle | undefined;
let activeHandler: LocalRuntimeHttpHandler | undefined;

afterEach(async () => {
  await activeServer?.close();
  activeServer = undefined;
  await activeHandler?.close();
  activeHandler = undefined;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTestWorkspace(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const rootDir = join(dir, "workspace");
  createPortableWorkspace({
    rootDir,
    workspaceId: "ws_helix_m2",
    label: "Milestone 2 Synthetic Workspace",
    createdBy: "test",
    createdAt: "2026-11-28T00:00:00.000Z"
  });
  new SQLiteEventLedger(join(rootDir, "ledger", "ontology.sqlite")).close();
  const sourceRoot = join(dir, "source");
  mkdirSync(sourceRoot);
  const sampleText = "Synthetic agency production record: Facility A transferred 12 detainees on 2026-03-14.\n";
  writeFileSync(join(sourceRoot, "production-001.txt"), sampleText, "utf8");
  return { dir, rootDir, sourceRoot, sampleText };
}

describe("Helix-backed ontology HTTP routes (Milestone 2)", () => {
  it("fails closed with 503 when neither Helix nor a test reader is configured", async () => {
    const { dir, rootDir } = createTestWorkspace("cestus-helix-unconfigured-");
    const config = resolveLocalRuntimeConfig({
      cwd: dir,
      env: {
        CESTUS_LOCAL_STORAGE: "portable-workspace",
        CESTUS_WORKSPACE_ROOT: rootDir,
        CESTUS_LOCAL_AUTH_TOKEN: "synthetic-token"
      }
    });
    activeHandler = createLocalRuntimeHttpHandler({
      config,
      actor: { id: "operator_m2", kind: "human", label: "M2 Investigator" }
    });

    const response = await activeHandler({
      method: "GET",
      url: "/api/ontology/workspace",
      headers: { authorization: "Bearer synthetic-token" }
    });
    expect(response.status).toBe(503);
    const body = JSON.parse(response.body);
    expect(body.status).toBe("degraded");
    expect(body.diagnostics[0].code).toBe("ledger-unavailable");
    for (const url of ["/api/ontology/knowledge", "/api/investigation"]) {
      const unavailable = await activeHandler({
        method: "GET", url, headers: { authorization: "Bearer synthetic-token" }
      });
      expect(unavailable.status).toBe(503);
      expect(JSON.parse(unavailable.body)).toEqual(expect.objectContaining({ message: "Helix projection is not configured." }));
    }
  });

  it("refuses a projection sync while another process holds the workspace projection lock", async () => {
    const { dir, rootDir } = createTestWorkspace("cestus-helix-sync-lock-");
    const transport = new InMemoryHelixGraphTransport();
    const watermarkRead = vi.spyOn(transport, "findNodesByLabel");
    activeHandler = createLocalRuntimeHttpHandler({
      config: resolveLocalRuntimeConfig({
        cwd: dir,
        env: {
          CESTUS_LOCAL_STORAGE: "portable-workspace",
          CESTUS_WORKSPACE_ROOT: rootDir,
          CESTUS_LOCAL_AUTH_TOKEN: "synthetic-token",
          CESTUS_HELIX_URL: "http://127.0.0.1:6969"
        }
      }),
      actor: { id: "operator_m2", kind: "human", label: "M2 Investigator" },
      helixTransportForTest: transport
    });
    const lockDir = join(rootDir, "projections", ".helix-rebuild.lock");
    mkdirSync(lockDir);
    const sync = () => activeHandler!({
      method: "POST",
      url: "/api/ontology/sync",
      headers: { authorization: "Bearer synthetic-token" }
    });

    const blocked = await sync();
    expect(JSON.parse(blocked.body)).toMatchObject({
      helixSync: { ok: false, stale: true, message: expect.stringContaining("Another Helix projection write") }
    });
    expect(watermarkRead).not.toHaveBeenCalled();
    rmSync(lockDir, { recursive: true });
    expect(JSON.parse((await sync()).body)).toMatchObject({ helixSync: { ok: true, stale: false } });
  });

  it("ingests a document into Helix, serves it from /api/ontology/workspace, fails closed when Helix stops, and rebuilds identically", async () => {
    const { dir, rootDir, sourceRoot, sampleText } = createTestWorkspace("cestus-helix-route-");
    let duringGraphRead: (() => Promise<void>) | undefined;
    let hideCitations = false;
    const transport = new class extends InMemoryHelixGraphTransport {
      override async findEdgesByLabel(databaseName: string, edgeLabel: string) {
        if (edgeLabel === "CITES" && hideCitations) return [];
        if (edgeLabel === "CITES" && duringGraphRead) {
          const change = duringGraphRead;
          duringGraphRead = undefined;
          await change();
        }
        return super.findEdgesByLabel(databaseName, edgeLabel);
      }
    }();
    const base = resolveLocalRuntimeConfig({
      cwd: dir,
      env: {
        CESTUS_LOCAL_STORAGE: "portable-workspace",
        CESTUS_WORKSPACE_ROOT: rootDir,
        CESTUS_LOCAL_AUTH_TOKEN: "synthetic-token",
        CESTUS_HELIX_URL: "http://127.0.0.1:6969",
        CESTUS_HELIX_PRIMARY_READS: "0"
      }
    });
    activeServer = await startLocalRuntimeServer({
      config: {
        ...base,
        operator: { id: "operator_m2", kind: "human", label: "M2 Investigator" },
        http: { ...base.http, port: 0 }
      },
      helixTransportForTest: transport
    });
    const address = activeServer.server.address();
    if (!address || typeof address === "string") throw new Error("No server address");
    const origin = `http://127.0.0.1:${address.port}`;

    async function api(path: string, body?: unknown, expectedStatus = 200) {
      const response = await fetch(origin + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: "Bearer synthetic-token",
          "content-type": "application/json"
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const json = await response.json();
      expect(response.status, JSON.stringify(json)).toBe(expectedStatus);
      return json;
    }

    await api("/api/ingestion/sources", {
      sourceCollectionId: "src_seminole_synth",
      label: "Synthetic Seminole Production",
      rootUri: pathToFileURL(sourceRoot).href,
      sourceRoot
    });
    await api("/api/ingestion/scans/dry-run", {
      sourceCollectionId: "src_seminole_synth",
      scanBatchId: "scan_001"
    });
    await api("/api/ingestion/imports/approve", {
      sourceCollectionId: "src_seminole_synth",
      scanBatchId: "scan_001",
      importBatchId: "imp_001"
    });
    const imported = await api("/api/ingestion/imports/run", {
      sourceCollectionId: "src_seminole_synth",
      scanBatchId: "scan_001",
      importBatchId: "imp_001"
    });
    expect(imported.helixSync).toMatchObject({ ok: true, stale: false });

    const parsed = await api("/api/ingestion/parse/run", {
      sourceCollectionId: "src_seminole_synth"
    });
    expect(parsed.helixSync).toMatchObject({ ok: true, stale: false });

    // Verify ledger + blob store hash match the expected file bytes.
    const expectedHash = `sha256:${createHash("sha256").update(sampleText, "utf8").digest("hex")}`;
    const ledgerPath = join(rootDir, "ledger", "ontology.sqlite");
    const ledger = new SQLiteEventLedger(ledgerPath);
    let ledgerEventsBeforeRebuild;
    try {
      ledgerEventsBeforeRebuild = await ledger.readAll();
    } finally {
      ledger.close();
    }
    const ingestedEvent = ledgerEventsBeforeRebuild.find((event) => event.type === "evidence.ingested");
    expect(ingestedEvent).toBeDefined();
    if (ingestedEvent?.type !== "evidence.ingested") throw new Error("expected evidence.ingested");
    expect(ingestedEvent.payload.contentHash).toBe(expectedHash);

    const blobStore = new FileBlobStore(join(rootDir, "blobs"));
    const blobBytes = await blobStore.get(expectedHash as `sha256:${string}`);
    expect(blobBytes.toString("utf8")).toBe(sampleText);

    // GET /api/ontology/workspace returns the document from Helix.
    const workspaceDto = await api("/api/ontology/workspace");
    expect(workspaceDto.status).toBe("ready");
    expect(workspaceDto.documents).toHaveLength(1);
    expect(workspaceDto.documents[0]).toMatchObject({
      evidenceId: ingestedEvent.payload.evidenceId,
      contentHash: expectedHash,
      extractionStatus: "extracted",
      unextracted: false,
      passageCount: 1,
      sourceCollectionId: "src_seminole_synth",
      importBatchId: "imp_001"
    });
    expect(workspaceDto.documents[0].passages[0]).toMatchObject({
      evidenceId: ingestedEvent.payload.evidenceId,
      contentHash: expectedHash,
      text: sampleText.trim()
    });

    // Stopping Helix makes /api/ontology/workspace fail closed with 503.
    transport.setHealthy(false);
    const downDto = await api("/api/ontology/workspace", undefined, 503);
    expect(downDto.status).toBe("degraded");
    expect(downDto.documents).toBeUndefined();

    // Bring Helix back, drop the database, prove lag fails closed (503), then rebuild.
    transport.setHealthy(true);
    await transport.dropDatabase("ws_helix_m2");
    const lagDto = await api("/api/ontology/workspace", undefined, 503);
    expect(lagDto.status).toBe("degraded");
    expect(lagDto.diagnostics[0].code).toBe("projection-lag");

    // Rebuild via workspace-ops rebuildProjection + createHelixProjectionBuilder.
    const layout = createProvisionalWorkspaceLayout(rootDir);
    const writes: Record<string, string> = {};
    const fakeFs: ProjectionArtifactFileSystem = {
      async exists() { return true; },
      async writeText(path, content) { writes[path] = content; },
      async remove() {},
      async promoteDirectory() {},
      async availableBytes() { return 1_000_000; }
    };
    const rebuildEnvelope = await rebuildProjection({
      layout,
      projectionName: "helix",
      fileSystem: fakeFs,
      eventReader: { async readAll() { return ledgerEventsBeforeRebuild; } },
      builder: createHelixProjectionBuilder({
        projectionName: "helix",
        databaseName: "ws_helix_m2",
        transport,
        blobStore,
        derivativeStore: new FileBlobStore(join(rootDir, "derivatives"))
      }),
      rebuildId: "rb_test_001"
    });
    expect(rebuildEnvelope.status).toBe("ready");

    // After rebuild, /api/ontology/workspace serves the exact same evidenceId + contentHash.
    const afterRebuildDto = await api("/api/ontology/workspace");
    expect(afterRebuildDto.documents).toHaveLength(1);
    expect(afterRebuildDto.documents[0]).toMatchObject({
      evidenceId: ingestedEvent.payload.evidenceId,
      contentHash: expectedHash,
      passageCount: 1
    });

    // SQLite ledger event count is unchanged by rebuild.
    const ledgerAfter = new SQLiteEventLedger(ledgerPath);
    try {
      expect((await ledgerAfter.readAll()).length).toBe(ledgerEventsBeforeRebuild.length);
    } finally {
      ledgerAfter.close();
    }

    const knowledge = await api("/api/ontology/knowledge");
    const decision = { decisionId: "create_during_outage", expectedRevision: knowledge.revision,
      action: "createCase", caseId: "case_synthetic", title: "Synthetic case", question: "What happened?",
      scope: "Synthetic production", notes: "" };
    transport.setHealthy(false);
    const committed = await api("/api/ontology/commands", decision);
    expect(committed).toMatchObject({ events: expect.arrayContaining([expect.objectContaining({ type: "investigation.created" })]),
      helixSync: { ok: false, stale: true } });
    await api("/api/ontology/knowledge", undefined, 503);
    await api("/api/investigation", undefined, 503);
    transport.setHealthy(true);
    await api("/api/ontology/knowledge", undefined, 503);
    expect(await api("/api/ontology/sync", {})).toMatchObject({ helixSync: { ok: true, stale: false } });
    const restored = await api("/api/ontology/knowledge");
    expect(restored.revision).toBe(knowledge.revision + committed.events.length);
    expect(restored.cases).toEqual([expect.objectContaining({ caseId: "case_synthetic" })]);
    expect((await api("/api/ontology/commands", decision)).events).toEqual(committed.events);
    expect((await api("/api/ontology/knowledge")).revision).toBe(restored.revision);

    const secondScan = await api("/api/ingestion/scans/dry-run", {
      sourceCollectionId: "src_seminole_synth", scanBatchId: "scan_m2_retry"
    });
    const afterScan = await fetch(origin + "/api/ontology/knowledge", {
      headers: { authorization: "Bearer synthetic-token" }
    });
    expect(afterScan.status).toBe(200);
    expect(secondScan.helixSync).toMatchObject({ ok: true, stale: false });
    const draft = await api("/api/requests/drafts", {
      jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
      agency: { name: "Synthetic Clerk" }, requester: { name: "Synthetic Investigator" },
      requestText: "Synthetic facility records"
    });
    const afterDraft = await fetch(origin + "/api/investigation", {
      headers: { authorization: "Bearer synthetic-token" }
    });
    expect(afterDraft.status).toBe(200);
    expect(draft).toMatchObject({ ok: true, helixSync: { ok: true, stale: false } });
    expect(await api("/api/agent/tasks", { taskId: "task_helix_sync", title: "Review synthetic case" }))
      .toMatchObject({ ok: true, helixSync: { ok: true, stale: false } });
    const afterNonGraphWrites = await api("/api/ontology/knowledge");

    const { citations } = await api(`/api/evidence/${ingestedEvent.payload.evidenceId}/content`);
    const proposal = { assertionId: "as_facility", workspaceId: "ws_helix_m2", kind: "entity",
      predicate: "name", value: { type: "string", value: "Facility A" }, entityType: "organization",
      mentionId: "mention_facility", evidence: citations, schemaId: "investigation.v1", provenance: { kind: "manual" } };
    expect(await api("/api/ontology/commands", { decisionId: "propose_facility", expectedRevision: afterNonGraphWrites.revision,
      action: "propose", proposals: [proposal] })).toMatchObject({ helixSync: { ok: true } });
    const queue = await api("/api/ontology/knowledge");
    const readTail = vi.spyOn(SQLiteEventLedger.prototype, "readTail");
    const readAll = vi.spyOn(SQLiteEventLedger.prototype, "readAll");
    expect(await api("/api/ontology/commands", { decisionId: "accept_facility", expectedRevision: queue.revision,
      action: "review", reviews: [{ assertionId: proposal.assertionId, proposalEventId: queue.proposals[0].proposalEventId,
        action: "accept", rationale: "Verified literal facility name.", entityId: "ent_facility" }]
    })).toMatchObject({ helixSync: { ok: true } });
    expect(readTail).toHaveBeenCalledWith(queue.revision, expect.any(Object));
    const tails: Awaited<ReturnType<SQLiteEventLedger["readTail"]>>[] =
      await Promise.all(readTail.mock.results.map(result => result.value));
    expect(tails.some(tail => tail.events.some(event => event.type === "knowledge.reviewed"))).toBe(true);
    expect(readAll).not.toHaveBeenCalled();
    readAll.mockRestore();
    readTail.mockRestore();
    const fullAuthorityRead = vi.spyOn(KnowledgeService.prototype, "read");
    const accepted = await api("/api/ontology/knowledge");
    await api("/api/investigation");
    expect(fullAuthorityRead).not.toHaveBeenCalled();
    fullAuthorityRead.mockRestore();
    expect(accepted.proposals).toEqual([expect.objectContaining({ reviewState: "accepted" })]);
    expect(accepted.entities).toEqual([expect.objectContaining({ entityId: "ent_facility" })]);
    hideCitations = true;
    expect((await api("/api/ontology/knowledge")).proposals).toEqual([]);
    hideCitations = false;

    expect(await api("/api/ontology/commands", { decisionId: "include_facility", expectedRevision: accepted.revision,
      action: "membership", caseId: "case_synthetic", targetKind: "knowledge", targetId: "as_facility", included: true
    })).toMatchObject({ helixSync: { ok: true } });
    expect((await api("/api/investigation")).eligibleCases).toEqual([]);
    await api("/api/evidence/initial-classification", { evidenceRef: ingestedEvent.payload.evidenceId,
      tag: "public_safe", rationale: "Synthetic source is public safe." }, 201);
    const eligible = await api("/api/investigation");
    expect(eligible.eligibleCases).toEqual([{ caseId: "case_synthetic", title: "Synthetic case" }]);
    expect(await api("/api/investigation/records", { decisionId: "synthetic_note", expectedRevision: eligible.revision,
      record: { recordId: "note_synthetic", kind: "note", status: "saved", title: "Synthetic note", body: "Review the facility.",
        caseIds: ["case_synthetic"], supporting: ["as_facility"], contradicting: [], citations }
    })).toMatchObject({ ok: true, helixSync: { ok: true, stale: false } });

    const originalEvidenceId = ingestedEvent.payload.evidenceId;
    await api("/api/evidence/governance-reviews", { evidenceRef: originalEvidenceId,
      tag: "public_safe", action: "remove", rationale: "Original name is local-only." }, 201);
    const aliasRoot = join(dir, "alias");
    mkdirSync(aliasRoot);
    writeFileSync(join(aliasRoot, "alias.txt"), "Facility Alpha is another name for the facility.\n", "utf8");
    const aliasBatch = { sourceCollectionId: "src_alias", scanBatchId: "scan_alias" };
    await api("/api/ingestion/sources", { sourceCollectionId: aliasBatch.sourceCollectionId,
      label: "Synthetic alias production", rootUri: pathToFileURL(aliasRoot).href, sourceRoot: aliasRoot });
    await api("/api/ingestion/scans/dry-run", aliasBatch);
    const aliasImport = { ...aliasBatch, importBatchId: "imp_alias" };
    await api("/api/ingestion/imports/approve", aliasImport);
    await api("/api/ingestion/imports/run", aliasImport);
    await api("/api/ingestion/parse/run", { sourceCollectionId: aliasBatch.sourceCollectionId });
    const aliasEvidenceId = (await api("/api/ontology/workspace")).documents
      .find((doc: { evidenceId: string }) => doc.evidenceId !== originalEvidenceId).evidenceId;
    const aliasCitations = (await api(`/api/evidence/${aliasEvidenceId}/content`)).citations;
    const alias = { ...proposal, assertionId: "as_facility_alias", mentionId: "mention_facility_alias",
      value: { type: "string", value: "Facility Alpha" }, evidence: aliasCitations };
    const command = async (decision: Record<string, unknown>) => api("/api/ontology/commands",
      { expectedRevision: (await api("/api/ontology/knowledge")).revision, ...decision });
    await command({ decisionId: "propose_alias", action: "propose", proposals: [alias] });
    const aliasProposal = (await api("/api/ontology/knowledge")).proposals
      .find((item: { assertionId: string }) => item.assertionId === alias.assertionId);
    await command({ decisionId: "accept_alias", action: "review",
      reviews: [{ assertionId: alias.assertionId, proposalEventId: aliasProposal.proposalEventId,
        action: "accept", rationale: "Reviewed alternate name.", entityId: "ent_facility" }]
    });
    const aliasLedger = new SQLiteEventLedger(ledgerPath);
    try {
      await rebuildHelixFromLedger({ transport, databaseName: "ws_helix_m2", events: await aliasLedger.readAll(),
        blobStore, derivativeStore: new FileBlobStore(join(rootDir, "derivatives")) });
    } finally {
      aliasLedger.close();
    }
    await command({ decisionId: "include_alias", action: "membership", caseId: "case_synthetic",
      targetKind: "knowledge", targetId: alias.assertionId, included: true });
    await api("/api/evidence/initial-classification", { evidenceRef: aliasEvidenceId,
      tag: "public_safe", rationale: "The synthetic alias is transferable." }, 201);
    expect((await api("/api/ontology/knowledge")).entities).toEqual([
      expect.objectContaining({ entityId: "ent_facility", canonicalLabel: "Facility A" })
    ]);
    expect((await api("/api/investigation")).context?.entities).toEqual([
      { entityId: "ent_facility", canonicalLabel: "Facility Alpha", entityType: "organization" }
    ]);
    expect((await api("/api/investigation")).records).toContainEqual(expect.objectContaining({
      recordId: "note_synthetic", supporting: ["as_facility"], staleAssertionIds: []
    }));
    await api("/api/evidence/governance-reviews", { evidenceRef: originalEvidenceId,
      tag: "public_safe", action: "add", rationale: "Restore the synthetic original transfer review." }, 201);
    await api("/api/evidence/governance-reviews", { evidenceRef: aliasEvidenceId,
      tag: "credential_risk", action: "add", rationale: "Revoke access to the synthetic alias." }, 201);

    duringGraphRead = async () => {
      await api("/api/evidence/governance-reviews", { evidenceRef: ingestedEvent.payload.evidenceId,
        tag: "credential_risk", action: "add", rationale: "Synthetic transfer revocation." }, 201);
    };
    await api("/api/investigation", undefined, 503);
    expect((await api("/api/investigation")).eligibleCases).toEqual([]);
    expect((await api("/api/ontology/knowledge")).proposals).toEqual([]);

    const current = await api("/api/ontology/knowledge");
    const currentInvestigation = await api("/api/investigation");
    await transport.dropDatabase("ws_helix_m2");
    await transport.insertNode("ws_helix_m2", WATERMARK_NODE_LABEL, "watermark:foreign",
      { revision: current.revision, lastAuthorityId: "evt_foreign", logDigest: `sha256:${"f".repeat(64)}` });
    await api("/api/ontology/knowledge", undefined, 503);
    await api("/api/investigation", undefined, 503);
    const canonical = new SQLiteEventLedger(ledgerPath);
    try {
      await rebuildHelixFromLedger({ transport, databaseName: "ws_helix_m2", events: await canonical.readAll(),
        blobStore, derivativeStore: new FileBlobStore(join(rootDir, "derivatives")) });
    } finally {
      canonical.close();
    }
    expect(await api("/api/ontology/knowledge")).toEqual(current);
    expect(await api("/api/investigation")).toEqual(currentInvestigation);
  });

  it("syncs a second import into an existing source and an append-only source label update with zero lag", async () => {
    const { dir, rootDir, sourceRoot } = createTestWorkspace("cestus-helix-second-import-");
    const transport = new InMemoryHelixGraphTransport();
    const base = resolveLocalRuntimeConfig({
      cwd: dir,
      env: {
        CESTUS_LOCAL_STORAGE: "portable-workspace",
        CESTUS_WORKSPACE_ROOT: rootDir,
        CESTUS_LOCAL_AUTH_TOKEN: "synthetic-token"
      }
    });
    activeServer = await startLocalRuntimeServer({
      config: {
        ...base,
        operator: { id: "operator_m2", kind: "human", label: "M2 Investigator" },
        http: { ...base.http, port: 0 }
      },
      helixTransportForTest: transport
    });
    const address = activeServer.server.address();
    if (!address || typeof address === "string") throw new Error("No server address");
    const origin = `http://127.0.0.1:${address.port}`;

    async function api(path: string, body?: unknown, expectedStatus = 200) {
      const response = await fetch(origin + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: "Bearer synthetic-token",
          "content-type": "application/json"
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const json = await response.json();
      expect(response.status, JSON.stringify(json)).toBe(expectedStatus);
      return json;
    }

    await api("/api/ingestion/sources", {
      sourceCollectionId: "src_osceola_county",
      label: "Osceola County",
      producer: { agencyId: "agency_osceola_county", name: "Osceola County" },
      rootUri: pathToFileURL(sourceRoot).href,
      sourceRoot
    });
    await api("/api/ingestion/scans/dry-run", { sourceCollectionId: "src_osceola_county", scanBatchId: "scan_001" });
    await api("/api/ingestion/imports/approve", { sourceCollectionId: "src_osceola_county", scanBatchId: "scan_001", importBatchId: "imp_001" });
    const imp1 = await api("/api/ingestion/imports/run", { sourceCollectionId: "src_osceola_county", scanBatchId: "scan_001", importBatchId: "imp_001" });
    expect(imp1.helixSync).toMatchObject({ ok: true, stale: false });
    const parse1 = await api("/api/ingestion/parse/run", { sourceCollectionId: "src_osceola_county" });
    expect(parse1.helixSync).toMatchObject({ ok: true, stale: false });

    // Add a second document into the SAME source and import incrementally.
    writeFileSync(join(sourceRoot, "production-002.txt"), "Second Osceola production file with distinct bytes.\n", "utf8");
    await api("/api/ingestion/scans/dry-run", { sourceCollectionId: "src_osceola_county", scanBatchId: "scan_002" });
    await api("/api/ingestion/imports/approve", { sourceCollectionId: "src_osceola_county", scanBatchId: "scan_002", importBatchId: "imp_002" });
    const imp2 = await api("/api/ingestion/imports/run", { sourceCollectionId: "src_osceola_county", scanBatchId: "scan_002", importBatchId: "imp_002" });
    expect(imp2.helixSync).toMatchObject({ ok: true, stale: false });
    const parse2 = await api("/api/ingestion/parse/run", { sourceCollectionId: "src_osceola_county" });
    expect(parse2.helixSync).toMatchObject({ ok: true, stale: false });

    const dtoAfterSecond = await api("/api/ontology/workspace");
    expect(dtoAfterSecond.status).toBe("ready");
    expect(dtoAfterSecond.documents).toHaveLength(2);
    expect(dtoAfterSecond.documents.every((doc: { agencyName?: string }) => doc.agencyName === "Osceola County")).toBe(true);

    // Apply append-only label update through ingestion runtime + Helix afterLedgerCommit.
    const mounted = await createPortableIngestionMountResolver().resolve({ workspaceRoot: rootDir });
    if (!mounted.ok) throw new Error("expected portable workspace to mount");
    try {
      const runtime = createIngestionRuntime({
        mountedWorkspace: mounted.workspace,
        actor: { id: "operator_m2", kind: "human", label: "M2 Investigator" },
        afterLedgerCommit: async (workspace) => {
          const synced = await syncLedgerToHelix({
            transport,
            databaseName: "ws_helix_m2",
            events: await workspace.ledger.readAll(),
            blobStore: workspace.blobStore,
            derivativeStore: workspace.derivativeStore
          });
          return {
            ok: true,
            stale: false,
            databaseName: synced.databaseName,
            endpoint: synced.endpoint,
            ledgerEventCount: synced.ledgerEventCount
          };
        }
      });
      const updated = await runtime.updateSource({
        sourceCollectionId: "src_osceola_county",
        label: "Osceola County Sheriff's Office",
        rationale: "Official agency name"
      });
      expect(updated.ok).toBe(true);
      if (updated.ok) {
        expect(updated.review.label).toBe("Osceola County Sheriff's Office");
        expect(updated.helixSync).toMatchObject({ ok: true, stale: false });
      }
    } finally {
      (mounted.workspace as { close?: () => void }).close?.();
    }

    const dtoAfterUpdate = await api("/api/ontology/workspace");
    expect(dtoAfterUpdate.status).toBe("ready");
    expect(dtoAfterUpdate.documents).toHaveLength(2);
    expect(
      dtoAfterUpdate.documents.every(
        (doc: { agencyName?: string }) => doc.agencyName === "Osceola County"
      )
    ).toBe(true);
  });
});

const liveHelixUrl = process.env.HELIX_HTTP_LIVE_TEST_URL;
if (liveHelixUrl && process.env.HELIX_LIVE_TEST_URL) {
  const endpoint = (value: string) => {
    const url = new URL(value);
    return `${url.protocol}//${url.hostname === "localhost" ? "127.0.0.1" : url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
  };
  if (endpoint(liveHelixUrl) === endpoint(process.env.HELIX_LIVE_TEST_URL)) {
    throw new Error("HELIX_HTTP_LIVE_TEST_URL must use a separate Helix server: HTTP rebuilds recreate shared text indexes.");
  }
}

describe.runIf(Boolean(liveHelixUrl))("Milestone 2 live HelixDB end-to-end", () => {
  it("loads a document through HTTP ingest into live HelixDB, reads via /api/ontology/workspace, and rebuilds via workspace-ops", async () => {
    const liveClient = new HelixClient({ url: liveHelixUrl!, timeoutMs: 1_000 });
    await vi.waitFor(async () => {
      expect(await liveClient.healthCheck()).toMatchObject({ ok: true, ready: true });
    }, { timeout: 10_000 });
    const { dir, rootDir, sourceRoot, sampleText } = createTestWorkspace("cestus-helix-live-m2-");
    const dbName = `ws_helix_m2_live_${Date.now()}`;
    const base = resolveLocalRuntimeConfig({
      cwd: dir,
      env: {
        CESTUS_LOCAL_STORAGE: "portable-workspace",
        CESTUS_WORKSPACE_ROOT: rootDir,
        CESTUS_LOCAL_AUTH_TOKEN: "synthetic-live-token",
        CESTUS_HELIX_URL: liveHelixUrl!,
        CESTUS_HELIX_DATABASE: dbName
      }
    });
    activeServer = await startLocalRuntimeServer({
      config: {
        ...base,
        operator: { id: "operator_live", kind: "human", label: "Live M2 Investigator" },
        http: { ...base.http, port: 0 }
      }
    });
    const address = activeServer.server.address();
    if (!address || typeof address === "string") throw new Error("No server address");
    const origin = `http://127.0.0.1:${address.port}`;

    async function api(path: string, body?: unknown, expectedStatus = 200) {
      const response = await fetch(origin + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: "Bearer synthetic-live-token",
          "content-type": "application/json"
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const json = await response.json();
      expect(response.status, JSON.stringify(json)).toBe(expectedStatus);
      return json;
    }

    await api("/api/ingestion/sources", {
      sourceCollectionId: "src_live_001",
      label: "Live Synthetic Agency",
      producer: { agencyId: "agency_live_synthetic", name: "Live Synthetic Agency" },
      rootUri: pathToFileURL(sourceRoot).href,
      sourceRoot
    });
    await api("/api/ingestion/scans/dry-run", {
      sourceCollectionId: "src_live_001",
      scanBatchId: "scan_live_001"
    });
    await api("/api/ingestion/imports/approve", {
      sourceCollectionId: "src_live_001",
      scanBatchId: "scan_live_001",
      importBatchId: "imp_live_001"
    });
    const imported = await api("/api/ingestion/imports/run", {
      sourceCollectionId: "src_live_001",
      scanBatchId: "scan_live_001",
      importBatchId: "imp_live_001"
    });
    expect(imported.helixSync, JSON.stringify(imported.helixSync)).toMatchObject({ ok: true, stale: false });
    const parsed = await api("/api/ingestion/parse/run", {
      sourceCollectionId: "src_live_001"
    });
    expect(parsed.helixSync).toMatchObject({ ok: true, stale: false });

    const expectedHash = `sha256:${createHash("sha256").update(sampleText, "utf8").digest("hex")}`;
    const workspaceBefore = await api("/api/ontology/workspace");
    expect(workspaceBefore.documents).toHaveLength(1);
    const evidenceId = workspaceBefore.documents[0].evidenceId as string;
    expect(workspaceBefore.documents[0].contentHash).toBe(expectedHash);
    expect(workspaceBefore.documents[0].agencyName).toBe("Live Synthetic Agency");

    // Second import into the same source syncs incrementally to live Helix with zero lag.
    writeFileSync(join(sourceRoot, "production-002.txt"), "Live second document in same source.\n", "utf8");
    await api("/api/ingestion/scans/dry-run", { sourceCollectionId: "src_live_001", scanBatchId: "scan_live_002" });
    await api("/api/ingestion/imports/approve", { sourceCollectionId: "src_live_001", scanBatchId: "scan_live_002", importBatchId: "imp_live_002" });
    const imp2 = await api("/api/ingestion/imports/run", { sourceCollectionId: "src_live_001", scanBatchId: "scan_live_002", importBatchId: "imp_live_002" });
    expect(imp2.helixSync).toMatchObject({ ok: true, stale: false });
    const parse2 = await api("/api/ingestion/parse/run", { sourceCollectionId: "src_live_001" });
    expect(parse2.helixSync).toMatchObject({ ok: true, stale: false });

    const workspaceAfterSecond = await api("/api/ontology/workspace");
    expect(workspaceAfterSecond.documents).toHaveLength(2);

    const { citations } = await api(`/api/evidence/${evidenceId}/content`);
    const knowledge = await api("/api/ontology/knowledge");
    const subject = { assertionId: "as_live_facility", workspaceId: "ws_helix_m2", kind: "entity",
      predicate: "name", value: { type: "string", value: "Facility A" }, entityType: "organization",
      mentionId: "mention_live_facility", evidence: citations, schemaId: "investigation.v1", provenance: { kind: "manual" } };
    const proposal = { assertionId: "as_live_date", workspaceId: "ws_helix_m2", kind: "fact",
      predicate: "date", value: { type: "date", value: "2026-03-14" },
      subjectMentionId: subject.mentionId, evidence: citations, schemaId: "investigation.v1", provenance: { kind: "manual" } };
    expect(await api("/api/ontology/commands", { decisionId: "propose_live_date", expectedRevision: knowledge.revision,
      action: "propose", proposals: [subject, proposal] })).toMatchObject({ helixSync: { ok: true, stale: false } });
    const queue = await api("/api/ontology/knowledge");
    expect(await api("/api/ontology/commands", { decisionId: "accept_live_facility", expectedRevision: queue.revision,
      action: "review", reviews: [{ assertionId: subject.assertionId,
        proposalEventId: queue.proposals.find((item: { assertionId: string }) => item.assertionId === subject.assertionId).proposalEventId,
        action: "accept", rationale: "Verified the literal subject in the production." }]
    })).toMatchObject({ helixSync: { ok: true, stale: false } });
    const reviewQueue = await api("/api/ontology/knowledge");
    const dependencyRead = vi.spyOn(SQLiteEventLedger.prototype, "readProjectionDependencies");
    const deltaWrite = vi.spyOn(HttpHelixGraphTransport.prototype, "insertNewDelta");
    const nodeGroups = vi.spyOn(HttpHelixGraphTransport.prototype, "findNodeGroups");
    const reviewStarted = performance.now();
    const committed = await api("/api/ontology/commands", { decisionId: "accept_live_date", expectedRevision: reviewQueue.revision,
      action: "review", reviews: [{ assertionId: proposal.assertionId,
        proposalEventId: reviewQueue.proposals.find((item: { assertionId: string }) => item.assertionId === proposal.assertionId).proposalEventId,
        action: "accept", rationale: "Verified the literal date in the production." }]
    });
    const reviewWriteThroughMs = performance.now() - reviewStarted;
    expect(dependencyRead).toHaveBeenCalled();
    dependencyRead.mockRestore();
    expect(deltaWrite).toHaveBeenCalledTimes(1);
    expect(nodeGroups).toHaveBeenCalledWith(dbName, [
      { label: WATERMARK_NODE_LABEL },
      expect.objectContaining({ label: "InvestigativeProjection" })
    ]);
    nodeGroups.mockRestore();
    expect(await deltaWrite.mock.results[0]?.value).toMatchObject({ nodes: expect.any(Array), edges: expect.any(Array) });
    deltaWrite.mockRestore();
    expect(committed).toMatchObject({ events: [expect.objectContaining({ type: "knowledge.reviewed" })], helixSync: { ok: true, stale: false } });
    expect((await api("/api/ontology/knowledge")).proposals).toContainEqual(
      expect.objectContaining({ assertionId: proposal.assertionId, reviewState: "accepted" }));

    // Apply append-only label correction and sync incrementally against live Helix.
    const mountedLive = await createPortableIngestionMountResolver().resolve({ workspaceRoot: rootDir });
    if (!mountedLive.ok) throw new Error("expected portable workspace to mount");
    const liveTransportForUpdate = new HttpHelixGraphTransport({
      url: liveHelixUrl!,
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" }
    });
    const timings = { unchangedMs: 0, oneEventDeltaMs: 0, rebuildMs: 0 };
    try {
      const unchangedStarted = performance.now();
      const unchanged = await syncLedgerToHelix({
        transport: liveTransportForUpdate,
        databaseName: dbName,
        ledger: mountedLive.workspace.ledger,
        blobStore: { get: async () => { throw new Error("Unchanged live sync read an original."); } },
        derivativeStore: { get: async () => { throw new Error("Unchanged live sync read a derivative."); } }
      });
      timings.unchangedMs = performance.now() - unchangedStarted;
      expect(unchanged).toMatchObject({ nodesInserted: 0, nodesSuperseded: 0, edgesInserted: 0 });
      const runtime = createIngestionRuntime({
        mountedWorkspace: mountedLive.workspace,
        actor: { id: "operator_live", kind: "human", label: "Live M2 Investigator" },
        afterLedgerCommit: async (workspace) => {
          const started = performance.now();
          const synced = await syncLedgerToHelix({
            transport: liveTransportForUpdate,
            databaseName: dbName,
            ledger: workspace.ledger,
            blobStore: workspace.blobStore,
            derivativeStore: workspace.derivativeStore
          });
          timings.oneEventDeltaMs = performance.now() - started;
          return {
            ok: true,
            stale: false,
            databaseName: synced.databaseName,
            endpoint: synced.endpoint,
            ledgerEventCount: synced.ledgerEventCount
          };
        }
      });
      const updated = await runtime.updateSource({
        sourceCollectionId: "src_live_001",
        label: "Live Corrected Sheriff's Office",
        rationale: "Verify live Helix incremental label correction"
      });
      expect(updated.ok).toBe(true);
      if (updated.ok) {
        expect(updated.helixSync).toMatchObject({ ok: true, stale: false });
      }
    } finally {
      (mountedLive.workspace as { close?: () => void }).close?.();
      await liveTransportForUpdate.close();
    }

    const workspaceAfterLabelUpdate = await api("/api/ontology/workspace");
    expect(workspaceAfterLabelUpdate.documents).toHaveLength(2);
    expect(
      workspaceAfterLabelUpdate.documents.every(
        (doc: { agencyName?: string }) => doc.agencyName === "Live Synthetic Agency"
      )
    ).toBe(true);

    // Snapshot ledger bytes and event count before drop + rebuild.
    const ledgerPath = join(rootDir, "ledger", "ontology.sqlite");
    const ledgerBytesBefore = createHash("sha256").update(readFileSync(ledgerPath)).digest("hex");

    // Drop the Helix database namespace, confirm 503 lag, then run workspace-ops projection rebuild.
    const transport = new HttpHelixGraphTransport({
      url: liveHelixUrl!,
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" }
    });
    try {
      await transport.dropDatabase(dbName);
      await api("/api/ontology/workspace", undefined, 503);

      const started = performance.now();
      const rebuild = await runNodeWorkspaceOperation({
        command: "projection rebuild",
        argv: [
          "--root",
          rootDir,
          "--projection",
          "helix",
          "--helix-url",
          liveHelixUrl!,
          "--helix-database",
          dbName
        ]
      });
      timings.rebuildMs = performance.now() - started;
      expect(rebuild.status, JSON.stringify(rebuild)).toBe("ready");
      process.stderr.write(`Isolated Helix synthetic fixture timings (ms): ${JSON.stringify({ ...timings, reviewWriteThroughMs })}\n`);

      const workspaceAfter = await api("/api/ontology/workspace");
      expect(workspaceAfter.documents).toHaveLength(2);
      const originalDoc = workspaceAfter.documents.find(
        (doc: { evidenceId: string }) => doc.evidenceId === evidenceId
      );
      expect(originalDoc).toBeDefined();
      expect(originalDoc.contentHash).toBe(expectedHash);
      expect(
        workspaceAfter.documents.every(
          (doc: { agencyName?: string }) => doc.agencyName === "Live Synthetic Agency"
        )
      ).toBe(true);

      const ledgerBytesAfter = createHash("sha256").update(readFileSync(ledgerPath)).digest("hex");
      expect(ledgerBytesAfter).toBe(ledgerBytesBefore);
    } finally {
      await transport.dropDatabase(dbName).catch(() => undefined);
      await transport.close();
    }
  });
});
