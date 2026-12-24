import { createHash } from "node:crypto";
import { z } from "zod";
import {
  actorRefSchema,
  type ActorRef,
  type AppendableKnowledgeEvent,
  type KnowledgeEvent,
} from "./contracts.js";
import { ConcurrencyConflictError, hasAtomicAppendBatch, type EventLedger } from "./event-ledger.js";
import { ledgerWatermarkFromEvents, type LedgerWatermarkView } from "./helix-watermark.js";
import {
  investigationVocabulary,
  knowledgeCitationSchema,
  knowledgePayloadSchemas,
  knowledgeProposalSchema,
  vocabularyAdditionSchema,
  type KnowledgeCitation,
  type KnowledgeProposal,
  type KnowledgeValue,
  type KnowledgeV2Type,
} from "./knowledge-contracts.js";
import { matchGroundedText, matchGroundedValue, usesUSDateOrder } from "./knowledge-grounding.js";
import { extendKnowledgeVocabulary } from "./knowledge-vocabulary.js";
import { buildOntologyWorkspaceReadDto } from "./ontology-workspace-read.js";
import { buildGraphProjection } from "./graph-projection.js";
import {
  activeLocalExtractionPolicy,
  type KnowledgeWorkspaceDto,
  type ReviewedKnowledgeProposal,
} from "./knowledge-projection.js";
import { planDeterministicLiteralProposals } from "./knowledge-literals.js";
import {
  diffTabularSnapshots,
  planTableMappingProposals,
  TableMappingError,
  tabularSheetFromArtifact,
  type TableBinding,
  type TabularRow,
  type TabularSheet
} from "./knowledge-table.js";
import type { ExtractionArtifact } from "./extraction-contracts.js";
export type { KnowledgeWorkspaceDto } from "./knowledge-projection.js";
const id = z.string().min(1).max(200),
  rationale = z.string().min(1).max(10000);
const common = {
  decisionId: z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/),
  expectedRevision: z.number().int().nonnegative(),
};
const review = z
  .object({
    assertionId: id,
    proposalEventId: id,
    action: z.enum(["accept", "reject", "withdraw", "supersede", "dispute"]),
    rationale,
    replacementId: id.optional(),
    entityId: z
      .string()
      .regex(/^ent_[a-zA-Z0-9_-]+$/)
      .optional(),
  })
  .strict();
