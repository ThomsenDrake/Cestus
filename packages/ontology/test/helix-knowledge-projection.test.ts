import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryHelixGraphTransport,
  sha256ContentHash,
  type ContentHash
} from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../src/blob-store.js";
import type { AppendableKnowledgeEvent } from "../src/contracts.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import { extractionMediaType, localExtractorIdentity } from "../src/extraction-contracts.js";
import { CESTUS_HELIX_ALLOWLIST, createCestusHelixWriter, readOntologyWorkspaceFromHelix, rebuildHelixFromLedger, syncLedgerToHelix } from "../src/helix-adapter.js";
import { helixPassageStableKey } from "../src/helix-knowledge-replay.js";
import { helixEntityLabels } from "../src/helix-schema.js";
import { i4EntityTypeAdditions, type KnowledgeCitation, type KnowledgeProposal } from "../src/knowledge-contracts.js";
import { KnowledgeService } from "../src/knowledge-service.js";

const actor = { id: "actor_test", kind: "human" as const, label: "Test Investigator" };
const quote = "On 2024-03-14 Baker Agency awarded contract IGSA-14 to Ada Morales for 48 dollars per diem.";
const evidenceId = "ev_doc_fixture";
const parseJobId = "parse_001";
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function ctx(correlationId: string) {
  return { actor, occurredAt: "2026-11-28T00:00:00.000Z", correlationId, coreVersion: "0.1.0", packVersions: { core: "0.1.0" } };
}

