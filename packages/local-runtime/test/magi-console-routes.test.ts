import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryHelixGraphTransport } from "../../helix-contrib/src/index.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { createFakeMountedWorkspace } from "../../ingestion/test/runtime-test-helpers.js";
import { resolveLocalRuntimeConfig } from "../src/config.js";
import type { LocalRuntimeHttpHandler } from "../src/http-handler.js";
import { handleIngestionHttpRoute } from "../src/ingestion-http-routes.js";
import { handleKnowledgeHttpRoute } from "../src/knowledge-http-routes.js";
import { createAuthenticatedTestHandler } from "./support/authenticated-handler.js";

const actor = {
  id: "actor_magi_route_test",
  kind: "human",
  label: "MAGI Route Test"
} as const;

const tempDirs: string[] = [];
const handlers: LocalRuntimeHttpHandler[] = [];

afterEach(async () => {
  for (const handler of handlers.splice(0)) {
    await handler.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHandlerWithWorkspace(options: {
  readonly recomposeMistralOcr?: ReturnType<typeof vi.fn>;
  readonly reparseWorkbooks?: ReturnType<typeof vi.fn>;
  readonly helixTransportForTest?: InMemoryHelixGraphTransport;
  readonly helixUrl?: string;
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "cestus-magi-routes-"));
  tempDirs.push(cwd);
  const rootDir = join(cwd, "workspace");
  createPortableWorkspace({
    rootDir,
    workspaceId: "ws_magi_routes",
    label: "Synthetic MAGI Route Workspace",
    createdBy: "test",
    createdAt: "2026-10-01T00:00:00.000Z"
  });
  new SQLiteEventLedger(join(rootDir, "ledger/ontology.sqlite")).close();
  const config = resolveLocalRuntimeConfig({
    cwd,
    env: {
      CESTUS_LOCAL_STORAGE: "portable-workspace",
      CESTUS_WORKSPACE_ROOT: rootDir,
      ...(options.helixUrl === undefined ? {} : { CESTUS_HELIX_URL: options.helixUrl })
    }
  });
  const fake = createFakeMountedWorkspace();
  const handler = createAuthenticatedTestHandler({
    config,
    actor,
    ...(options.helixTransportForTest === undefined
      ? {}
      : { helixTransportForTest: options.helixTransportForTest }),
    ...(options.recomposeMistralOcr || options.reparseWorkbooks
      ? {
          ingestionMountResolver: {
            resolve: async () => ({ ok: true as const, workspace: fake })
          },
          ingestionRuntimeFactory: () => ({
            ...(options.recomposeMistralOcr
              ? { recomposeMistralOcr: options.recomposeMistralOcr as never }
              : {}),
            ...(options.reparseWorkbooks
              ? { reparseWorkbooks: options.reparseWorkbooks as never }
              : {})
          })
        }
      : {})
  });
  handlers.push(handler);
  return { handler, rootDir };
}

describe("MAGI console runtime route wiring", () => {
  it("routes POST /api/ingestion/ocr/recompose with strict evidenceId validation", async () => {
    const recomposeMistralOcr = vi.fn(async () => ({
      ok: true as const,
      recomposedEvidenceIds: ["ev_doc_001"],
      skippedEvidenceIds: [],
      jobs: [],
      eventIds: ["evt_recompose_001"]
    }));
    const { handler } = createHandlerWithWorkspace({ recomposeMistralOcr });

    const valid = await handler({
      method: "POST",
      url: "/api/ingestion/ocr/recompose",
      body: JSON.stringify({ evidenceId: "ev_doc_001" })
    });
    expect(valid.status).toBe(200);
    expect(JSON.parse(valid.body)).toMatchObject({
      ok: true,
      recomposedEvidenceIds: ["ev_doc_001"]
    });
    expect(recomposeMistralOcr).toHaveBeenCalledWith({ evidenceId: "ev_doc_001" });

    const invalid = await handler({
      method: "POST",
      url: "/api/ingestion/ocr/recompose",
      body: JSON.stringify({ evidenceId: "../bad" })
    });
    expect(invalid.status).toBe(400);
  });

  it("routes POST /api/ingestion/parse/reparse with strict payload validation", async () => {
    const reparseWorkbooks = vi.fn(async () => ({
      ok: true as const,
      upgradedEvidenceIds: ["ev_wb_001"],
      failedEvidenceIds: [],
      skippedEvidenceIds: [],
      jobs: [],
      eventIds: ["evt_reparse_001"]
    }));
    const { handler } = createHandlerWithWorkspace({ reparseWorkbooks });

    const valid = await handler({
      method: "POST",
      url: "/api/ingestion/parse/reparse",
      body: JSON.stringify({ evidenceId: "ev_wb_001", includePdfs: true })
    });
    expect(valid.status).toBe(200);
    expect(JSON.parse(valid.body)).toMatchObject({
      ok: true,
      upgradedEvidenceIds: ["ev_wb_001"]
    });
    expect(reparseWorkbooks).toHaveBeenCalledWith({ evidenceId: "ev_wb_001", includePdfs: true });

    const badField = await handler({
      method: "POST",
      url: "/api/ingestion/parse/reparse",
      body: JSON.stringify({ evidenceId: "ev_wb_001", workspaceRoot: "/tmp/nope" })
    });
    expect(badField.status).toBe(400);
  });

  it("fails closed with 503 HELIX_UNAVAILABLE on connection-paths and query-explain when Helix is unconfigured", async () => {
    const { handler } = createHandlerWithWorkspace();

    const pathsResponse = await handler({
      method: "POST",
      url: "/api/ontology/connection-paths",
      body: JSON.stringify({
        source: { kind: "hub", hubKind: "vendor", value: "Acme Services" },
        targetHubs: [{ hubKind: "agency" }]
      })
    });
    expect(pathsResponse.status).toBe(503);
    expect(JSON.parse(pathsResponse.body)).toMatchObject({
      ok: false,
      code: "HELIX_UNAVAILABLE"
    });

    const explainResponse = await handler({
      method: "POST",
      url: "/api/ontology/query-explain",
      body: JSON.stringify({ mode: "watermark" })
    });
    expect(explainResponse.status).toBe(503);
    expect(JSON.parse(explainResponse.body)).toMatchObject({
      ok: false,
      code: "HELIX_UNAVAILABLE"
    });
  });

  it("triggers Helix projection sync after POST /api/ingestion/ocr/recompose and /api/ingestion/parse/reparse succeed", async () => {
    const fake = createFakeMountedWorkspace();
    const syncWorkspace = vi.fn(async () => ({
      ok: true as const,
      stale: false as const,
      databaseName: "ws_magi_sync",
      endpoint: "http://127.0.0.1:6969",
      ledgerEventCount: 12
    }));
    const recomposeMistralOcr = vi.fn(async () => ({
      ok: true as const,
      recomposedEvidenceIds: ["ev_doc_001"],
      skippedEvidenceIds: [],
      jobs: [],
      eventIds: ["evt_recompose_001"]
    }));
    const reparseWorkbooks = vi.fn(async () => ({
      ok: true as const,
      upgradedEvidenceIds: ["ev_wb_001"],
      failedEvidenceIds: [],
      skippedEvidenceIds: [],
      jobs: [],
      eventIds: ["evt_reparse_001"]
    }));

    const recomposeResponse = await handleIngestionHttpRoute({
      request: {
        method: "POST",
        url: "/api/ingestion/ocr/recompose",
        body: JSON.stringify({ evidenceId: "ev_doc_001" })
      },
      actor,
      ingestionMountResolver: {
        resolve: async () => ({ ok: true as const, workspace: fake })
      },
      ingestionRuntimeFactory: () => ({ recomposeMistralOcr: recomposeMistralOcr as never }),
      syncWorkspace
    });

    expect(recomposeResponse?.status).toBe(200);
    expect(JSON.parse(recomposeResponse!.body)).toMatchObject({
      ok: true,
      recomposedEvidenceIds: ["ev_doc_001"],
      helixSync: { ok: true, stale: false, databaseName: "ws_magi_sync" }
    });
    expect(syncWorkspace).toHaveBeenCalledTimes(1);
    expect(syncWorkspace).toHaveBeenCalledWith(fake);

    const reparseResponse = await handleIngestionHttpRoute({
      request: {
        method: "POST",
        url: "/api/ingestion/parse/reparse",
        body: JSON.stringify({ evidenceId: "ev_wb_001", includePdfs: true })
      },
      actor,
      ingestionMountResolver: {
        resolve: async () => ({ ok: true as const, workspace: fake })
      },
      ingestionRuntimeFactory: () => ({ reparseWorkbooks: reparseWorkbooks as never }),
      syncWorkspace
    });

    expect(reparseResponse?.status).toBe(200);
    expect(JSON.parse(reparseResponse!.body)).toMatchObject({
      ok: true,
      upgradedEvidenceIds: ["ev_wb_001"],
      helixSync: { ok: true, stale: false, databaseName: "ws_magi_sync" }
    });
    expect(syncWorkspace).toHaveBeenCalledTimes(2);
    expect(syncWorkspace).toHaveBeenLastCalledWith(fake);
  });

  it("rejects secret-bearing queryText on POST /api/ontology/query-explain fail-closed before calling Helix", async () => {
    const fake = createFakeMountedWorkspace();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const response = await handleKnowledgeHttpRoute({
        request: {
          method: "POST",
          url: "/api/ontology/query-explain",
          body: JSON.stringify({
            mode: "hybrid_search",
            queryText: "find records with oauth token abc123"
          })
        },
        workspace: fake,
        actor,
        processing: undefined,
        helixEndpointUrl: "http://127.0.0.1:6969"
      });

      expect(response?.status).toBe(400);
      expect(JSON.parse(response!.body)).toEqual({
        ok: false,
        message: "Query text must be secret-safe."
      });
      expect(fetchSpy).not.toHaveBeenCalled();

      const { handler } = createHandlerWithWorkspace();
      const viaHandler = await handler({
        method: "POST",
        url: "/api/ontology/query-explain",
        body: JSON.stringify({
          mode: "connection_paths",
          queryText: "password abc123"
        })
      });
      expect(viaHandler.status).toBe(400);
      expect(JSON.parse(viaHandler.body)).toEqual({
        ok: false,
        message: "Query text must be secret-safe."
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("fails closed with 503 HELIX_UNAVAILABLE on POST and GET /api/ontology/rebuild when Helix is unconfigured", async () => {
    const { handler } = createHandlerWithWorkspace();

    const postRes = await handler({
      method: "POST",
      url: "/api/ontology/rebuild",
      body: JSON.stringify({})
    });
    expect(postRes.status).toBe(503);
    expect(JSON.parse(postRes.body)).toMatchObject({
      ok: false,
      code: "HELIX_UNAVAILABLE"
    });

    const getRes = await handler({
      method: "GET",
      url: "/api/ontology/rebuild"
    });
    expect(getRes.status).toBe(503);
    expect(JSON.parse(getRes.body)).toMatchObject({
      ok: false,
      code: "HELIX_UNAVAILABLE"
    });
  });

  it("runs async single-flight POST/GET /api/ontology/rebuild and recovers from schema version bump", async () => {
    let releaseRebuild: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseRebuild = resolve;
    });
    let dropCalls = 0;
    const gatedTransport = new (class extends InMemoryHelixGraphTransport {
      override async dropDatabase(databaseName: string) {
        dropCalls += 1;
        await gate;
        return super.dropDatabase(databaseName);
      }
    })();

    const { handler } = createHandlerWithWorkspace({
      helixTransportForTest: gatedTransport,
      helixUrl: "http://127.0.0.1:6969"
    });

    const initial = await handler({ method: "GET", url: "/api/ontology/rebuild" });
    expect(initial.status).toBe(200);
    expect(JSON.parse(initial.body)).toEqual({ status: "idle" });

    const seeded = await handler({
      method: "POST",
      url: "/api/requests/drafts",
      body: JSON.stringify({
        jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
        agency: { name: "Synthetic Clerk" },
        requester: { name: "Synthetic Investigator" },
        requestText: "Synthetic rebuild request"
      })
    });
    expect(seeded.status).toBe(200);

    const markers = await gatedTransport.findNodesByLabel("ws_magi_routes", "InvestigativeProjection");
    expect(markers).toHaveLength(1);
    await gatedTransport.insertNode("ws_magi_routes", "InvestigativeProjection", markers[0]!.stableKey, {
      ...markers[0]!.properties,
      identifierHubsVersion: 1
    });

    const incrementalBlocked = await handler({
      method: "POST",
      url: "/api/ontology/sync",
      body: JSON.stringify({})
    });
    expect(incrementalBlocked.status).toBe(503);
    expect(JSON.parse(incrementalBlocked.body)).toMatchObject({
      helixSync: {
        ok: false,
        stale: true,
        message: expect.stringContaining("requires an explicit ledger rebuild")
      }
    });

    const firstStart = await handler({
      method: "POST",
      url: "/api/ontology/rebuild",
      body: JSON.stringify({})
    });
    expect(firstStart.status).toBe(202);
    const firstJob = JSON.parse(firstStart.body) as { status: string; jobId: string; startedAt: string };
    expect(firstJob.status).toBe("running");
    expect(firstJob.jobId).toMatch(/^rb_/);
    expect(typeof firstJob.startedAt).toBe("string");

    const secondStart = await handler({
      method: "POST",
      url: "/api/ontology/rebuild",
      body: JSON.stringify({})
    });
    expect(secondStart.status).toBe(202);
    expect(JSON.parse(secondStart.body)).toEqual(firstJob);

    const runningStatus = await handler({ method: "GET", url: "/api/ontology/rebuild" });
    expect(runningStatus.status).toBe(200);
    expect(JSON.parse(runningStatus.body)).toEqual(firstJob);

    releaseRebuild?.();

    await vi.waitFor(async () => {
      const done = await handler({ method: "GET", url: "/api/ontology/rebuild" });
      expect(done.status).toBe(200);
      expect(JSON.parse(done.body)).toMatchObject({
        status: "succeeded",
        jobId: firstJob.jobId,
        startedAt: firstJob.startedAt,
        completedAt: expect.any(String),
        revision: expect.any(Number)
      });
    });

    expect(dropCalls).toBe(1);

    const workspaceAfter = await handler({ method: "GET", url: "/api/ontology/workspace" });
    expect(workspaceAfter.status).toBe(200);
    expect(JSON.parse(workspaceAfter.body)).toMatchObject({ status: "ready" });
  });

  it("transitions GET /api/ontology/rebuild to failed with secret-safe message on error and lock contention", async () => {
    const failingTransport = new (class extends InMemoryHelixGraphTransport {
      override async dropDatabase() {
        throw new Error("Helix upstream failed with Authorization: Bearer super-secret-value-123");
      }
    })();

    const { handler, rootDir } = createHandlerWithWorkspace({
      helixTransportForTest: failingTransport,
      helixUrl: "http://127.0.0.1:6969"
    });

    const lockDir = join(rootDir, "projections", ".helix-rebuild.lock");
    mkdirSync(lockDir);
    const lockedStart = await handler({
      method: "POST",
      url: "/api/ontology/rebuild",
      body: JSON.stringify({})
    });
    expect(lockedStart.status).toBe(202);

    await vi.waitFor(async () => {
      const res = await handler({ method: "GET", url: "/api/ontology/rebuild" });
      expect(JSON.parse(res.body)).toMatchObject({
        status: "failed",
        errorCode: "HELIX_LOCK_CONTENTION",
        message: expect.stringContaining("Another Helix projection write")
      });
    });

    rmSync(lockDir, { recursive: true, force: true });

    const errorStart = await handler({
      method: "POST",
      url: "/api/ontology/rebuild",
      body: JSON.stringify({})
    });
    expect(errorStart.status).toBe(202);

    await vi.waitFor(async () => {
      const res = await handler({ method: "GET", url: "/api/ontology/rebuild" });
      const body = JSON.parse(res.body) as { status: string; message?: string; errorCode?: string };
      expect(body.status).toBe("failed");
      expect(body.errorCode).toBe("HELIX_REBUILD_FAILED");
      expect(body.message).toBeDefined();
      expect(body.message).not.toContain("super-secret-value-123");
    });
  });
});
