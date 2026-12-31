import { createHash } from "node:crypto";
import { z } from "zod";
import type { HelixClient, HelixGraphTransport } from "../../helix-contrib/src/index.js";
import { KnowledgeService, KnowledgeCommandError } from "../../ontology/src/knowledge-service.js";
import type { ExtractionArtifact } from "../../ontology/src/extraction-contracts.js";
import { knowledgeCitationSchema, knowledgeProposalSchema } from "../../ontology/src/knowledge-contracts.js";
import { identifierHubKinds } from "../../ontology/src/helix-bridge.js";
import { findInvestigativeConnectionPaths } from "../../ontology/src/helix-connection-paths.js";
import { HelixProjectionLagError, HelixUnavailableError } from "../../ontology/src/helix-adapter.js";
import { assertHelixWatermarkCurrent, ledgerWatermarkFromEvents, readHelixWatermark } from "../../ontology/src/helix-watermark.js";
import { assertSecretSafeText } from "../../ontology/src/governance-policy.js";
import type { ActorRef } from "../../ontology/src/contracts.js";
import type { MountedWorkspace } from "../../ingestion/src/mount-contract.js";
import type { runAfterLedgerCommit } from "../../ingestion/src/runtime.js";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import { EvidenceContentError, externalEvidenceAccess, readEvidenceContent, resolveKnowledgeCitation } from "./evidence-content.js";
import type { ExportableEntityContext } from "../../ontology/src/document-processing-contracts.js";
import type { DocumentProcessingService } from "./document-processing.js";
import type { LocalRuntimeRequest, LocalRuntimeResponse } from "./http-handler.js";
import { KnowledgeGraphUnavailable, type ReadWorkspaceKnowledge } from "./knowledge-graph-gateway.js";

export function createWorkspaceKnowledgeService(workspace: MountedWorkspace) {
  return new KnowledgeService({ ledger: workspace.ledger, workspaceId: workspace.workspaceId,
    readTableSnapshot: async (evidenceId, extractionId, actor) => {
      try {
        const content = await readEvidenceContent(workspace, actor, evidenceId, extractionId);
        if (!content.extraction || !content.extractionHash) throw new KnowledgeCommandError("Stored table extraction is unavailable.");
        return {
          artifact: content.extraction as ExtractionArtifact,
          extractionContentHash: content.extractionHash,
          provenanceEventIds: content.provenanceEventIds
        };
      } catch (error) {
        if (error instanceof KnowledgeCommandError) throw error;
        throw new KnowledgeCommandError(error instanceof Error ? error.message : "Stored table extraction is unavailable.");
      }
    },
    resolveCitation: (ref, actor, snapshot) => resolveKnowledgeCitation(workspace, actor, ref, snapshot),
    // Legacy whole-document provenance needs current policy authority, not a fabricated passage or derivative.
    authorizeEvidence: async (id, actor) => {
      const events = await workspace.ledger.readAll();
      const state = buildGovernanceProjection(events).evidenceGovernance.get(id);
      if (actor.kind !== "human" || !state || !events.some(event => event.type === "evidence.ingested" && event.payload.evidenceId === id && event.streamId === `evidence_${id}`)
        || state?.quarantined || state?.tombstoned || state?.currentTags.get("credential_risk")?.status === "active"
        || events.some(event => event.type === "evidence.redaction.applied" && event.payload.evidenceId === id)) throw new Error("Evidence history is unavailable under current governance.");
    }
  });
}