describe("version-2 knowledge projection", () => {
  it("rejects an ungrounded literal, accepts a grounded fixture, and rebuilds the same entity and passage", async () => {
    const ledger = new InMemoryEventLedger();
    const dir = mkdtempSync(join(tmpdir(), "cestus-knowledge-helix-"));
    tempDirs.push(dir);
    const blobStore = new FileBlobStore(join(dir, "blobs"));
    const derivativeStore = new FileBlobStore(join(dir, "derivatives"));
    const storedBlob = await blobStore.put(Buffer.from(quote, "utf8"));
    const extractionArtifact = {
      schemaVersion: "evidence-extraction.v1" as const,
      extractionId: parseJobId,
      evidenceId,
      sourceContentHash: storedBlob.contentHash,
      extractor: { ...localExtractorIdentity },
      format: "text" as const,
      text: quote,
      passages: [{ locator: { kind: "text" as const, block: 1, start: 0, end: quote.length }, text: quote }]
    };
    const storedDerivative = await derivativeStore.put(Buffer.from(JSON.stringify(extractionArtifact), "utf8"));
    const providerJson = JSON.stringify({
      proposals: [{ kind: "entity", entityType: "person", value: "Ada Morales", quote }]
    });
    const storedProvider = await derivativeStore.put(Buffer.from(providerJson, "utf8"));

    await ledger.append({
      type: "evidence.ingested", version: 1, streamId: `evidence_${evidenceId}`, context: ctx("corr_ev"),
      payload: {
        evidenceId,
        source: { kind: "file", label: "fixture.txt", uri: "file:///synthetic/fixture.txt" },
        contentHash: storedBlob.contentHash,
        mediaType: "text/plain",
        sizeBytes: storedBlob.sizeBytes
      }
    } as AppendableKnowledgeEvent<"evidence.ingested">);
    const parsed = await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: `ingestion_parse_${parseJobId}`, context: ctx("corr_parse"),
      payload: {
        parseJobId, sourceCollectionId: "src_fixture", importBatchId: "imp_fixture", evidenceId, lane: "local", parser: { ...localExtractorIdentity },
        outputHash: storedDerivative.contentHash, outputMediaType: extractionMediaType, completedAt: "2026-11-28T00:01:00.000Z"
      }
    } as AppendableKnowledgeEvent<"ingestion.parse.completed">);

    const citation: KnowledgeCitation = {
      workspaceId: "ws_fixture",
      evidenceId,
      sourceContentHash: storedBlob.contentHash,
      extractionId: parseJobId,
      extractionContentHash: storedDerivative.contentHash,
      locator: { kind: "text", block: 1, start: 0, end: quote.length },
      provenanceEventIds: [parsed.id],
      quote,
      passageIndex: 0
    };
    const sourceHashes = new Map([[evidenceId, storedBlob.contentHash]]);
    const service = new KnowledgeService({
      ledger,
      workspaceId: "ws_fixture",
      authorizeEvidence: async (id) => {
        expect(id).toBe(evidenceId);
      },
      resolveCitation: async (ref) => {
        if (sourceHashes.get(ref.evidenceId) !== ref.sourceContentHash || !quote.includes(ref.quote)) {
          throw new Error("Citation is not in the stored passage.");
        }
      }
    });
    const decide = async (input: Record<string, unknown>) => service.execute(
      { decisionId: `d_${Math.random().toString(36).slice(2)}`, expectedRevision: (await service.read()).revision, ...input },
      actor
    );

    const providerPerson = proposal("as_ada", {
      kind: "entity", predicate: "name", mentionId: "m_ada", entityType: "person",
      value: { type: "string", value: "Ada Morales" },
      provenance: {
        kind: "provider", invocationId: "inv_fixture", outputHash: storedProvider.contentHash,
        provider: "fixture-provider", model: "fixture-model", promptVersion: "knowledge-extraction-prompt.v2"
      }
    }, citation);
    await decide({ action: "propose", proposals: [providerPerson] });
    const beforeReview = await service.read();
    expect(beforeReview.proposals.find((item) => item.assertionId === "as_ada")).toMatchObject({ reviewState: "proposed" });
    expect(beforeReview.entities).toEqual([]);
    expect((await derivativeStore.get(storedProvider.contentHash)).toString("utf8")).toBe(providerJson);

    const transport = new InMemoryHelixGraphTransport();
    const rebuildInput = { transport, databaseName: "ws_fixture", events: await ledger.readAll(), blobStore, derivativeStore };
    await rebuildHelixFromLedger(rebuildInput);
    const beforeAccept = createCestusHelixWriter(transport, "ws_fixture");
    expect((await beforeAccept.findNodesByLabel("Person")).map((node) => node.properties.entityId)).toEqual([]);
    expect(await beforeAccept.findNodesByLabel("Assertion")).toEqual([]);
    expect(await beforeAccept.findEdgesByLabel("CITES")).toEqual([]);

    await expect(decide({
      action: "propose",
      proposals: [proposal("as_not_in_quote", {
        kind: "fact", predicate: "amount", subjectMentionId: "m_ada",
        value: { type: "number", value: 99 }, provenance: { kind: "manual" }
      }, citation)]
    })).rejects.toThrow(/ground/);

    await decide({
      action: "propose",
      proposals: [
        proposal("as_wrong_person", {
          kind: "entity", predicate: "name", mentionId: "m_wrong", entityType: "person",
          value: { type: "string", value: "Baker Agency" }, provenance: { kind: "manual" }
        }, citation),
        proposal("as_baker", {
          kind: "entity", predicate: "name", mentionId: "m_baker", entityType: "agency",
          value: { type: "string", value: "Baker Agency" }, provenance: { kind: "manual" }
        }, citation),
        proposal("as_igsa", {
          kind: "entity", predicate: "name", mentionId: "m_igsa", entityType: "contract",
          value: { type: "string", value: "IGSA-14" }, provenance: { kind: "manual" }
        }, citation),
        proposal("as_amount_rejected", {
          kind: "fact", predicate: "amount", subjectMentionId: "m_igsa",
          value: { type: "number", value: 48 }, provenance: { kind: "manual" }
        }, citation)
      ]
    });
    const rejectedAmount = (await service.read()).proposals.find((item) => item.assertionId === "as_amount_rejected")!;
    const wrongPerson = (await service.read()).proposals.find((item) => item.assertionId === "as_wrong_person")!;
    await decide({
      action: "review",
      reviews: [
        { assertionId: wrongPerson.assertionId, proposalEventId: wrongPerson.proposalEventId, action: "reject", rationale: "Baker Agency is the agency, not a person." },
        { assertionId: rejectedAmount.assertionId, proposalEventId: rejectedAmount.proposalEventId, action: "reject", rationale: "The number is grounded, but this attachment is not accepted." }
      ]
    });
    await decide({
      action: "propose",
      proposals: [
        proposal("as_date", {
          kind: "fact", predicate: "date", subjectMentionId: "m_ada",
          value: { type: "date", value: "2024-03-14" }, provenance: { kind: "manual" }
        }, citation),
        proposal("as_amount", {
          kind: "fact", predicate: "amount", subjectMentionId: "m_igsa",
          value: { type: "number", value: 48 }, provenance: { kind: "manual" }
        }, citation),
        proposal("as_awarded", {
          kind: "relationship", predicate: "awarded", subjectMentionId: "m_baker",
          value: { type: "entity", mentionId: "m_igsa" }, provenance: { kind: "manual" }
        }, citation),
        proposal("as_occurrence", {
          kind: "occurrence", predicate: "award", occurrenceId: "occ_award",
          value: { type: "string", value: "awarded" }, provenance: { kind: "manual" },
          participants: [{ role: "agreement", mentionId: "m_igsa" }],
          occurredTime: { start: "2024-03-14", uncertain: false }
        }, citation),
        proposal("as_rate", {
          kind: "fact", predicate: "amount", subjectMentionId: "m_igsa",
          value: { type: "number", value: 48, unit: "per diem" },
          provenance: providerPerson.provenance
        }, citation)
      ]
    });
    const current = await service.read();
    const reviewOf = (assertionId: string, action: "accept" | "reject") => {
      const item = current.proposals.find((proposal) => proposal.assertionId === assertionId)!;
      return { assertionId, proposalEventId: item.proposalEventId, action, rationale: "The quoted literal was reviewed by a person." };
    };
    const beforeAcceptance = await ledger.readAll();
    await rebuildHelixFromLedger({ ...rebuildInput, events: beforeAcceptance });
    const review = await decide({
      action: "review",
      reviews: ["as_ada", "as_baker", "as_igsa", "as_date", "as_amount", "as_awarded"].map((assertionId) => reviewOf(assertionId, "accept"))
    });
    const forbiddenRead = vi.spyOn(ledger, "readAll").mockRejectedValue(new Error("Acceptance sync read historical events."));
    try {
      await syncLedgerToHelix({
        transport, databaseName: rebuildInput.databaseName, ledger,
        blobStore: { get: async () => { throw new Error("Acceptance sync read a historical original."); } },
        derivativeStore: { get: async () => { throw new Error("Acceptance sync read a historical derivative."); } }
      });
      expect(forbiddenRead).not.toHaveBeenCalled();
    } finally {
      forbiddenRead.mockRestore();
    }
    const clean = new InMemoryHelixGraphTransport();
    await rebuildHelixFromLedger({ ...rebuildInput, transport: clean, events: [...beforeAcceptance, ...review] });
    expect(await graphSnapshot(transport)).toEqual(await graphSnapshot(clean));
    const accepted = await service.read();
    expect(accepted.entities.map((entity) => [entity.entityId, entity.entityType]).sort()).toEqual([
      ["ent_ada", "person"],
      ["ent_baker", "agency"],
      ["ent_igsa", "contract"]
    ]);
    expect(accepted.proposals.find((item) => item.assertionId === "as_rate")?.reviewState).toBe("proposed");
    expect(accepted.proposals.find((item) => item.assertionId === "as_wrong_person")?.reviewState).toBe("rejected");

    const passageKey = helixPassageStableKey(evidenceId, parseJobId, 0);
    await decide({ action: "review", reviews: [reviewOf("as_occurrence", "accept")] });
    await decide({ action: "createCase", caseId: "case_fixture", title: "Fixture", question: "What was awarded?", scope: "Synthetic", notes: "" });
    await decide({ action: "membership", caseId: "case_fixture", targetKind: "evidence", targetId: evidenceId, included: true });
    await decide({ action: "membership", caseId: "case_fixture", targetKind: "knowledge", targetId: "as_occurrence", included: true });
    await decide({ action: "hypothesis", caseId: "case_fixture", hypothesisId: "hyp_fixture",
      statement: "There may be a related award.", supporting: [], contradicting: [] });
    const first = await rebuildHelixFromLedger({ ...rebuildInput, events: await ledger.readAll() });
    const firstSignature = await projectionSignature(transport, storedBlob.contentHash);
    const second = await rebuildHelixFromLedger({ ...rebuildInput, events: await ledger.readAll() });
    const secondSignature = await projectionSignature(transport, storedBlob.contentHash);
    expect(second.fingerprint).toEqual(first.fingerprint);
    expect(secondSignature).toEqual(firstSignature);
    expect(secondSignature.entityIds).toEqual(["ent_ada", "ent_baker", "ent_igsa"]);
    expect(secondSignature.passageKeys).toEqual([passageKey]);
    expect(secondSignature.evidenceIds).toEqual([evidenceId]);
    expect(secondSignature.contentHashes).toEqual([storedBlob.contentHash]);
    expect(secondSignature.bound).toBe(3);
    expect(secondSignature.awarded).toBe(1);
    expect(secondSignature.relates).toBe(1);
    expect(secondSignature.facts).toContainEqual(expect.objectContaining({ predicate: "amount", value: 48 }));
    expect(secondSignature.facts.some((fact) => "unit" in fact && fact.unit === "per diem")).toBe(false);
    expect(secondSignature.quoteHashes).toContain(sha256ContentHash(quote));
    expect(first.fingerprint.nodeCountsByLabel).toMatchObject({
      Person: 1, Agency: 1, Contract: 1, Date: 2, Occurrence: 1, Matter: 1, Hypothesis: 1
    });
    expect(first.fingerprint.edgeCountsByLabel).toMatchObject({ HAS_DATE: 2, PARTICIPATED_IN: 1, MATTER_INCLUDES: 2 });
    const writer = createCestusHelixWriter(transport, "ws_fixture");
    const members = await writer.findEdgesByLabel("MATTER_INCLUDES");
    const membership = members.find((edge) => edge.toStableKey?.startsWith("assertion:as_occurrence:"));
    expect(membership?.fromStableKey).toBe("matter:case_fixture");
    expect(await writer.findEdgesByLabel("SUPPORTS_OCCURRENCE")).toEqual([
      expect.objectContaining({
        fromStableKey: membership?.toStableKey,
        toStableKey: "occurrence:occ_award",
        properties: expect.objectContaining({ evidenceId, contentHash: storedBlob.contentHash, authorityId: expect.any(String) })
      })
    ]);
    for (const label of ["Matter", "Hypothesis"]) {
      const [node] = await writer.findNodesByLabel(label);
      expect(node?.properties).toMatchObject({ authorityId: expect.any(String), sourceEventId: node?.properties.authorityId });
      expect(node?.properties).not.toHaveProperty("evidenceId");
      expect(node?.properties).not.toHaveProperty("contentHash");
    }
    expect(CESTUS_HELIX_ALLOWLIST.isAllowed("Hypothesis", "RELATES_TO", "Person")).toBe(false);
    expect(CESTUS_HELIX_ALLOWLIST.isAllowed("Matter", "MATTER_INCLUDES", "Hypothesis")).toBe(false);
    expect(CESTUS_HELIX_ALLOWLIST.isAllowed("Contract", "awarded", "Person")).toBe(false);
    expect((await readOntologyWorkspaceFromHelix({ transport, databaseName: "ws_fixture", ledger })).entities
      .map((entity) => entity.entityId)).toEqual(secondSignature.entityIds);
    for (const edge of await writer.findEdgesByLabel("HAS_DATE")) {
      expect(edge.properties).toMatchObject({ authorityId: expect.any(String), evidenceId, contentHash: storedBlob.contentHash });
    }

    const extractionId = "parse_ocr_fixture";
    const ocr = await derivativeStore.put(Buffer.from(JSON.stringify({ ...extractionArtifact, extractionId })));
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: `ingestion_parse_${extractionId}`, context: ctx("corr_ocr"),
      payload: {
        parseJobId: extractionId, sourceCollectionId: "src_fixture", importBatchId: "imp_fixture", evidenceId,
        lane: "provider", parser: { name: "synthetic-ocr", version: "1.0.0" },
        outputHash: ocr.contentHash, outputMediaType: extractionMediaType, completedAt: "2026-11-28T00:02:00.000Z"
      }
    } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
    const ocrInput = { ...rebuildInput, events: await ledger.readAll() };
    const ocrSync = await syncLedgerToHelix(ocrInput);
    expect(await projectionSignature(transport, storedBlob.contentHash)).toEqual(secondSignature);
    expect(await writer.findNodesByLabel("Occurrence")).toHaveLength(1);
    expect(await writer.findNodesByLabel("Date")).toHaveLength(2);
    expect(ocrSync).toMatchObject({ nodesInserted: 2, edgesInserted: 2 });
    expect((await readOntologyWorkspaceFromHelix({ transport, databaseName: "ws_fixture", ledger })).documents?.[0]?.passages)
      .toMatchObject([{ extractionId }]);
    const afterOcr = await graphSnapshot(transport);
    await rebuildHelixFromLedger(ocrInput);
    expect(await graphSnapshot(transport)).toEqual(afterOcr);

    const revisedEvidenceId = "ev_occurrence_revised";
    const revisedSource = await blobStore.put(Buffer.from(quote + "\n"));
    sourceHashes.set(revisedEvidenceId, revisedSource.contentHash);
    const revisedExtractionId = "parse_occurrence_revised";
    const revisedOutput = await derivativeStore.put(Buffer.from(JSON.stringify({
      ...extractionArtifact, evidenceId: revisedEvidenceId, sourceContentHash: revisedSource.contentHash,
      extractionId: revisedExtractionId
    })));
    await ledger.append({
      type: "evidence.ingested", version: 1, streamId: "evidence_occurrence_revised", context: ctx("corr_occurrence_source"),
      payload: { evidenceId: revisedEvidenceId, source: { kind: "file", label: "second-source.txt" },
        contentHash: revisedSource.contentHash, mediaType: "text/plain", sizeBytes: revisedSource.sizeBytes }
    } as AppendableKnowledgeEvent<"evidence.ingested">);
    const revisedParse = await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: "ingestion_parse_occurrence_revised", context: ctx("corr_occurrence_parse"),
      payload: { parseJobId: revisedExtractionId, sourceCollectionId: "src_fixture", importBatchId: "imp_fixture", evidenceId: revisedEvidenceId,
        lane: "local", parser: { ...localExtractorIdentity }, outputHash: revisedOutput.contentHash,
        outputMediaType: extractionMediaType, completedAt: "2026-11-28T00:03:00.000Z" }
    } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
    await decide({
      action: "propose",
      proposals: [proposal("as_occurrence_revised", {
        kind: "occurrence", predicate: "award", occurrenceId: "occ_award",
        value: { type: "string", value: "awarded" }, provenance: { kind: "manual" },
        participants: [{ role: "recipient", mentionId: "m_ada" }]
      }, { ...citation, evidenceId: revisedEvidenceId, sourceContentHash: revisedSource.contentHash,
        extractionId: revisedExtractionId, extractionContentHash: revisedOutput.contentHash, provenanceEventIds: [revisedParse.id] })]
    });
    const revised = (await service.read()).proposals.find((item) => item.assertionId === "as_occurrence_revised")!;
    await decide({
      action: "review",
      reviews: [{ assertionId: revised.assertionId, proposalEventId: revised.proposalEventId, action: "accept", rationale: "The quote identifies the recipient." }]
    });
    const [canonicalOccurrence] = (await service.read()).occurrences;
    expect(canonicalOccurrence).toMatchObject({
      assertionIds: ["as_occurrence", "as_occurrence_revised"],
      participants: [{ role: "recipient", entityId: "ent_ada" }]
    });
    await rebuildHelixFromLedger({ ...rebuildInput, events: await ledger.readAll() });
    expect((await writer.findEdgesByLabel("PARTICIPATED_IN")).map((edge) => [edge.fromStableKey, edge.properties.role]))
      .toEqual([["entity:ent_ada", "recipient"]]);
    expect((await writer.findEdgesByLabel("HAS_DATE")).filter((edge) => edge.fromStableKey === "occurrence:occ_award")).toEqual([]);
    expect(await writer.findEdgesByLabel("SUPPORTS_OCCURRENCE")).toHaveLength(2);

    await ledger.append({
      type: "evidence.quarantined", version: 1, streamId: "governance_occurrence_revised", context: ctx("corr_hidden_occurrence_source"),
      payload: { evidenceId: revisedEvidenceId, quarantineId: "quarantine_occurrence_revised", quarantinedBy: actor.id,
        reason: "Second source is under review.", lockLevel: "all" }
    } as AppendableKnowledgeEvent<"evidence.quarantined">);
    await rebuildHelixFromLedger({ ...rebuildInput, events: await ledger.readAll() });
    expect((await writer.findNodesByLabel("Occurrence")).map((node) => node.properties.evidenceId)).toEqual([evidenceId]);
    expect((await writer.findEdgesByLabel("PARTICIPATED_IN")).map((edge) => [edge.fromStableKey, edge.properties.role]))
      .toEqual([["entity:ent_igsa", "agreement"]]);
    expect((await writer.findEdgesByLabel("HAS_DATE")).filter((edge) => edge.fromStableKey === "occurrence:occ_award"))
      .toHaveLength(1);
    expect((await writer.findEdgesByLabel("SUPPORTS_OCCURRENCE")).map((edge) => edge.properties.evidenceId)).toEqual([evidenceId]);
  });

  it("projects an accepted facility from a reviewed schema addition", async () => {
    const ledger = new InMemoryEventLedger();
    const dir = mkdtempSync(join(tmpdir(), "cestus-facility-helix-"));
    tempDirs.push(dir);
    const blobStore = new FileBlobStore(join(dir, "blobs"));
    const derivativeStore = new FileBlobStore(join(dir, "derivatives"));
    const siteQuote = "Baker Facility held 12 people on 2024-01-02.";
    const storedBlob = await blobStore.put(Buffer.from(siteQuote, "utf8"));
    const artifact = {
      schemaVersion: "evidence-extraction.v1" as const,
      extractionId: parseJobId,
      evidenceId: "ev_site",
      sourceContentHash: storedBlob.contentHash,
      extractor: { ...localExtractorIdentity },
      format: "text" as const,
      text: siteQuote,
      passages: [{ locator: { kind: "text" as const, block: 1, start: 0, end: siteQuote.length }, text: siteQuote }]
    };
    const storedDerivative = await derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
    await ledger.append({
      type: "evidence.ingested", version: 1, streamId: "evidence_ev_site", context: ctx("corr_site"),
      payload: {
        evidenceId: "ev_site",
        source: { kind: "file", label: "site.txt", uri: "file:///synthetic/site.txt" },
        contentHash: storedBlob.contentHash, mediaType: "text/plain", sizeBytes: storedBlob.sizeBytes
      }
    } as AppendableKnowledgeEvent<"evidence.ingested">);
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: "ingestion_parse_site", context: ctx("corr_site_parse"),
      payload: {
        parseJobId, sourceCollectionId: "src_fixture", importBatchId: "imp_fixture", evidenceId: "ev_site", lane: "local", parser: { ...localExtractorIdentity },
        outputHash: storedDerivative.contentHash, outputMediaType: extractionMediaType, completedAt: "2026-11-28T00:01:00.000Z"
      }
    } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
    const citation: KnowledgeCitation = {
      workspaceId: "ws_fixture", evidenceId: "ev_site", sourceContentHash: storedBlob.contentHash,
      extractionId: parseJobId, extractionContentHash: storedDerivative.contentHash,
      locator: { kind: "text", block: 1, start: 0, end: siteQuote.length }, provenanceEventIds: ["evt_site"],
      quote: siteQuote, passageIndex: 0
    };
    const service = new KnowledgeService({
      ledger, workspaceId: "ws_fixture",
      resolveCitation: async (ref) => {
        if (!siteQuote.includes(ref.quote)) throw new Error("Citation is not in the stored passage.");
      }
    });
    const decide = async (input: Record<string, unknown>) => service.execute(
      { decisionId: `d_${Math.random().toString(36).slice(2)}`, expectedRevision: (await service.read()).revision, ...input },
      actor
    );
    await decide({ action: "extendSchema", baseSchemaId: "investigation.v1", addition: i4EntityTypeAdditions[0], rationale: "A detention site is not the organization that operates it." });
    const withFacility = (await service.read()).schema!;
    await decide({ action: "extendSchema", baseSchemaId: withFacility.schemaId, addition: i4EntityTypeAdditions[1], rationale: "An intergovernmental instrument is not the procurement contract type." });
    const schema = (await service.read()).schema!;
    expect(schema.entityTypes).toEqual(expect.arrayContaining(["facility", "agreement"]));
    await decide({
      action: "propose",
      proposals: [proposal("as_site", {
        kind: "entity", predicate: "name", mentionId: "m_site", entityType: "facility",
        value: { type: "string", value: "Baker Facility" }, provenance: { kind: "manual" }, schemaId: schema.schemaId
      }, citation)]
    });
    const stored = (await service.read()).proposals.find((item) => item.assertionId === "as_site")!;
    await decide({ action: "review", reviews: [{ assertionId: stored.assertionId, proposalEventId: stored.proposalEventId, action: "accept", rationale: "The quote names the facility." }] });
    const transport = new InMemoryHelixGraphTransport();
    const input = { transport, databaseName: "ws_fixture", events: await ledger.readAll(), blobStore, derivativeStore };
    const first = await rebuildHelixFromLedger(input);
    const passageKey = helixPassageStableKey("ev_site", parseJobId, 0);
    const firstSignature = await projectionSignature(transport, storedBlob.contentHash);
    const second = await rebuildHelixFromLedger({ ...input, events: await ledger.readAll() });
    expect(await projectionSignature(transport, storedBlob.contentHash)).toEqual(firstSignature);
    expect(second.fingerprint).toEqual(first.fingerprint);
    expect(firstSignature.entityIds).toEqual(["ent_site"]);
    expect(firstSignature.types).toEqual(["facility"]);
    expect(firstSignature.passageKeys).toEqual([passageKey]);
  });

  it("rejects a bare deterministic 48 and projects a later subject-bearing amount", async () => {
    const ledger = new InMemoryEventLedger();
    const dir = mkdtempSync(join(tmpdir(), "cestus-bare-amount-"));
    tempDirs.push(dir);
    const blobStore = new FileBlobStore(join(dir, "blobs"));
    const derivativeStore = new FileBlobStore(join(dir, "derivatives"));
    const amountQuote = "On 2024-03-14 Ada Morales was paid 48 dollars.";
    const amountEvidenceId = "ev_amount";
    const storedBlob = await blobStore.put(Buffer.from(amountQuote, "utf8"));
    const artifact = {
      schemaVersion: "evidence-extraction.v1" as const,
      extractionId: parseJobId,
      evidenceId: amountEvidenceId,
      sourceContentHash: storedBlob.contentHash,
      extractor: { ...localExtractorIdentity },
      format: "text" as const,
      text: amountQuote,
      passages: [{ locator: { kind: "text" as const, block: 1, start: 0, end: amountQuote.length }, text: amountQuote }]
    };
    const storedDerivative = await derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
    await ledger.append({
      type: "evidence.ingested", version: 1, streamId: `evidence_${amountEvidenceId}`, context: ctx("corr_amount"),
      payload: {
        evidenceId: amountEvidenceId,
        source: { kind: "file", label: "amount.txt", uri: "file:///synthetic/amount.txt" },
        contentHash: storedBlob.contentHash, mediaType: "text/plain", sizeBytes: storedBlob.sizeBytes
      }
    } as AppendableKnowledgeEvent<"evidence.ingested">);
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: "ingestion_parse_amount", context: ctx("corr_amount_parse"),
      payload: {
        parseJobId, sourceCollectionId: "src_fixture", importBatchId: "imp_fixture", evidenceId: amountEvidenceId,
        lane: "local", parser: { ...localExtractorIdentity },
        outputHash: storedDerivative.contentHash, outputMediaType: extractionMediaType, completedAt: "2026-11-28T00:01:00.000Z"
      }
    } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
    const citation: KnowledgeCitation = {
      workspaceId: "ws_fixture", evidenceId: amountEvidenceId, sourceContentHash: storedBlob.contentHash,
      extractionId: parseJobId, extractionContentHash: storedDerivative.contentHash,
      locator: { kind: "text", block: 1, start: 0, end: amountQuote.length }, provenanceEventIds: ["evt_amount"],
      quote: amountQuote, passageIndex: 0
    };
    const service = new KnowledgeService({
      ledger, workspaceId: "ws_fixture",
      resolveCitation: async (ref) => {
        if (ref.evidenceId !== amountEvidenceId || !amountQuote.includes(ref.quote)) throw new Error("Citation is not in the stored passage.");
      }
    });
    const decide = async (input: Record<string, unknown>) => service.execute(
      { decisionId: `d_${Math.random().toString(36).slice(2)}`, expectedRevision: (await service.read()).revision, ...input },
      actor
    );
    await decide({ action: "authorizeLocalExtraction", posture: "local-only", rationale: "Quote numbers on this machine." });
    await decide({ action: "extractLocalLiterals", citation, decisionId: "extract_amount_quote" });
    const bare = (await service.read()).proposals.find((item) => item.predicate === "amount" && item.provenance.kind === "deterministic")!;
    expect(bare.value).toEqual({ type: "number", value: 48 });
    const before = (await ledger.readAll()).length;
    await expect(decide({
      action: "review",
      reviews: [{ assertionId: bare.assertionId, proposalEventId: bare.proposalEventId, action: "accept", rationale: "The number is in the quote." }]
    })).rejects.toThrow(/cannot be accepted without a subject/);
    expect(await ledger.readAll()).toHaveLength(before);
    await decide({
      action: "propose",
      proposals: [
        proposal("as_ada", {
          kind: "entity", predicate: "name", mentionId: "m_ada", entityType: "person",
          value: { type: "string", value: "Ada Morales" }, provenance: { kind: "manual" }
        }, citation),
        proposal("as_ada_amount", {
          kind: "fact", predicate: "amount", subjectMentionId: "m_ada", derivedFrom: bare.assertionId,
          value: { type: "number", value: 48 }, provenance: { kind: "manual" }
        }, citation)
      ]
    });
    const current = await service.read();
    await decide({
      action: "review",
      reviews: ["as_ada", "as_ada_amount"].map((assertionId) => {
        const item = current.proposals.find((stored) => stored.assertionId === assertionId)!;
        return { assertionId, proposalEventId: item.proposalEventId, action: "accept" as const, rationale: "The subject and the quoted amount were reviewed." };
      })
    });
    const accepted = await service.read();
    expect(accepted.proposals.find((item) => item.assertionId === bare.assertionId)?.reviewState).toBe("proposed");
    expect(accepted.proposals.find((item) => item.assertionId === "as_ada_amount")?.reviewState).toBe("accepted");
    const transport = new InMemoryHelixGraphTransport();
    const input = { transport, databaseName: "ws_fixture", events: await ledger.readAll(), blobStore, derivativeStore };
    const first = await rebuildHelixFromLedger(input);
    const signature = await projectionSignature(transport, storedBlob.contentHash);
    const passageKey = helixPassageStableKey(amountEvidenceId, parseJobId, 0);
    expect(signature.entityIds).toEqual(["ent_ada"]);
    expect(signature.passageKeys).toEqual([passageKey]);
    expect(signature.facts).toContainEqual(expect.objectContaining({ assertionId: "as_ada_amount", predicate: "amount", value: 48 }));
    expect(signature.facts.some((fact) => fact.assertionId === bare.assertionId)).toBe(false);
    const again = await rebuildHelixFromLedger({ ...input, events: await ledger.readAll() });
    expect(await projectionSignature(transport, storedBlob.contentHash)).toEqual(signature);
    expect(again.fingerprint).toEqual(first.fingerprint);
  });

  it("fails closed on a typed entity conflict and matches rebuild across corrections, visibility changes, and retry", async () => {
    const ledger = new InMemoryEventLedger();
    const dir = mkdtempSync(join(tmpdir(), "cestus-entity-sync-"));
    tempDirs.push(dir);
    const blobStore = new FileBlobStore(join(dir, "blobs"));
    const derivativeStore = new FileBlobStore(join(dir, "derivatives"));
    const syncQuote = "Ada Morales was paid 48 dollars.";
    const syncEvidenceId = "ev_sync";
    const storedBlob = await blobStore.put(Buffer.from(syncQuote, "utf8"));
    const artifact = {
      schemaVersion: "evidence-extraction.v1" as const,
      extractionId: parseJobId,
      evidenceId: syncEvidenceId,
      sourceContentHash: storedBlob.contentHash,
      extractor: { ...localExtractorIdentity },
      format: "text" as const,
      text: syncQuote,
      passages: [{ locator: { kind: "text" as const, block: 1, start: 0, end: syncQuote.length }, text: syncQuote }]
    };
    const storedDerivative = await derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
    await ledger.append({
      type: "evidence.ingested", version: 1, streamId: `evidence_${syncEvidenceId}`, context: ctx("corr_sync"),
      payload: {
        evidenceId: syncEvidenceId,
        source: { kind: "file", label: "sync.txt", uri: "file:///synthetic/sync.txt" },
        contentHash: storedBlob.contentHash, mediaType: "text/plain", sizeBytes: storedBlob.sizeBytes
      }
    } as AppendableKnowledgeEvent<"evidence.ingested">);
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: "ingestion_parse_sync", context: ctx("corr_sync_parse"),
      payload: {
        parseJobId, sourceCollectionId: "src_fixture", importBatchId: "imp_fixture", evidenceId: syncEvidenceId,
        lane: "local", parser: { ...localExtractorIdentity },
        outputHash: storedDerivative.contentHash, outputMediaType: extractionMediaType, completedAt: "2026-11-28T00:01:00.000Z"
      }
    } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
    const citation: KnowledgeCitation = {
      workspaceId: "ws_fixture", evidenceId: syncEvidenceId, sourceContentHash: storedBlob.contentHash,
      extractionId: parseJobId, extractionContentHash: storedDerivative.contentHash,
      locator: { kind: "text", block: 1, start: 0, end: syncQuote.length }, provenanceEventIds: ["evt_sync"],
      quote: syncQuote, passageIndex: 0
    };
    const service = new KnowledgeService({
      ledger, workspaceId: "ws_fixture",
      resolveCitation: async (ref) => {
        if (!syncQuote.includes(ref.quote)) throw new Error("Citation is not in the stored passage.");
      }
    });
    const decide = async (input: Record<string, unknown>) => service.execute(
      { decisionId: `d_${Math.random().toString(36).slice(2)}`, expectedRevision: (await service.read()).revision, ...input },
      actor
    );
    await decide({
      action: "propose",
      proposals: [proposal("as_sync_ada", {
        kind: "entity", predicate: "name", mentionId: "m_sync_ada", entityType: "person",
        value: { type: "string", value: "Ada Morales" }, provenance: { kind: "manual" }
      }, citation)]
    });
    const person = (await service.read()).proposals.find((item) => item.assertionId === "as_sync_ada")!;
    await decide({ action: "review", reviews: [{ assertionId: person.assertionId, proposalEventId: person.proposalEventId, action: "accept", rationale: "The quote names Ada Morales." }] });
    const transport = new InMemoryHelixGraphTransport();
    const syncInput = async () => ({
      transport, databaseName: "ws_fixture", events: await ledger.readAll(), blobStore, derivativeStore
    });
    await syncLedgerToHelix(await syncInput());
    const beforeConflict = (await ledger.readAll()).length;
    await decide({
      action: "propose",
      proposals: [proposal("as_sync_paid", {
        kind: "fact", predicate: "amount", subjectMentionId: "m_sync_ada",
        value: { type: "number", value: 48 }, provenance: { kind: "manual" }
      }, citation)]
    });
    const amount = (await service.read()).proposals.find((item) => item.assertionId === "as_sync_paid")!;
    await decide({ action: "review", reviews: [{ assertionId: amount.assertionId, proposalEventId: amount.proposalEventId, action: "accept", rationale: "48 is the quoted amount." }] });
    const events = await ledger.readAll();
    await expect(syncLedgerToHelix({ ...(await syncInput()), transport: withStaleEntityAuthority(transport), events }))
      .rejects.toThrow(/conflicting replay provenance/);
    const writer = createCestusHelixWriter(transport, "ws_fixture");
    expect((await writer.readLatestWatermark())?.revision).toBe(beforeConflict);
    expect((await writer.findEdgesByLabel("CITES")).some((edge) => edge.properties.assertionId === "as_sync_paid")).toBe(false);
    const stale = (await writer.findNodesByLabel("Person")).find((node) => node.properties.entityId === "ent_sync_ada");
    expect(stale?.properties.acceptedFactsJson).toBeUndefined();
    async function expectRebuildParity(requiresRebuild = false) {
      const input = await syncInput();
      if (requiresRebuild) {
        const before = await graphSnapshot(transport);
        const watermark = await writer.readLatestWatermark();
        await expect(syncLedgerToHelix(input)).rejects.toThrow(/explicit ledger rebuild/);
        expect(await graphSnapshot(transport)).toEqual(before);
        expect(await writer.readLatestWatermark()).toEqual(watermark);
        await rebuildHelixFromLedger(input);
      } else {
        await syncLedgerToHelix(input);
      }
      const snapshot = await graphSnapshot(transport);
      expect(await syncLedgerToHelix(input)).toMatchObject({ nodesInserted: 0, edgesInserted: 0 });
      expect(await graphSnapshot(transport)).toEqual(snapshot);
      const rebuilt = new InMemoryHelixGraphTransport();
      await rebuildHelixFromLedger({ ...input, transport: rebuilt });
      expect(await graphSnapshot(rebuilt)).toEqual(snapshot);
    }
    await expectRebuildParity();
    const entity = (await writer.findNodesByLabel("Person")).find((node) => node.properties.entityId === "ent_sync_ada");
    expect(String(entity?.properties.acceptedFactsJson)).toContain("\"value\":48");

    await decide({ action: "bind", assertionId: person.assertionId, mentionId: "m_sync_ada",
      entityId: "ent_sync_corrected", previousEntityId: "ent_sync_ada", rationale: "Correct the source identity." });
    await expectRebuildParity(true);
    expect((await writer.findEdgesByLabel("BOUND_TO")).map((edge) => edge.properties.entityId)).toEqual(["ent_sync_corrected"]);
    await decide({ action: "review", reviews: [{ assertionId: amount.assertionId,
      proposalEventId: amount.proposalEventId, action: "withdraw", rationale: "The amount is no longer accepted." }] });
    await expectRebuildParity(true);
    expect((await writer.findEdgesByLabel("CITES")).some((edge) => edge.properties.assertionId === amount.assertionId)).toBe(false);
    await ledger.append({
      type: "evidence.quarantined", version: 1, streamId: "governance_ev_sync", context: ctx("corr_quarantine_sync"),
      payload: { evidenceId: syncEvidenceId, quarantineId: "quarantine_sync", quarantinedBy: actor.id,
        reason: "Quarantine the evidence.", lockLevel: "all" }
    } as AppendableKnowledgeEvent<"evidence.quarantined">);
    const beforeQuarantine = await writer.readLatestWatermark();
    await expect(syncLedgerToHelix({ ...(await syncInput()), incrementalOnly: true })).rejects.toThrow(/visibility changes/);
    expect(await writer.readLatestWatermark()).toEqual(beforeQuarantine);
    await expectRebuildParity();
    expect(await writer.findNodesByLabel("Passage")).toEqual([]);
    expect(await writer.findNodesByLabel("Person")).toEqual([]);
    expect(await writer.findEdgesByLabel("CITES")).toEqual([]);
    await ledger.append({
      type: "evidence.tombstoned", version: 1, streamId: "governance_ev_sync", context: ctx("corr_tombstone_sync"),
      payload: { evidenceId: syncEvidenceId, tombstoneId: "tombstone_sync", tombstonedBy: actor.id,
        reason: "Tombstone the evidence." }
    } as AppendableKnowledgeEvent<"evidence.tombstoned">);
    await expectRebuildParity();
    expect(await writer.findNodesByLabel("Document")).toEqual([]);
  });
});