export const knowledgeCommandSchema = z.discriminatedUnion("action", [
  z.object({ ...common, action: z.literal("extendSchema"), baseSchemaId: id, addition: vocabularyAdditionSchema, rationale }).strict(),
  z
    .object({
      ...common,
      action: z.literal("createCase"),
      ...knowledgePayloadSchemas["investigation.created"].shape,
    })
    .strict(),
  z
    .object({
      ...common,
      action: z.literal("selectCase"),
      ...knowledgePayloadSchemas["investigation.selected"].shape,
    })
    .strict(),
  z
    .object({
      ...common,
      action: z.literal("membership"),
      ...knowledgePayloadSchemas["investigation.membership.changed"].shape,
    })
    .strict(),
  z
    .object({
      ...common,
      action: z.literal("hypothesis"),
      ...knowledgePayloadSchemas["investigation.hypothesis.recorded"].shape,
    })
    .strict(),
  z
    .object({
      ...common,
      action: z.literal("propose"),
      proposals: z.array(knowledgeProposalSchema).min(1).max(40),
    })
    .strict(),
  z
    .object({
      ...common,
      action: z.literal("review"),
      reviews: z.array(review).min(1).max(80),
    })
    .strict(),
  z
    .object({
      ...common,
      action: z.literal("bind"),
      mentionId: id,
      entityId: z.string().regex(/^ent_[a-zA-Z0-9_-]+$/),
      previousEntityId: id.nullable(),
      assertionId: id,
      rationale,
    })
    .strict(),
  z
    .object({
      ...common,
      action: z.literal("lineage"),
      ...knowledgePayloadSchemas["knowledge.source.lineage"].shape,
    })
    .strict(),
  z
    .object({
      ...common,
      action: z.literal("authorizeLocalExtraction"),
      posture: z.enum(["local-only", "revoked"]),
      rationale,
    })
    .strict(),
  z
    .object({
      ...common,
      action: z.literal("extractLocalLiterals"),
      citation: knowledgeCitationSchema,
    })
    .strict(),
  z.object({ ...common, action: z.literal("setNumericDateOrder"), order: knowledgePayloadSchemas["knowledge.numeric_date_order.set"].shape.order, rationale }).strict(),
  z.object({
    ...common,
    action: z.literal("mapTable"),
    sheet: z.string().min(1).max(500),
    headerRow: z.number().int().positive(),
    keyColumns: z.array(z.number().int().positive()).min(1).max(8),
    evidenceId: z.string().regex(/^ev_[a-zA-Z0-9_-]+$/),
    extractionId: id,
    priorEvidenceId: z.string().regex(/^ev_[a-zA-Z0-9_-]+$/).optional(),
    priorExtractionId: id.optional(),
    priorSheet: z.string().min(1).max(500).optional(),
    priorHeaderRow: z.number().int().positive().optional(),
    rowStart: z.number().int().positive().optional(),
    rowEnd: z.number().int().positive().optional(),
    bindings: z.array(z.object({
      column: z.number().int().positive(),
      header: z.string().min(1).max(500),
      predicate: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
      kind: z.enum(["entity", "fact"]),
      entityType: z.string().min(1).max(64).optional(),
      valueType: z.enum(["string", "number", "date"])
    }).strict()).min(1).max(32)
  }).strict().refine((command) => (command.priorEvidenceId === undefined) === (command.priorExtractionId === undefined), "A snapshot diff needs both stored extractions.").refine((command) => command.rowStart === undefined || command.rowEnd === undefined || command.rowEnd >= command.rowStart, "rowEnd precedes rowStart."),
]);
export type KnowledgeCommand = z.infer<typeof knowledgeCommandSchema>;
export interface TableSnapshot {
  readonly artifact: ExtractionArtifact;
  readonly extractionContentHash: `sha256:${string}`;
  readonly provenanceEventIds: readonly string[];
}
export interface KnowledgeCitationSnapshot {
  readonly events: readonly KnowledgeEvent[];
  readonly head: LedgerWatermarkView;
}
export interface KnowledgeServiceOptions {
  ledger: EventLedger;
  workspaceId: string;
  resolveCitation: (ref: KnowledgeCitation, actor: ActorRef, snapshot?: KnowledgeCitationSnapshot) => Promise<void | string>;
  authorizeEvidence?: (evidenceId: string, actor: ActorRef) => Promise<void>;
  readTableSnapshot?: (evidenceId: string, extractionId: string, actor: ActorRef) => Promise<TableSnapshot>;
}
export class KnowledgeCommandError extends Error {
  readonly code = "KNOWLEDGE_COMMAND_INVALID";
}
export class KnowledgeService {
  constructor(private readonly options: KnowledgeServiceOptions) {}
  async read(actor?: ActorRef): Promise<KnowledgeWorkspaceDto> {
    const events = await this.options.ledger.readAll();
    if (!actor)
      return {
        ...buildGraphProjection(events).knowledge,
        workspaceId: this.options.workspaceId,
      };
    return this.readCandidateProjection(events, actor, events.length);
  }
  async readCandidateProjection(
    events: KnowledgeEvent[], actor: ActorRef, revision: number,
  ): Promise<KnowledgeWorkspaceDto> {
    const filtered = await this.readableEvents(events, actor, revision);
    const allowedAssertions = new Set(filtered.flatMap(event => event.type === "knowledge.proposed" ? [event.payload.assertionId] : []));
    const dto = buildGraphProjection(filtered).knowledge;
    const entities = new Set(dto.entities.map((e) => e.entityId));
    dto.memberships = dto.memberships.filter(
      (m) => m.targetKind !== "entity" || entities.has(m.targetId),
    );
    dto.hypotheses = dto.hypotheses.map((h) => ({
      ...h,
      supporting: h.supporting.filter((id) => allowedAssertions.has(id)),
      contradicting: h.contradicting.filter((id) => allowedAssertions.has(id)),
      currentSupporting: h.currentSupporting.filter((id) =>
        allowedAssertions.has(id),
      ),
      currentContradicting: h.currentContradicting.filter((id) =>
        allowedAssertions.has(id),
      ),
    }));
    return {
      ...dto,
      workspaceId: this.options.workspaceId,
      revision,
    };
  }
  async readLegacy(actor: ActorRef) {
    const events = await this.options.ledger.readAll();
    const filtered = await this.readableEvents(events, actor);
    return { ...buildOntologyWorkspaceReadDto(filtered), sourceHighWaterMark: events.length };
  }
  private async readableEvents(events: KnowledgeEvent[], actor: ActorRef, revision = events.length): Promise<KnowledgeEvent[]> {
    actorRefSchema.parse(actor);
    if (actor.kind !== "human")
      throw new KnowledgeCommandError(
        "Knowledge reads require an authenticated human session.",
      );
    const denied = new Set<string>();
    const allowedAssertions = new Set<string>();
    const resolvedCitations = new Set<string>();
    const verifiedTableSnapshots = new Map<string, boolean>();
    const readableTableNotices = new Set<string>();
    for (const event of events) {
      if (event.type === "knowledge.proposed") {
        try {
          for (const citation of event.payload.evidence) {
            const key = JSON.stringify(citation);
            if (resolvedCitations.has(key)) continue;
            await this.options.resolveCitation(citation, actor);
            resolvedCitations.add(key);
          }
          allowedAssertions.add(event.payload.assertionId);
        } catch {
          event.payload.evidence.forEach((e) => denied.add(e.evidenceId));
        }
      }
      if (
        event.type === "evidence.ingested" &&
        this.options.authorizeEvidence
      ) {
        try {
          await this.options.authorizeEvidence(event.payload.evidenceId, actor);
        } catch {
          denied.add(event.payload.evidenceId);
        }
      }
      if (event.type === "knowledge.table.source_changed" && this.options.readTableSnapshot) {
        const { prior, current, workspaceId } = event.payload;
        if (workspaceId !== this.options.workspaceId) continue;
        const readable = async (ref: typeof prior | typeof current) => {
          const key = JSON.stringify([ref.evidenceId, ref.extractionId, ref.sourceContentHash, ref.extractionContentHash]);
          const cached = verifiedTableSnapshots.get(key);
          if (cached !== undefined) return cached;
          let verified = false;
          try {
            const snapshot = await this.options.readTableSnapshot!(ref.evidenceId, ref.extractionId, actor);
            verified = snapshot.artifact.sourceContentHash === ref.sourceContentHash &&
              snapshot.extractionContentHash === ref.extractionContentHash;
          } catch {
            // Inaccessible sources must not disclose notices.
          }
          verifiedTableSnapshots.set(key, verified);
          return verified;
        };
        if (await readable(prior) && await readable(current)) readableTableNotices.add(event.id);
      }
    }
    if ((await this.options.ledger.readAll()).length !== revision)
      throw new ConcurrencyConflictError(
        "Knowledge read changed during authority validation; retry.",
      );
    for (const event of events)
      if (
        event.type === "knowledge.proposed" &&
        event.payload.evidence.some((e) => denied.has(e.evidenceId))
      )
        allowedAssertions.delete(event.payload.assertionId);
    return events.filter((event) => {
      if (event.type === "knowledge.table.source_changed")
        return readableTableNotices.has(event.id) &&
          !denied.has(event.payload.prior.evidenceId) && !denied.has(event.payload.current.evidenceId);
      if (event.type === "knowledge.proposed")
        return (
          allowedAssertions.has(event.payload.assertionId) &&
          !event.payload.evidence.some((e) => denied.has(e.evidenceId))
        );
      if (event.type === "knowledge.source.lineage")
        return !denied.has(event.payload.evidenceId);
      if (event.type === "knowledge.mention.bound")
        return allowedAssertions.has(event.payload.assertionId);
      if (event.type === "investigation.membership.changed")
        return event.payload.targetKind === "evidence"
          ? !denied.has(event.payload.targetId)
          : event.payload.targetKind === "knowledge"
            ? allowedAssertions.has(event.payload.targetId)
            : true;
      if (event.type === "assertion.proposed")
        return !denied.has(event.payload.evidenceId);
      return true;
    });
  }
  async execute(
    input: unknown,
    actorInput: ActorRef,
  ): Promise<KnowledgeEvent[]> {
    try {
      return await this.executeValidated(input, actorInput);
    } catch (error) {
      if (error instanceof ConcurrencyConflictError) throw error;
      if (error instanceof z.ZodError)
        throw new KnowledgeCommandError(
          "Invalid knowledge command. Check required fields, supported types and source references.",
        );
      if (error instanceof KnowledgeCommandError) throw error;
      throw new KnowledgeCommandError(
        "Knowledge command failed validation or evidence authorization.",
      );
    }
  }
  private async executeValidated(
    input: unknown,
    actorInput: ActorRef,
  ): Promise<KnowledgeEvent[]> {
    const actor = actorRefSchema.parse(actorInput);
    if (actor.kind !== "human")
      throw new KnowledgeCommandError(
        "Knowledge decisions require an authenticated human session.",
      );
    const command = knowledgeCommandSchema.parse(input);
    const streamId = `knowledge-decision:${command.decisionId}`;
    const scoped = command.action === "review"
      ? await this.options.ledger.readKnowledgeReviewSnapshot?.(streamId) : undefined;
    const events = scoped?.entries.map(({ event }) => event) ?? await this.options.ledger.readAll();
    const head = scoped ?? ledgerWatermarkFromEvents(events);
    const citationSnapshot = { events, head };
    const receipt = events.filter((e) => e.streamId === streamId);
    const fingerprint = hash({
      command,
      actor,
      workspaceId: this.options.workspaceId,
    });
    if (receipt.length && receipt[0]!.context.correlationId !== fingerprint)
      throw new ConcurrencyConflictError(
        "Decision identity already has different content.",
      );
    if (!receipt.length && head.revision !== command.expectedRevision)
      throw new ConcurrencyConflictError(
        "Knowledge decision is stale; refresh before reviewing.",
      );
    const historical = receipt.length
      ? scoped?.entries.filter(({ ordinal }) => ordinal < command.expectedRevision).map(({ event }) => event)
        ?? events.slice(0, command.expectedRevision)
      : events;
    const usDateOrder = usesUSDateOrder(historical, this.options.workspaceId);
    const dto = buildGraphProjection(historical).knowledge;
    const context = {
      actor,
      occurredAt: receipt[0]?.context.occurredAt ?? new Date().toISOString(),
      correlationId: fingerprint,
      coreVersion: "2",
      packVersions: { knowledge: dto.schema?.schemaId ?? investigationVocabulary.schemaId },
    };
    const batch: AppendableKnowledgeEvent[] = [];
    const emit = (
      type: KnowledgeV2Type,
      payload: unknown,
      causationId?: string,
    ) => {
      const parsed = knowledgePayloadSchemas[type].parse(payload);
      batch.push({
        type,
        version: 2,
        streamId,
        context: { ...context, ...(causationId ? { causationId } : {}) },
        payload: parsed,
      } as AppendableKnowledgeEvent);
    };
    const ensureCase = (caseId: string) => {
      if (!dto.cases.some((c) => c.caseId === caseId))
        throw new KnowledgeCommandError("Unknown investigation.");
    };
    const authorize = async (evidenceId: string) => {
      if (!this.options.authorizeEvidence)
        throw new KnowledgeCommandError("Evidence authority is unavailable.");
      await this.options.authorizeEvidence(evidenceId, actor);
    };
    switch (command.action) {
      case "extendSchema": {
        const base = dto.schema ?? investigationVocabulary;
        if (command.baseSchemaId !== base.schemaId) throw new ConcurrencyConflictError("Vocabulary preview is stale; refresh and inspect the addition again.");
        const nextId = `investigation.v${historical.filter(e => e.type === "knowledge.schema.recorded").length + (dto.schema ? 1 : 2)}`;
        let next;
        try { next = extendKnowledgeVocabulary(base, command.addition, nextId); }
        catch (error) { throw new KnowledgeCommandError(error instanceof Error ? error.message : "Invalid additive vocabulary change."); }
        if (!dto.schema) emit("knowledge.schema.recorded", base);
        emit("knowledge.schema.extended", { baseSchemaId: base.schemaId, schemaId: nextId, addition: command.addition, rationale: command.rationale, decisionId: command.decisionId });
        emit("knowledge.schema.recorded", next);
        break;
      }
      case "createCase":
        if (dto.cases.some((c) => c.caseId === command.caseId))
          throw new KnowledgeCommandError("Investigation already exists.");
        emit(
          "investigation.created",
          pick(command, ["caseId", "title", "question", "scope", "notes"]),
        );
        break;
      case "selectCase":
        if (command.caseId) ensureCase(command.caseId);
        emit("investigation.selected", { caseId: command.caseId });
        break;
      case "membership": {
        ensureCase(command.caseId);
        if (command.targetKind === "evidence")
          await authorize(command.targetId);
        if (command.targetKind === "knowledge") {
          const p = dto.proposals.find(
            (p) => p.assertionId === command.targetId,
          );
          if (!p) throw new KnowledgeCommandError("Unknown knowledge.");
          await this.validateCitationAuthority(p, actor);
        }
        if (command.targetKind === "entity") {
          const entity = dto.entities.find(
            (e) => e.entityId === command.targetId,
          );
          if (!entity) throw new KnowledgeCommandError("Unknown entity.");
          for (const p of dto.proposals.filter((p) =>
            entity.assertionIds.includes(p.assertionId),
          ))
            await this.validateCitationAuthority(p, actor);
        }
        emit(
          "investigation.membership.changed",
          pick(command, ["caseId", "targetKind", "targetId", "included"]),
        );
        break;
      }
      case "hypothesis":
        ensureCase(command.caseId);
        for (const assertionId of [
          ...command.supporting,
          ...command.contradicting,
        ]) {
          const p = dto.proposals.find((p) => p.assertionId === assertionId);
          if (!p)
            throw new KnowledgeCommandError("Unknown hypothesis evidence.");
          await this.validateCitationAuthority(p, actor);
        }
        emit(
          "investigation.hypothesis.recorded",
          pick(command, [
            "caseId",
            "hypothesisId",
            "statement",
            "supporting",
            "contradicting",
          ]),
        );
        break;
      case "propose": {
        if (!dto.schema)
          emit("knowledge.schema.recorded", investigationVocabulary);
        const seen = new Set(dto.proposals.map((p) => p.assertionId));
        const mentions = new Set(
          dto.proposals
            .filter((p) => p.kind === "entity")
            .map((p) => p.mentionId),
        );
        for (const p of command.proposals) {
          if (seen.has(p.assertionId))
            throw new KnowledgeCommandError(
              "Proposal identity already exists; edits require a new proposal.",
            );
          seen.add(p.assertionId);
          if (
            p.kind === "entity" &&
            mentions.has(p.mentionId) &&
            !dto.proposals.some(
              (prior) =>
                prior.assertionId === p.derivedFrom &&
                prior.mentionId === p.mentionId,
            )
          )
            throw new KnowledgeCommandError(
              "Source mention already exists; use a new mention for a replacement proposal.",
            );
          if (p.kind === "entity") mentions.add(p.mentionId);
          await this.validateEvidence(p, actor, usDateOrder);
          this.validateProvenance(p, historical);
          const current = dto.schema ?? investigationVocabulary;
          const priorSchema = p.provenance.kind === "provider" && historical.find(event =>
            event.type === "knowledge.schema.recorded" && event.payload.schemaId === p.schemaId);
          const vocabulary = p.schemaId === current.schemaId ? current
            : priorSchema && priorSchema.type === "knowledge.schema.recorded" ? priorSchema.payload : undefined;
          if (!vocabulary) throw new KnowledgeCommandError("Schema version is stale.");
          this.validateShape(p, { ...dto, schema: vocabulary }, false);
          if (
            p.derivedFrom &&
            !dto.proposals.some((prior) => prior.assertionId === p.derivedFrom)
          )
            throw new KnowledgeCommandError("Unknown original proposal.");
          emit("knowledge.proposed", p);
        }
        break;
      }
      case "review": {
        const ids = new Set<string>();
        const virtual = structuredClone(dto);
        // Entity acceptance within this bounded group may supply endpoints to later items.
        const ordered = [...command.reviews].sort(
          (a, b) =>
            Number(
              dto.proposals.find((p) => p.assertionId === b.assertionId)
                ?.kind === "entity",
            ) -
            Number(
              dto.proposals.find((p) => p.assertionId === a.assertionId)
                ?.kind === "entity",
            ),
        );
        for (const item of ordered) {
          if (ids.has(item.assertionId))
            throw new KnowledgeCommandError(
              "An assertion can be reviewed only once per decision.",
            );
          ids.add(item.assertionId);
          const p = dto.proposals.find(
            (p) => p.assertionId === item.assertionId,
          );
          if (!p || p.proposalEventId !== item.proposalEventId)
            throw new ConcurrencyConflictError("Proposal review is stale.");
          if (item.action === "accept") await this.validateEvidence(p, actor, usDateOrder, citationSnapshot);
          else await this.validateCitationAuthority(p, actor, citationSnapshot);
          if (item.action === "accept" || item.action === "reject") {
            if (p.reviewState !== "proposed")
              throw new ConcurrencyConflictError(
                "Proposal has already been reviewed.",
              );
          }
          if (
            ["withdraw", "supersede"].includes(item.action) &&
            p.reviewState !== "accepted"
          )
            throw new KnowledgeCommandError(
              "Only accepted knowledge can be withdrawn or superseded.",
            );
          if (item.action === "accept") {
            if (p.provenance.kind === "deterministic" && !p.subjectMentionId)
              throw new KnowledgeCommandError(
                "A deterministic number or date cannot be accepted without a subject. Propose a manual or provider fact that names the subject and predicate and is grounded in the same quotation.",
              );
            this.validateShape(p, virtual, true);
            await this.validateEndpoints(p, virtual, actor, citationSnapshot);
            if (!dto.schema || !p.schemaSnapshot) throw new KnowledgeCommandError("Review schema is stale.");
            const defined = dto.schema.predicates.find((entry) => entry.name === p.predicate && entry.kind === p.kind);
            if (!defined) throw new KnowledgeCommandError("Unknown vocabulary remains proposed until a reviewed schema supports it.");
            if (defined.valueType !== p.value.type) throw new KnowledgeCommandError("Unsupported predicate value type.");
            if (p.kind === "entity") {
              const entityId = item.entityId ?? `ent_${p.assertionId.slice(3)}`;
              const existing = virtual.entities.find(
                (e) => e.entityId === entityId,
              );
              if (existing && existing.entityType !== p.entityType)
                throw new KnowledgeCommandError(
                  "Entity binding type does not match.",
                );
              if (existing)
                for (const support of dto.proposals.filter((s) =>
                  existing.assertionIds.includes(s.assertionId),
                ))
                  await this.validateCitationAuthority(support, actor, citationSnapshot);
              const binding = {
                mentionId: p.mentionId!,
                entityId,
                entityType: p.entityType!,
                label: String(p.value.type !== "entity" ? p.value.value : ""),
                assertionId: p.assertionId,
                previousEntityId:
                  virtual.bindings.find(
                    (binding) => binding.mentionId === p.mentionId,
                  )?.entityId ?? null,
                rationale: item.rationale,
                decisionId: command.decisionId,
              };
              virtual.bindings = virtual.bindings.filter(
                (prior) => prior.mentionId !== binding.mentionId,
              );
              virtual.bindings.push(binding);
              if (!existing)
                virtual.entities.push({
                  entityId,
                  canonicalLabel: binding.label,
                  entityType: binding.entityType,
                  assertionIds: [p.assertionId],
                  caseIds: [],
                  evidenceIds: [],
                  independentSourceCount: 0,
                  sourceIndependence: "uncertain",
                });
              emit("knowledge.mention.bound", binding, p.proposalEventId);
            }
          }
          if (item.action === "supersede") {
            const replacement = virtual.proposals.find(
              (r) => r.assertionId === item.replacementId,
            );
            const acceptedInGroup = command.reviews.some(
              (r) =>
                r.assertionId === item.replacementId && r.action === "accept",
            );
            if (
              !replacement ||
              replacement.assertionId === p.assertionId ||
              (replacement.reviewState !== "accepted" && !acceptedInGroup)
            )
              throw new KnowledgeCommandError(
                "Correction requires an accepted replacement or its acceptance in the same decision.",
              );
            await this.validateCitationAuthority(replacement, actor, citationSnapshot);
          }
          emit(
            "knowledge.reviewed",
            {
              ...pick(item, [
                "assertionId",
                "proposalEventId",
                "action",
                "rationale",
              ]),
              ...(item.replacementId
                ? { replacementId: item.replacementId }
                : {}),
              decisionId: command.decisionId,
            },
            p.proposalEventId,
          );
        }
        break;
      }
      case "bind": {
        const p = dto.proposals.find(
          (p) =>
            p.assertionId === command.assertionId &&
            p.mentionId === command.mentionId &&
            p.reviewState === "accepted",
        );
        const previous = dto.bindings.find(
          (b) => b.mentionId === command.mentionId,
        );
        if (!p || previous?.entityId !== command.previousEntityId)
          throw new ConcurrencyConflictError(
            "Identity binding is stale or unsupported.",
          );
        await this.validateCitationAuthority(p, actor);
        const entity = dto.entities.find(
          (e) => e.entityId === command.entityId,
        );
        if (entity && entity.entityType !== p.entityType)
          throw new KnowledgeCommandError(
            "Entity binding type does not match.",
          );
        if (entity)
          for (const support of dto.proposals.filter((s) =>
            entity.assertionIds.includes(s.assertionId),
          ))
            await this.validateCitationAuthority(support, actor);
        emit(
          "knowledge.mention.bound",
          {
            ...pick(command, [
              "mentionId",
              "entityId",
              "previousEntityId",
              "assertionId",
              "rationale",
            ]),
            entityType: p.entityType,
            label: p.value.type !== "entity" ? String(p.value.value) : "",
            decisionId: command.decisionId,
          },
          p.proposalEventId,
        );
        break;
      }
      case "lineage":
        await authorize(command.evidenceId);
        emit(
          "knowledge.source.lineage",
          pick(command, [
            "evidenceId",
            "originId",
            "independence",
            "rationale",
          ]),
        );
        break;
      case "authorizeLocalExtraction":
        emit("knowledge.local_extraction.authorized", {
          workspaceId: this.options.workspaceId,
          decisionId: command.decisionId,
          posture: command.posture,
          externalProviders: "separately-approved",
          rationale: command.rationale,
        });
        break;
      case "setNumericDateOrder":
        emit("knowledge.numeric_date_order.set", { workspaceId: this.options.workspaceId, decisionId: command.decisionId, order: command.order, rationale: command.rationale });
        break;
      case "extractLocalLiterals": {
        this.assertLocalExtractionAuthorized(historical);
        if (command.citation.workspaceId !== this.options.workspaceId)
          throw new KnowledgeCommandError("Evidence belongs to another workspace.");
        await this.options.resolveCitation(command.citation, actor);
        if (!dto.schema) emit("knowledge.schema.recorded", investigationVocabulary);
        const schemaId = dto.schema?.schemaId ?? investigationVocabulary.schemaId;
        const proposals = planDeterministicLiteralProposals({
          workspaceId: this.options.workspaceId,
          schemaId,
          citation: command.citation,
          decisionId: command.decisionId,
        });
        if (proposals.length === 0)
          throw new KnowledgeCommandError("No verbatim number or date is grounded in the quotation.");
        if (proposals.length > 40)
          throw new KnowledgeCommandError("Quotation has more grounded literals than one decision can record.");
        const seen = new Set(dto.proposals.map((p) => p.assertionId));
        for (const p of proposals) {
          if (seen.has(p.assertionId))
            throw new KnowledgeCommandError("Proposal identity already exists; edits require a new proposal.");
          seen.add(p.assertionId);
          await this.validateEvidence(p, actor, usDateOrder);
          this.validateProvenance(p, historical);
          this.validateShape(p, dto, false);
          emit("knowledge.proposed", p);
        }
        break;
      }
      case "mapTable": {
        if (!this.options.readTableSnapshot) throw new KnowledgeCommandError("Table mapping requires stored extraction.");
        const load = async (evidenceId: string, extractionId: string) => {
          if (this.options.authorizeEvidence) await this.options.authorizeEvidence(evidenceId, actor);
          const snapshot = await this.options.readTableSnapshot!(evidenceId, extractionId, actor);
          const ingested = historical.find((event) => event.type === "evidence.ingested" && event.payload.evidenceId === evidenceId);
          const parsed = historical.find((event) => event.type === "ingestion.parse.completed" && event.payload.evidenceId === evidenceId && event.payload.parseJobId === extractionId);
          if (ingested?.type !== "evidence.ingested" || ingested.payload.contentHash !== snapshot.artifact.sourceContentHash ||
            snapshot.artifact.evidenceId !== evidenceId || snapshot.artifact.extractionId !== extractionId ||
            parsed?.type !== "ingestion.parse.completed" || parsed.payload.outputHash !== snapshot.extractionContentHash) {
            throw new KnowledgeCommandError("Stored table extraction does not match the ledger.");
          }
          return { ...snapshot, evidenceId, provenanceEventIds: [ingested.id, parsed.id] };
        };
        try {
          const current = await load(command.evidenceId, command.extractionId);
          const prior = command.priorEvidenceId && command.priorExtractionId
            ? await load(command.priorEvidenceId, command.priorExtractionId) : undefined;
          if (receipt.length) {
            for (const event of receipt) if (event.type === "knowledge.proposed")
              await this.validateCitationAuthority(event.payload, actor);
            if ((await this.options.ledger.readAll()).length !== events.length)
              throw new ConcurrencyConflictError("Knowledge authority changed during validation; refresh.");
            return receipt;
          }
          const after = tabularSheetFromArtifact(current.artifact, command.sheet, command.headerRow);
          const before = prior ? tabularSheetFromArtifact(prior.artifact, command.priorSheet ?? command.sheet, command.priorHeaderRow ?? command.headerRow) : undefined;
          assertTableMapping(after, command.bindings, command.keyColumns);
          if (before) assertTableMapping(before, command.bindings, command.keyColumns);
          const diff = diffTabularSnapshots(before, after, command.keyColumns);
          const schemaId = dto.schema?.schemaId ?? investigationVocabulary.schemaId;
          const cite = (row: TabularRow, column?: number) => {
            const snapshot = prior && before?.rows.includes(row) ? prior : current;
            const buildCitation = (target: { readonly passageIndex: number; readonly text: string; readonly locator: TabularRow["locator"] }) => {
              if (target.text.length > 10_000) throw new TableMappingError("A mapped row exceeds the citation limit.");
              return {
                workspaceId: this.options.workspaceId,
                evidenceId: snapshot.evidenceId,
                sourceContentHash: snapshot.artifact.sourceContentHash as `sha256:${string}`,
                extractionId: snapshot.artifact.extractionId,
                extractionContentHash: snapshot.extractionContentHash,
                locator: target.locator,
                provenanceEventIds: [...snapshot.provenanceEventIds],
                quote: target.text,
                passageIndex: target.passageIndex
              };
            };
            if (column !== undefined && row.chunks !== undefined) {
              const matching = row.chunks.filter((chunk) => chunk.cells.some((cell) => cell.column === column));
              if (matching.length > 1) {
                return matching.map((chunk) => buildCitation(chunk));
              }
              if (matching.length === 1) {
                return buildCitation(matching[0]!);
              }
            }
            return buildCitation(row);
          };
          const planned = planTableMappingProposals({
            decisionId: command.decisionId, workspaceId: this.options.workspaceId, schemaId,
            mapping: { sheet: command.sheet, headerRow: command.headerRow, keyColumns: command.keyColumns, bindings: command.bindings },
            diff, cite, usDateOrder,
            ...(command.rowStart === undefined ? {} : { rowStart: command.rowStart }),
            ...(command.rowEnd === undefined ? {} : { rowEnd: command.rowEnd })
          });
          const proposals = planned.proposals;
          const changeCount = planned.removed.length + planned.cleared.length;
          if (proposals.length + changeCount === 0) throw new KnowledgeCommandError("The table diff has no added, removed, or changed cells to propose.");
          if (proposals.length && !dto.schema) emit("knowledge.schema.recorded", investigationVocabulary);
          if (proposals.length + changeCount + batch.length > 100) throw new KnowledgeCommandError("Table mapping exceeds one ledger batch. Pass rowStart and rowEnd to map a page of rows.");
          if (prior && before && changeCount) {
            if (planned.removed.length && current.artifact.format === "xlsx" &&
              !current.artifact.tableHeaders?.some(header => header.sheet === after.sheet && header.headerRow === after.headerRow)) {
              throw new TableMappingError("Re-extract the current workbook before verifying removed rows.");
            }
            const ref = (snapshot: typeof current, table: typeof after) => ({
              evidenceId: snapshot.evidenceId, extractionId: snapshot.artifact.extractionId,
              sourceContentHash: snapshot.artifact.sourceContentHash, extractionContentHash: snapshot.extractionContentHash,
              provenanceEventIds: snapshot.provenanceEventIds, sheet: table.sheet, headerRow: table.headerRow
            });
            const priorRef = ref(prior, before);
            const currentRef = ref(current, after);
            const notice = { workspaceId: this.options.workspaceId, decisionId: command.decisionId, keyColumns: command.keyColumns };
            for (const { row } of planned.removed)
              emit("knowledge.table.source_changed", { ...notice, kind: "row-removed",
                prior: { ...priorRef, passageIndex: row.passageIndex }, priorRow: row.row, current: currentRef });
            for (const { before: previous, after: next, column } of planned.cleared)
              emit("knowledge.table.source_changed", { ...notice, kind: "cell-cleared",
                prior: { ...priorRef, passageIndex: previous.passageIndex }, priorRow: previous.row,
                current: { ...currentRef, passageIndex: next.passageIndex }, currentRow: next.row, column });
          }
          const seen = new Set(dto.proposals.map((item) => item.assertionId));
          for (const proposal of proposals) {
            if (seen.has(proposal.assertionId)) throw new KnowledgeCommandError("Proposal identity already exists; edits require a new proposal.");
            seen.add(proposal.assertionId);
            await this.validateEvidence(proposal, actor, usDateOrder);
            this.validateProvenance(proposal, historical);
            this.validateShape(proposal, dto, false);
            emit("knowledge.proposed", proposal);
          }
        } catch (error) {
          if (error instanceof TableMappingError) throw new KnowledgeCommandError(error.message);
          throw error;
        }
        break;
      }
    }
    if (!hasAtomicAppendBatch(this.options.ledger))
      throw new KnowledgeCommandError(
        "Atomic knowledge decisions are unavailable.",
      );
    const revision = this.options.ledger.readTail
      ? (await this.options.ledger.readTail(head.revision, head)).revision
      : (await this.options.ledger.readAll()).length;
    if (revision !== head.revision)
      throw new ConcurrencyConflictError(
        "Knowledge authority or decision changed during validation; refresh.",
      );
    return this.options.ledger.appendBatch(batch, {
      decisionId: command.decisionId,
      expectedGlobalEventCount: command.expectedRevision,
    });
  }
  // Existing decisions retain their historical interpretation; all uses still resolve
  // canonical citations against current evidence authority. New writes validate grounding below.
  private async validateCitationAuthority(proposal: KnowledgeProposal, actor: ActorRef, snapshot?: KnowledgeCitationSnapshot) {
    if (
      proposal.workspaceId !== this.options.workspaceId ||
      proposal.evidence.some((e) => e.workspaceId !== this.options.workspaceId)
    )
      throw new KnowledgeCommandError("Evidence belongs to another workspace.");
    const passages: (void | string)[] = [];
    for (const citation of proposal.evidence)
      passages.push(await (snapshot ? this.options.resolveCitation(citation, actor, snapshot) : this.options.resolveCitation(citation, actor)));
    return passages;
  }
  private async validateEvidence(proposal: KnowledgeProposal, actor: ActorRef, usDateOrder: boolean, snapshot?: KnowledgeCitationSnapshot) {
    const passages = await this.validateCitationAuthority(proposal, actor, snapshot);
    const grounded = (value: KnowledgeValue) => {
      if (value.type === "entity") return;
      if (proposal.evidence.some(({ quote, startUtf16 }, index) =>
        (value.type !== "date" || !value.normalization || value.normalization.citationIndex === index) &&
        matchGroundedValue(value, quote, usDateOrder, passages[index] ?? undefined, startUtf16) !== undefined)) {
        return;
      }
      if (value.type === "string" && isGroundedInContiguousTableCellChunks(value, proposal.evidence, passages, usDateOrder)) {
        return;
      }
      throw new KnowledgeCommandError(
        "Proposed value is not grounded in its source quotation.",
      );
    };
    grounded(proposal.value);
    for (const attribute of proposal.attributes ?? [])
      grounded(attribute.value);
    for (const time of [proposal.occurredTime, proposal.publicationTime])
      if (time) {
        grounded({ type: "date", value: time.start, ...(time.startNormalization ? { normalization: time.startNormalization } : {}) });
        if (time.end) grounded({ type: "date", value: time.end, ...(time.endNormalization ? { normalization: time.endNormalization } : {}) });
      }
  }
  private async validateEndpoints(
    p: KnowledgeProposal,
    dto: KnowledgeWorkspaceDto,
    actor: ActorRef,
    snapshot: KnowledgeCitationSnapshot,
  ) {
    const mentions = [
      p.subjectMentionId,
      p.value.type === "entity" ? p.value.mentionId : undefined,
      ...(p.participants ?? []).map((participant) => participant.mentionId),
      ...(p.attributes ?? []).map((attribute) =>
        attribute.value.type === "entity"
          ? attribute.value.mentionId
          : undefined,
      ),
    ].filter((mention): mention is string => !!mention);
    for (const mention of new Set(mentions)) {
      const binding = dto.bindings.find((b) => b.mentionId === mention);
      const support = dto.proposals.find(
        (proposal) => proposal.assertionId === binding?.assertionId,
      );
      if (!binding || !support)
        throw new KnowledgeCommandError(
          "Endpoint identity lacks source provenance.",
        );
      await this.validateCitationAuthority(support, actor, snapshot);
      if (
        !p.evidence.some((citation) =>
          matchGroundedText(binding.label, citation.quote) !== undefined,
        )
      )
        throw new KnowledgeCommandError(
          "Endpoint identity is not grounded in the selected source quotations.",
        );
    }
  }
  private validateShape(
    p: KnowledgeProposal,
    dto: KnowledgeWorkspaceDto,
    accept: boolean,
  ) {
    if (
      p.kind === "entity" &&
      (!p.mentionId || !p.entityType || p.value.type !== "string")
    )
      throw new KnowledgeCommandError(
        "Entity proposal requires a source mention, entity type, and string label.",
      );
    if ((p.kind === "fact" || p.kind === "relationship") && !p.subjectMentionId) {
      const unattachedLiteral = p.provenance.kind === "deterministic" && p.kind === "fact";
      if (!unattachedLiteral)
        throw new KnowledgeCommandError(
          "Fact and relationship proposals require a subject mention.",
        );
    }
    if (p.kind === "relationship" && p.value.type !== "entity")
      throw new KnowledgeCommandError(
        "Relationship requires an entity endpoint.",
      );
    if (p.kind === "occurrence" && (!p.occurrenceId || !p.participants?.length))
      throw new KnowledgeCommandError(
        "Occurrence requires identity and evidence-backed participants.",
      );
    this.validateProvenanceShape(p);
    const vocabulary = dto.schema ?? investigationVocabulary;
    const predicate = vocabulary.predicates.find(
      (v) => v.name === p.predicate && v.kind === p.kind,
    );
    if (accept && !predicate)
      throw new KnowledgeCommandError(
        "Unknown vocabulary remains proposed until a reviewed schema supports it.",
      );
    if (predicate && predicate.valueType !== p.value.type)
      throw new KnowledgeCommandError("Unsupported predicate value type.");
    if (
      accept &&
      p.entityType &&
      !vocabulary.entityTypes.includes(p.entityType)
    )
      throw new KnowledgeCommandError("Unsupported entity type vocabulary.");
    if (!accept) return;
    if (p.kind === "entity" && predicate?.fromTypes.length && !predicate.fromTypes.includes(p.entityType!))
      throw new KnowledgeCommandError("Unsupported entity label type.");
    const requireMention = (mentionId: string) => {
      const binding = dto.bindings.find((b) => b.mentionId === mentionId);
      if (!binding)
        throw new KnowledgeCommandError(
          "Relationship/participant endpoint requires a reviewed entity binding.",
        );
      return binding;
    };
    if (p.subjectMentionId) {
      const b = requireMention(p.subjectMentionId);
      if (
        predicate?.fromTypes.length &&
        !predicate.fromTypes.includes(b.entityType)
      )
        throw new KnowledgeCommandError("Unsupported subject endpoint type.");
    }
    if (p.value.type === "entity") {
      const b = requireMention(p.value.mentionId);
      if (
        predicate?.toTypes.length &&
        !predicate.toTypes.includes(b.entityType)
      )
        throw new KnowledgeCommandError("Unsupported object endpoint type.");
    }
    for (const participant of p.participants ?? []) {
      const binding = requireMention(participant.mentionId);
      if (predicate?.fromTypes.length && p.kind === "occurrence" && !predicate.fromTypes.includes(binding.entityType))
        throw new KnowledgeCommandError("Unsupported occurrence participant type.");
    }
    for (const attribute of p.attributes ?? []) {
      const v = vocabulary.predicates.find(
        (v) => v.name === attribute.predicate && v.kind === "fact",
      );
      if (!v || v.valueType !== attribute.value.type)
        throw new KnowledgeCommandError(
          "Unsupported attribute vocabulary or type.",
        );
      if (v.fromTypes.length) throw new KnowledgeCommandError("An occurrence attribute cannot use a fact restricted to entity subjects.");
      if (attribute.value.type === "entity")
        requireMention(attribute.value.mentionId);
    }
  }
  private validateProvenance(proposal: KnowledgeProposal, events: readonly KnowledgeEvent[]) {
    this.validateProvenanceShape(proposal);
    if (proposal.provenance.kind === "deterministic") this.assertLocalExtractionAuthorized(events);
  }
  private assertLocalExtractionAuthorized(events: readonly KnowledgeEvent[]) {
    const policy = activeLocalExtractionPolicy(events, this.options.workspaceId);
    if (policy.posture !== "local-only")
      throw new KnowledgeCommandError(
        "Local extraction requires a current workspace local-only authorization. It does not authorize an external provider.",
      );
  }
  private validateProvenanceShape(proposal: KnowledgeProposal) {
    const provenance = proposal.provenance;
    if (provenance.kind === "provider") {
      if (!provenance.invocationId || !provenance.outputHash || !provenance.provider || !provenance.model || !provenance.promptVersion)
        throw new KnowledgeCommandError("Provider proposals require invocation, output hash, provider, model, and prompt version.");
    }
    if (provenance.kind !== "deterministic") return;
    if (proposal.kind !== "fact" || (proposal.predicate !== "amount" && proposal.predicate !== "date"))
      throw new KnowledgeCommandError("Deterministic proposals are limited to quoted numbers and dates.");
    if (proposal.subjectMentionId || proposal.mentionId || proposal.entityType || proposal.modelScore !== undefined)
      throw new KnowledgeCommandError("Deterministic proposals cannot classify an identity, a rate, or a subject.");
    if (proposal.value.type === "number" && proposal.value.unit)
      throw new KnowledgeCommandError("Deterministic proposals cannot classify an identity, a rate, or a subject.");
    if (provenance.invocationId || provenance.outputHash || provenance.provider || provenance.model || provenance.promptVersion)
      throw new KnowledgeCommandError("Deterministic proposals cannot claim provider provenance.");
    if (proposal.predicate === "amount" && proposal.value.type !== "number")
      throw new KnowledgeCommandError("Deterministic amount proposals require a number with no unit.");
    if (proposal.predicate === "date" && proposal.value.type !== "date")
      throw new KnowledgeCommandError("Deterministic date proposals require a grounded date.");
  }
}
function assertTableMapping(sheet: TabularSheet, bindings: readonly TableBinding[], keyColumns: readonly number[]) {
  if (bindings.filter((binding) => binding.kind === "entity").length !== 1) {
    throw new TableMappingError("Table mapping requires one entity column.");
  }
  for (const binding of bindings) {
    if (binding.column < sheet.columnStart || binding.column > sheet.columnEnd || sheet.headers[binding.column - sheet.columnStart] !== binding.header) {
      throw new TableMappingError("Stored headers do not match the approved mapping.");
    }
  }
  for (const column of keyColumns) {
    if (column < sheet.columnStart || column > sheet.columnEnd) throw new TableMappingError("A row key is outside the stored sheet.");
  }
}