export async function resolveExportableEntityContext(workspace: MountedWorkspace, actor: ActorRef, readKnowledge: ReadWorkspaceKnowledge): Promise<ExportableEntityContext[]> {
  const knowledge = await readKnowledge(workspace, actor, createWorkspaceKnowledgeService(workspace)).catch(error => {
    if (error instanceof KnowledgeGraphUnavailable) return undefined;
    throw error;
  });
  if (knowledge === undefined) return [];
  const events = await workspace.ledger.readAll();
  if (events.length !== knowledge.revision) throw new Error("Entity context authority changed; create a fresh preview.");
  const authorizeExport = externalEvidenceAccess(events, actor);
  const proposals = new Map(knowledge.proposals.map(proposal => [proposal.assertionId, proposal]));
  const context: ExportableEntityContext[] = [];
  for (const entity of knowledge.entities) {
    const support = entity.assertionIds.map(id => proposals.get(id));
    if (!support.length || support.some(proposal => !proposal || proposal.reviewState !== "accepted" || !proposal.evidence.length)) continue;
    try {
      const revisions = entity.evidenceIds.map(id => [id, authorizeExport(id).policyRevision]);
      if (!revisions.length) continue;
      const authorityHash = createHash("sha256").update(JSON.stringify([entity.entityId, entity.assertionIds, revisions])).digest("hex");
      context.push({ label: entity.canonicalLabel, entityType: entity.entityType, authorityHash });
    } catch (error) {
      if (!(error instanceof EvidenceContentError)) throw error;
    }
  }
  return context;
}

export type WorkspaceProjectionSync = (workspace: MountedWorkspace) => ReturnType<typeof runAfterLedgerCommit>;

export interface HelixRebuildJobStatus {
  readonly status: "idle" | "running" | "succeeded" | "failed";
  readonly jobId?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly revision?: number;
  readonly message?: string;
  readonly errorCode?: string;
}

export interface WorkspaceProjectionRebuilder {
  readonly getStatus: (workspace: MountedWorkspace) => HelixRebuildJobStatus;
  readonly start: (workspace: MountedWorkspace) => HelixRebuildJobStatus;
}

const manualProposalRequest = z.object({
  decisionId: z.string().min(1).max(200),
  expectedRevision: z.number().int().nonnegative(),
  proposal: knowledgeProposalSchema.omit({ workspaceId: true, provenance: true, modelScore: true, evidence: true }).extend({
    evidence: z.array(knowledgeCitationSchema.pick({ evidenceId: true, extractionId: true, passageIndex: true, quote: true })).min(1).max(24)
  })
}).strict();

const safeQueryText = z.string().trim().min(1).max(240).refine((value) => {
  try {
    assertSecretSafeText(value);
    return true;
  } catch {
    return false;
  }
}, { message: "Query text must be secret-safe." });

const connectionSeedSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("entity"), entityId: z.string().regex(/^ent_[A-Za-z0-9_-]+$/), entityType: safeQueryText.optional() }).strict(),
  z.object({ kind: z.literal("agency"), producerAgencyId: safeQueryText }).strict(),
  z.object({ kind: z.literal("hub"), hubKind: z.enum(identifierHubKinds), value: safeQueryText }).strict(),
  z.object({ kind: z.literal("node"), label: safeQueryText, stableKey: safeQueryText }).strict()
]);

const connectionPathsRequestSchema = z.object({
  source: connectionSeedSchema,
  target: connectionSeedSchema.optional(),
  targetHubs: z.array(z.object({
    hubKind: z.enum(identifierHubKinds),
    value: safeQueryText.optional()
  }).strict()).min(1).max(6).optional(),
  minHops: z.number().int().min(1).max(4).optional(),
  maxHops: z.number().int().min(1).max(4).optional(),
  limit: z.number().int().min(1).max(20).optional(),
  evidenceIds: z.array(z.string().regex(/^ev_[A-Za-z0-9_-]+$/)).min(1).max(64).optional()
}).strict().superRefine((value, ctx) => {
  if (value.target === undefined && (value.targetHubs === undefined || value.targetHubs.length === 0)) {
    ctx.addIssue({ code: "custom", message: "Connection paths require a target or at least one targetHub." });
  }
});