function withStaleEntityAuthority(inner: InMemoryHelixGraphTransport): InMemoryHelixGraphTransport {
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (property === "findNode") {
        return async (databaseName: string, label: string, stableKey: string) => {
          const node = await target.findNode(databaseName, label, stableKey);
          if (label !== "Person" || node === undefined) return node;
          return { ...node, properties: { ...node.properties, authorityId: "auth_stale_entity" } };
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

function proposal(
  assertionId: string,
  fields: Omit<KnowledgeProposal, "assertionId" | "workspaceId" | "evidence" | "schemaId"> & { schemaId?: string },
  evidence: KnowledgeCitation
): KnowledgeProposal {
  const { schemaId, ...rest } = fields;
  return { assertionId, workspaceId: "ws_fixture", schemaId: schemaId ?? "investigation.v1", evidence: [evidence], ...rest };
}

async function projectionSignature(transport: InMemoryHelixGraphTransport, contentHash: ContentHash) {
  const writer = createCestusHelixWriter(transport, "ws_fixture");
  const [entities, cites, bound, awarded, relates] = await Promise.all([
    Promise.all(helixEntityLabels.map((label) => writer.findNodesByLabel(label))).then((rows) =>
      rows.flat().filter((node) => typeof node.properties.entityId === "string")),
    writer.findEdgesByLabel("CITES"),
    writer.findEdgesByLabel("BOUND_TO"),
    writer.findEdgesByLabel("awarded"),
    writer.findEdgesByLabel("RELATES_TO")
  ]);
  const facts = entities.flatMap((node) => {
    const raw = node.properties.acceptedFactsJson;
    return typeof raw === "string" ? JSON.parse(raw) as Array<Record<string, unknown>> : [];
  });
  return {
    entityIds: entities.map((node) => String(node.properties.entityId)).sort(),
    types: entities.map((node) => String(node.properties.entityType)).sort(),
    evidenceIds: [...new Set(entities.map((node) => String(node.properties.sourceId)))].sort(),
    contentHashes: [...new Set(entities.map((node) => String(node.properties.contentHash)))].sort(),
    passageKeys: [...new Set(cites.map((edge) => edge.toStableKey))].sort(),
    quoteHashes: [...new Set(cites.map((edge) => String(edge.properties.quoteHash)))].sort(),
    bound: bound.length,
    awarded: awarded.length,
    relates: relates.length,
    facts: facts.sort((left, right) => String(left.assertionId).localeCompare(String(right.assertionId))),
    contentHash
  };
}

async function graphSnapshot(transport: InMemoryHelixGraphTransport) {
  const writer = createCestusHelixWriter(transport, "ws_fixture");
  const [nodes, edges] = await Promise.all([
    Promise.all([...helixEntityLabels, "Production", "Document", "Passage", "ExtractionRecord",
      "Mention", "Assertion", "Occurrence", "Date", "Matter", "Hypothesis"].map((label) => writer.findNodesByLabel(label))),
    Promise.all([...new Set(CESTUS_HELIX_ALLOWLIST.rules.map((rule) => rule.edgeLabel))]
      .map((label) => writer.findEdgesByLabel(label)))
  ]);
  return {
    nodes: nodes.flat().map(({ label, stableKey, properties }) => [label, stableKey, properties]).sort(),
    edges: edges.flat().map(({ label, stableKey, properties, fromStableKey, toStableKey }) =>
      [label, stableKey, properties, fromStableKey, toStableKey]).sort()
  };
}
