import { createHash } from "node:crypto";
import { z } from "zod";
import { KnowledgeService, KnowledgeCommandError } from "../../ontology/src/knowledge-service.js";
import type { ExtractionArtifact } from "../../ontology/src/extraction-contracts.js";
import { knowledgeCitationSchema, knowledgeProposalSchema } from "../../ontology/src/knowledge-contracts.js";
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

const manualProposalRequest = z.object({
  decisionId: z.string().min(1).max(200),
  expectedRevision: z.number().int().nonnegative(),
  proposal: knowledgeProposalSchema.omit({ workspaceId: true, provenance: true, modelScore: true, evidence: true }).extend({
    evidence: z.array(knowledgeCitationSchema.pick({ evidenceId: true, extractionId: true, passageIndex: true, quote: true })).min(1).max(24)
  })
}).strict();

export async function handleKnowledgeHttpRoute(input: { request: LocalRuntimeRequest; workspace: MountedWorkspace | undefined; actor: ActorRef; processing: DocumentProcessingService | undefined; syncWorkspace?: WorkspaceProjectionSync | undefined; readKnowledge?: ReadWorkspaceKnowledge | undefined }): Promise<LocalRuntimeResponse | undefined> {
  const path = new URL(input.request.url, "http://localhost").pathname;
  if (!["/api/ontology/knowledge", "/api/ontology/commands", "/api/ontology/import-provider", "/api/ontology/propose-manual", "/api/ontology/sync"].includes(path)) return undefined;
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
    if (input.request.method !== "POST") return json(405, { ok: false, message: "Use the displayed review controls." });
    if (path === "/api/ontology/sync") {
      if (!input.syncWorkspace) return json(503, { ok: false, message: "Helix projection is not configured." });
      const helixSync = await input.syncWorkspace(workspace);
      return json(helixSync?.ok ? 200 : 503, { helixSync });
    }
    const body: unknown = JSON.parse(input.request.body ?? "{}");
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
    if (error instanceof KnowledgeGraphUnavailable) return json(503, { ok: false, message: error.message });
    if (error instanceof KnowledgeCommandError) return json(409, { ok: false, message: error.message });
    return json(409, { ok: false, message: "Decision blocked. Refresh the ontology, check the selected source passage, vocabulary, identity endpoints and current review state, then submit a fresh decision. Nothing from this decision was partially accepted." });
  }
}
function json(status: number, body: unknown): LocalRuntimeResponse { return { status, headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) }; }