const safeExplainQueryText = z.string().trim().max(500).refine((value) => {
  if (value.length === 0) {
    return true;
  }
  try {
    assertSecretSafeText(value);
    return true;
  } catch {
    return false;
  }
}, { message: "Query text must be secret-safe." });

const queryExplainRequestSchema = z.object({
  queryText: safeExplainQueryText.optional(),
  mode: z.enum(["connection_paths", "hybrid_search", "watermark"]).default("watermark")
}).strict();

export async function handleKnowledgeHttpRoute(input: {
  request: LocalRuntimeRequest;
  workspace: MountedWorkspace | undefined;
  actor: ActorRef;
  processing: DocumentProcessingService | undefined;
  syncWorkspace?: WorkspaceProjectionSync | undefined;
  rebuildWorkspace?: WorkspaceProjectionRebuilder | undefined;
  readKnowledge?: ReadWorkspaceKnowledge | undefined;
  helixClient?: HelixClient | undefined;
  helixTransport?: HelixGraphTransport | undefined;
  resolveHelixDatabaseName?: ((workspace?: MountedWorkspace) => string) | undefined;
  helixEndpointUrl?: string | undefined;
}): Promise<LocalRuntimeResponse | undefined> {
  const path = new URL(input.request.url, "http://localhost").pathname;
  if (![
    "/api/ontology/knowledge",
    "/api/ontology/commands",
    "/api/ontology/import-provider",
    "/api/ontology/propose-manual",
    "/api/ontology/sync",
    "/api/ontology/rebuild",
    "/api/ontology/connection-paths",
    "/api/ontology/query-explain"
  ].includes(path)) return undefined;
  if (!input.workspace?.capabilities.canReadLedger || !input.workspace.capabilities.canAppendLedger || input.actor.kind !== "human") return json(503, { ok: false, message: "Mount a writable portable workspace and sign in as its investigator." });
  const workspace = input.workspace;
  const service = createWorkspaceKnowledgeService(workspace);
  const commit = async (body: unknown) => {
    const events = await service.execute(body, input.actor);
    const helixSync = await input.syncWorkspace?.(workspace);
    return json(200, helixSync === undefined ? events : { events, helixSync });
  };
  try {
    if (input.request.method === "GET" && path === "/api/ontology/knowledge") {
      if (!input.readKnowledge) throw new KnowledgeGraphUnavailable("Helix projection is not configured.");
      return json(200, await input.readKnowledge(workspace, input.actor, service));
    }
    if (input.request.method === "GET" && path === "/api/ontology/rebuild") {
      if (!input.rebuildWorkspace) {
        return json(503, { ok: false, code: "HELIX_UNAVAILABLE", message: "Helix projection is not configured." });
      }
      return json(200, input.rebuildWorkspace.getStatus(workspace));
    }
    if (input.request.method !== "POST") return json(405, { ok: false, message: "Use the displayed review controls." });
    if (path === "/api/ontology/rebuild") {
      if (!input.rebuildWorkspace) {
        return json(503, { ok: false, code: "HELIX_UNAVAILABLE", message: "Helix projection is not configured." });
      }
      return json(202, input.rebuildWorkspace.start(workspace));
    }
    if (path === "/api/ontology/sync") {
      if (!input.syncWorkspace) return json(503, { ok: false, message: "Helix projection is not configured." });
      const helixSync = await input.syncWorkspace(workspace);
      return json(helixSync?.ok ? 200 : 503, { helixSync });
    }
    const body: unknown = JSON.parse(input.request.body ?? "{}");
    if (path === "/api/ontology/connection-paths") {
      if (!input.helixClient) {
        return json(503, {
          ok: false,
          code: "HELIX_UNAVAILABLE",
          message: "Helix projection is not configured for connection path queries."
        });
      }
      const parsed = connectionPathsRequestSchema.safeParse(body);
      if (!parsed.success) {
        return json(400, {
          ok: false,
          message: parsed.error.issues[0]?.message ?? "Connection path query input is invalid."
        });
      }
      const databaseName = input.resolveHelixDatabaseName?.(workspace) ?? workspace.workspaceId;
      const result = await findInvestigativeConnectionPaths(
        {
          client: input.helixClient,
          databaseName,
          workspaceId: workspace.workspaceId,
          readEvents: () => workspace.ledger.readAll(),
          blobStore: workspace.blobStore,
          derivativeStore: workspace.derivativeStore,
          ...(parsed.data.evidenceIds === undefined ? {} : { evidenceIds: parsed.data.evidenceIds }),
          includeRedactionRequiredEvidence: false,
          authorizeLocalRead: () => {
            if (input.actor.kind !== "human") throw new Error("Human investigator required.");
          }
        },
        {
          source: parsed.data.source,
          ...(parsed.data.target === undefined ? {} : { target: parsed.data.target }),
          ...(parsed.data.targetHubs === undefined ? {} : { targetHubs: parsed.data.targetHubs }),
          ...(parsed.data.minHops === undefined ? {} : { minHops: parsed.data.minHops }),
          ...(parsed.data.maxHops === undefined ? {} : { maxHops: parsed.data.maxHops }),
          ...(parsed.data.limit === undefined ? {} : { limit: parsed.data.limit })
        }
      );
      return json(200, { ok: true, databaseName, ...result });
    }
    if (path === "/api/ontology/query-explain") {
      const parsed = queryExplainRequestSchema.safeParse(body);
      if (!parsed.success) {
        return json(400, {
          ok: false,
          message: parsed.error.issues[0]?.message ?? "Query explain input is invalid."
        });
      }
      if (!input.helixClient && !input.helixTransport) {
        return json(503, {
          ok: false,
          code: "HELIX_UNAVAILABLE",
          message: "Helix projection is not configured."
        });
      }
      const databaseName = input.resolveHelixDatabaseName?.(workspace) ?? workspace.workspaceId;
      const events = await workspace.ledger.readAll();
      const head = ledgerWatermarkFromEvents(events);
      const watermark = input.helixClient
        ? await readHelixWatermark(input.helixClient, databaseName)
        : undefined;
      if (input.helixClient) {
        assertHelixWatermarkCurrent(databaseName, head, watermark);
      }
      let explainSupported = false;
      let explainStatus: number | undefined;
      let explainBody: unknown;
      if (input.helixEndpointUrl) {
        try {
          const explainUrl = new URL("/v2/query/explain", input.helixEndpointUrl).toString();
          const explainResponse = await fetch(explainUrl, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({
              database: databaseName,
              mode: parsed.data.mode,
              ...(parsed.data.queryText ? { query: parsed.data.queryText } : {})
            }),
            signal: AbortSignal.timeout(2500)
          });
          explainStatus = explainResponse.status;
          if (explainResponse.ok) {
            explainSupported = true;
            explainBody = await explainResponse.json().catch(() => undefined);
          }
        } catch {
          explainSupported = false;
        }
      }
      return json(200, {
        ok: true,
        databaseName,
        mode: parsed.data.mode,
        ledgerRevision: head.revision,
        helixRevision: watermark?.revision ?? head.revision,
        synced: watermark === undefined ? true : watermark.revision === head.revision,
        explainSupported,
        ...(explainStatus === undefined ? {} : { explainStatus }),
        ...(explainBody === undefined ? {} : { plan: explainBody }),
        diagnostics: explainSupported
          ? ["Live /v2/query/explain plan returned from Helix."]
          : ["Helix watermark verified current; /v2/query/explain endpoint unavailable or read-only summary mode active."]
      });
    }
    if (path === "/api/ontology/propose-manual") {
      const { decisionId, expectedRevision, proposal } = manualProposalRequest.parse(body);
      const contentByExtraction = new Map<string, Awaited<ReturnType<typeof readEvidenceContent>>>();
      const evidence = [];
      for (const ref of proposal.evidence) {
        const key = JSON.stringify([ref.evidenceId, ref.extractionId]);
        let content = contentByExtraction.get(key);
        if (!content) {
          content = await readEvidenceContent(workspace, input.actor, ref.evidenceId, ref.extractionId);
          contentByExtraction.set(key, content);
        }
        const citation = content.citations[ref.passageIndex];
        if (!citation?.quote.includes(ref.quote)) throw new KnowledgeCommandError("Quote is not an exact span of the selected source passage.");
        evidence.push({ ...citation, quote: ref.quote });
      }
      return await commit({ action: "propose", decisionId, expectedRevision,
        proposals: [{ ...proposal, workspaceId: workspace.workspaceId, provenance: { kind: "manual" }, evidence }] });
    }
    // Provider proposals enter only from a completed knowledge-extraction.v1 output.
    // That operation still requires public_safe. A local-only extraction authorization cannot reach this path.
    if (path === "/api/ontology/import-provider") {
      const parsed = z.object({ invocationId: z.string().regex(/^inv_[A-Za-z0-9_-]+$/), decisionId: z.string().min(1).max(200), expectedRevision: z.number().int().nonnegative(), page: z.number().int().nonnegative().optional() }).strict().parse(body);
      if (!input.processing) throw new Error("Provider processing output unavailable.");
      const output = z.object({ schemaVersion: z.literal("knowledge-extraction.v1"), output: z.object({ proposals: z.array(knowledgeProposalSchema) }) }).passthrough().parse(await input.processing.output(parsed.invocationId, input.actor));
      if (parsed.page === undefined && output.output.proposals.length > 40) throw new Error("Select an explicit provider import page.");
      const offset = (parsed.page ?? 0) * 40;
      const proposals = output.output.proposals.slice(offset, offset + 40);
      if (!proposals.length) throw new Error("No proposals on this import page.");
      const events = await workspace.ledger.readAll();
      const committed = new Set(events.flatMap(event => event.type === "knowledge.proposed" &&
        event.payload.provenance.invocationId === parsed.invocationId ? [event.payload.assertionId] : []));
      const remaining = proposals.filter(proposal => !committed.has(proposal.assertionId));
      if (!remaining.length) return json(200, { events: [] });
      return await commit({ action: "propose", decisionId: parsed.decisionId, expectedRevision: parsed.expectedRevision, proposals: remaining });
    }
    if (typeof body === "object" && body !== null && "action" in body && body.action === "propose") {
      const manual = z.object({ proposals: z.array(knowledgeProposalSchema).min(1).max(40) }).passthrough().parse(body);
      if (manual.proposals.some(proposal => proposal.provenance.kind !== "manual" || Object.keys(proposal.provenance).length !== 1 || proposal.modelScore !== undefined)) throw new Error("Manual proposals cannot claim provider provenance.");
    }
    return await commit(body);
  } catch (error) {
    if (error instanceof HelixProjectionLagError) {
      return json(503, {
        ok: false,
        code: "HELIX_PROJECTION_LAG",
        ledgerHighWaterMark: error.ledgerHighWaterMark,
        helixHighWaterMark: error.helixHighWaterMark,
        message: "Helix projection lags the authoritative ledger. Rebuild the projection before querying."
      });
    }
    if (error instanceof HelixUnavailableError) {
      return json(503, { ok: false, code: "HELIX_UNAVAILABLE", message: "Helix projection is unavailable." });
    }
    if (error instanceof KnowledgeGraphUnavailable) return json(503, { ok: false, message: error.message });
    if (error instanceof KnowledgeCommandError) return json(409, { ok: false, message: error.message });
    return json(409, { ok: false, message: "Decision blocked. Refresh the ontology, check the selected source passage, vocabulary, identity endpoints and current review state, then submit a fresh decision. Nothing from this decision was partially accepted." });
  }
}
function json(status: number, body: unknown): LocalRuntimeResponse { return { status, headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) }; }
