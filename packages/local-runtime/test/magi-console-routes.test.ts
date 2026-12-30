import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
      CESTUS_WORKSPACE_ROOT: rootDir
    }
  });
  const fake = createFakeMountedWorkspace();
  const handler = createAuthenticatedTestHandler({
    config,
    actor,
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
  return { handler };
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
});