function isGroundedInContiguousTableCellChunks(
  value: Extract<KnowledgeValue, { type: "string" }>,
  citations: readonly KnowledgeCitation[],
  passages: readonly (void | string)[],
  usDateOrder: boolean
): boolean {
  if (citations.length < 2) return false;
  const first = citations[0]!;
  const firstLoc = first.locator;
  if (
    (firstLoc.kind !== "csv" && firstLoc.kind !== "xlsx") ||
    !("headerRow" in firstLoc) ||
    firstLoc.chunkIndex === undefined ||
    firstLoc.chunkCount === undefined ||
    firstLoc.chunkCount <= 1
  ) {
    return false;
  }
  const candidateColumns = new Set(firstLoc.cells.map((cell) => cell.column));
  if (candidateColumns.size === 0) return false;
  for (let index = 0; index < citations.length; index += 1) {
    const citation = citations[index]!;
    const loc = citation.locator;
    const resolvedPassage = passages[index];
    if (
      citation.evidenceId !== first.evidenceId ||
      citation.extractionId !== first.extractionId ||
      citation.extractionContentHash !== first.extractionContentHash ||
      loc.kind !== firstLoc.kind ||
      !("headerRow" in loc) ||
      loc.sheet !== firstLoc.sheet ||
      loc.headerRow !== firstLoc.headerRow ||
      loc.row !== firstLoc.row ||
      loc.chunkCount !== firstLoc.chunkCount ||
      loc.chunkIndex !== firstLoc.chunkIndex + index
    ) {
      return false;
    }
    if (resolvedPassage !== undefined && !resolvedPassage.includes(citation.quote)) {
      return false;
    }
    const colsInChunk = new Set(loc.cells.map((cell) => cell.column));
    for (const col of [...candidateColumns]) {
      if (!colsInChunk.has(col)) candidateColumns.delete(col);
    }
    if (candidateColumns.size === 0) return false;
  }
  for (const column of candidateColumns) {
    const parts: string[] = [];
    let valid = true;
    for (let index = 0; index < citations.length; index += 1) {
      const citation = citations[index]!;
      const loc = citation.locator;
      if ((loc.kind !== "csv" && loc.kind !== "xlsx") || !("cells" in loc)) {
        valid = false;
        break;
      }
      const matchingCells = loc.cells.filter((cell) => cell.column === column);
      if (matchingCells.length === 0) {
        valid = false;
        break;
      }
      for (const cell of matchingCells) {
        const line = `${cell.header}: ${cell.value}`;
        const resolvedPassage = passages[index];
        if (!citation.quote.includes(line) || (resolvedPassage !== undefined && !resolvedPassage.includes(line))) {
          valid = false;
          break;
        }
        parts.push(cell.value);
      }
      if (!valid) break;
    }
    if (valid) {
      const combined = parts.join("");
      if (matchGroundedValue(value, combined, usDateOrder, combined) !== undefined) {
        return true;
      }
    }
  }
  return false;
}

function pick<T extends object>(
  value: T,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(
    keys
      .filter((k) => k in value)
      .map((k) => [k, (value as Record<string, unknown>)[k]]),
  );
}
function hash(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_k, v: unknown) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.entries(v).sort(([a], [b]) => a.localeCompare(b)),
            )
          : v,
      ),
    )
    .digest("hex");
}
