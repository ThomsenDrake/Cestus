import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFakeMountedWorkspace } from "../../ingestion/test/runtime-test-helpers.js";
import { createIngestionRuntime } from "../../ingestion/src/runtime.js";
import { syntheticPdf } from "../../ingestion/test/fixtures/synthetic-pdf.js";
import { InMemoryHelixGraphTransport } from "../../helix-contrib/src/index.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { createCestusHelixWriter, readOntologyWorkspaceFromHelix, rebuildHelixFromLedger, syncLedgerToHelix } from "../../ontology/src/helix-adapter.js";
import { readEvidenceContent, readEvidenceOriginal, searchEvidence, resolveExternalDocumentSelection, resolveKnowledgeCitation } from "../src/evidence-content.js";
import { handleEvidenceHttpRoute } from "../src/evidence-http-routes.js";
import { createWorkspaceKnowledgeService, handleKnowledgeHttpRoute } from "../src/knowledge-http-routes.js";
import { createKnowledgeGraphGateway } from "../src/knowledge-graph-gateway.js";
import { extractionArtifactSchema } from "../../ontology/src/extraction-contracts.js";
import { strToU8, zipSync } from "fflate";
const actor = { id: "actor_search", kind: "human" as const, label: "Synthetic search operator" };
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
async function prepared(extra?: string) {
  const workspace = createFakeMountedWorkspace(); roots.push(workspace.rootDir);
  const sourceRoot = join(workspace.rootDir, "records"); mkdirSync(sourceRoot);
  writeFileSync(join(sourceRoot, "a.pdf"), syntheticPdf(["First page", { imageOnly: true }, "The marigold passage establishes a connection."]));
  writeFileSync(join(sourceRoot, "b.txt"), "The marigold passage appears in a second document.");
  if (extra !== undefined) writeFileSync(join(sourceRoot, "c.txt"), extra);
  const runtime = createIngestionRuntime({ mountedWorkspace: workspace, actor });
  await runtime.registerSource({ sourceCollectionId: "src_search", label: "Synthetic", rootUri: `file://${sourceRoot}`, sourceRoot });
  const batch = { sourceCollectionId: "src_search", scanBatchId: "scan_search", importBatchId: "imp_search" };
  await runtime.dryRunScan(batch); await runtime.approveRawImport({ ...batch, approvedBy: actor.id }); await runtime.importApproved(batch); await runtime.runParseJobs({});
  return workspace;
}
it("blocks ordinary reads of an extraction containing flagged text even when it has clean text", async () => {
  const workspace = await prepared("The program is active.\n\nPassword: synthetic-fixture");
  const source = (await workspace.ledger.readAll()).findLast(event => event.type === "ingestion.parse.completed")!;
  if (source.type !== "ingestion.parse.completed") throw new Error("Missing fixture extraction");
  await expect(readEvidenceContent(workspace, actor, source.payload.evidenceId, source.payload.parseJobId))
    .rejects.toThrow("Content requires credential-risk review");
});
const query = { q: "marigold passage", limit: 20, offset: 0 };
const hash = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}` as const;
async function readableText(workspace: Awaited<ReturnType<typeof prepared>>, needle: string) {
  for (const event of await workspace.ledger.readAll()) {
    if (event.type !== "ingestion.parse.completed") continue;
    try {
      const content = await readEvidenceContent(workspace, actor, event.payload.evidenceId, event.payload.parseJobId);
      if (content.extraction?.text.includes(needle)) return content;
    } catch { /* another document or a blocked extraction */ }
  }
  throw new Error(`Missing readable extraction containing ${needle}`);
}
async function markPublicSafe(workspace: Awaited<ReturnType<typeof prepared>>, evidenceId: string) {
  const governance = new GovernanceService({ ledger: workspace.ledger, actor });
  const policy = { policyId: "gov_policy_default", version: "0.1.0" };
  await governance.classifyEvidence({ evidenceId, policy, classifier: { actorId: actor.id, kind: "human", label: actor.label }, tags: [{ tag: "public_safe", rationale: "Reviewed synthetic fixture", confidence: 1 }] });
  await governance.reviewEvidenceGovernance({ evidenceId, policy, reviewedBy: actor.id, decisions: [{ tag: "public_safe", action: "affirm", rationale: "Reviewed synthetic fixture" }] });
}
it("reads legal prose on the original and does not create excerpt copies", async () => {
  const prose = "This Memorandum of Agreement grants authorization to the Deputy Secretary. The committee voted by secret ballot. The officer's credential was reviewed.";
  const workspace = await prepared(prose);
  const content = await readableText(workspace, "Deputy Secretary");
  expect(content.extraction?.text).toContain("authorization");
  expect(content.extraction?.text).toContain("secret ballot");
  expect(content.extraction?.text).toContain("credential");
  const before = await workspace.ledger.readAll();
  const response = await handleEvidenceHttpRoute({
    request: { method: "POST", url: "/api/evidence/excerpt-copies", body: "{}" },
    ledger: workspace.ledger, mountedWorkspace: workspace, actor
  });
  expect(response).toBeUndefined();
  expect(await workspace.ledger.readAll()).toEqual(before);
});
it("rejects a secret-bearing original without appending a ledger event", async () => {
  const workspace = await prepared("api\n\nkey: synthetic-cross\n\nPassword: synthetic-fixture\nAuthorization: Bearer fixture-authorization-value");
  const events = await workspace.ledger.readAll();
  const source = events.findLast(event => event.type === "ingestion.parse.completed")!;
  if (source.type !== "ingestion.parse.completed") throw new Error("Missing fixture extraction");
  await expect(readEvidenceContent(workspace, actor, source.payload.evidenceId, source.payload.parseJobId)).rejects.toThrow("Content requires credential-risk review");
  await expect(readEvidenceOriginal(workspace, actor, source.payload.evidenceId)).rejects.toThrow("credential-risk review");
  expect(await workspace.ledger.readAll()).toEqual(events);
});
it("authors and separately reviews exact hand citations to a memo copy and typed fee quotes", async () => {
  const memo = "Example Sheriff participates in the 287(g) Task Force Model as of 2/6/2025.";
  const fees = "Example Sheriff: Total Estimate $12.50. Total Due: $800.10.";
  const workspace = await prepared(memo);
  const memoContent = await readableText(workspace, "287(g)");
  const feeWorkspace = await prepared(fees);
  const transport = new InMemoryHelixGraphTransport();
  const knowledge = createWorkspaceKnowledgeService(workspace);
  let sequence = 0;
  const submit = async (path: string, body: Record<string, unknown>, status = 200, human: typeof actor | { id: string; label: string; kind: "agent" } = actor, target = workspace) => {
    const response = await handleKnowledgeHttpRoute({ workspace: target, actor: human, processing: undefined,
      request: { method: "POST", url: "/api/ontology/" + path, body: JSON.stringify({
        decisionId: "hand_citation_" + ++sequence, expectedRevision: (await target.ledger.readAll()).length, ...body
      }) } });
    expect(response?.status, response?.body).toBe(status);
    return JSON.parse(response!.body);
  };
  const memoRef = { evidenceId: memoContent.item.evidenceId, extractionId: memoContent.extraction!.extractionId, passageIndex: 0 };
  const cite = (quote: string) => ({ ...memoRef, quote });
  const entity = { assertionId: "as_hand_agency", schemaId: "investigation.v1", kind: "entity", predicate: "name",
    value: { type: "string", value: "Example Sheriff" }, entityType: "agency", mentionId: "mention_hand_agency",
    evidence: [cite("Example Sheriff")] };
  const before = await workspace.ledger.readAll();
  await submit("propose-manual", { proposal: entity }, 503, { ...actor, kind: "agent" });
  await submit("propose-manual", { proposal: { ...entity, provenance: { kind: "provider" } } }, 409);
  await submit("propose-manual", { proposal: { ...entity, modelScore: 1 } }, 409);
  await submit("propose-manual", { proposal: { ...entity, evidence: [cite("EXAMPLE SHERIFF")] } }, 409);
  await submit("propose-manual", { proposal: { ...entity, evidence: [{ ...cite("Example Sheriff"), extractionId: "parse_wrong" }] } }, 409);
  await submit("propose-manual", { proposal: { ...entity, evidence: [{ ...cite("Example Sheriff"), sourceContentHash: hash(memo) }] } }, 409);
  expect(await workspace.ledger.readAll()).toEqual(before);
  const decision = { decisionId: "hand_agency", expectedRevision: before.length, proposal: entity };
  const events = await submit("propose-manual", decision);
  expect(await submit("propose-manual", decision)).toEqual(events);
  await submit("propose-manual", { ...decision, decisionId: "stale_hand_agency" }, 409);
  const event = events.find((e: { type: string }) => e.type === "knowledge.proposed");
  expect(event).toMatchObject({ context: { actor }, payload: { provenance: { kind: "manual" },
    workspaceId: workspace.workspaceId, evidence: [{ ...memoRef, quote: "Example Sheriff", extractionContentHash: expect.stringMatching(/^sha256:/) }] } });
  expect(event.payload).not.toHaveProperty("modelScore");
  expect((await knowledge.read(actor)).proposals[0]?.reviewState).toBe("proposed");
  const accept = async (id: string, target = workspace) => {
    const proposal = (await createWorkspaceKnowledgeService(target).read(actor)).proposals.find(p => p.assertionId === id)!;
    await submit("commands", { action: "review", reviews: [{ assertionId: id, proposalEventId: proposal.proposalEventId,
      action: "accept", rationale: "Inspected the exact fictional source." }] }, 200, actor, target);
  };
  await accept(entity.assertionId);
  const fact = { assertionId: "as_hand_model", kind: "fact", schemaId: "investigation.v1", predicate: "description",
    value: { type: "string", value: "287(g) Task Force Model" }, subjectMentionId: entity.mentionId, evidence: [cite(memo)] };
  await submit("propose-manual", { proposal: fact });
  await accept(fact.assertionId);
  const date = { ...fact, assertionId: "as_hand_date", predicate: "date", value: { type: "date", value: "2025-02-06" } };
  await submit("propose-manual", { proposal: date }, 409);
  await submit("commands", { action: "setNumericDateOrder", order: "month-day", rationale: "Synthetic US form." });
  await submit("propose-manual", { proposal: date });
  await accept(date.assertionId);
  const contract = { ...entity, assertionId: "as_hand_contract", mentionId: "mention_hand_contract", entityType: "contract",
    value: { type: "string", value: "287(g) Task Force Model" }, evidence: [cite("287(g) Task Force Model")] };
  await submit("propose-manual", { proposal: contract });
  await accept(contract.assertionId);
  const relationship = { ...fact, assertionId: "as_hand_relationship", kind: "relationship", predicate: "associated_with",
    value: { type: "entity", mentionId: contract.mentionId } };
  await submit("propose-manual", { proposal: relationship });
  await accept(relationship.assertionId);
  const rejected = { ...fact, assertionId: "as_hand_rejected" };
  await submit("propose-manual", { proposal: rejected });
  const pending = (await knowledge.read(actor)).proposals.find(p => p.assertionId === rejected.assertionId)!;
  await submit("commands", { action: "review", reviews: [{ assertionId: pending.assertionId, proposalEventId: pending.proposalEventId,
    action: "reject", rationale: "Do not retain a duplicate assertion." }] });
  expect((await knowledge.read(actor)).proposals.find(p => p.assertionId === rejected.assertionId)?.reviewState).toBe("rejected");
  await syncLedgerToHelix({ events: await workspace.ledger.readAll(), databaseName: workspace.workspaceId, transport,
    blobStore: workspace.blobStore, derivativeStore: workspace.derivativeStore });
  const projected = await createKnowledgeGraphGateway(transport, () => workspace.workspaceId)(workspace, actor, knowledge);
  expect(projected.proposals.filter(p => p.reviewState === "accepted").map(p => p.assertionId)).toContain(relationship.assertionId);
  expect(projected.proposals.find(p => p.assertionId === fact.assertionId)).toMatchObject({
    reviewState: "accepted", evidence: [{ ...memoRef, quote: memo }]
  });
  await new GovernanceService({ ledger: workspace.ledger, actor }).quarantineEvidence({
    evidenceId: memoContent.item.evidenceId, quarantineId: "quarantine_hand_citation", quarantinedBy: actor.id, reason: "Synthetic source revocation", lockLevel: "all"
  });
  await submit("propose-manual", { proposal: { ...entity, assertionId: "as_after_quarantine" } }, 409);
  expect((await knowledge.read(actor)).proposals).toEqual([]);

  const parsed = (await feeWorkspace.ledger.readAll()).findLast(e => e.type === "ingestion.parse.completed")!;
  if (parsed.type !== "ingestion.parse.completed") throw new Error("Missing fee fixture extraction");
  const feeRef = { evidenceId: parsed.payload.evidenceId, extractionId: parsed.payload.parseJobId, passageIndex: 0 };
  const fileEntity = { ...entity, evidence: [{ ...feeRef, quote: "Example Sheriff" }] };
  await submit("propose-manual", { proposal: fileEntity }, 200, actor, feeWorkspace);
  await accept(fileEntity.assertionId, feeWorkspace);
  for (const [predicate, value, quote, base, schemaId] of [
    ["records_fee_estimate", 12.50, "Total Estimate $12.50", "investigation.v1", "investigation.v2"],
    ["records_fee_due", 800.10, "Total Due: $800.10", "investigation.v2", "investigation.v3"]
  ] as const) {
    await submit("commands", { action: "extendSchema", baseSchemaId: base, rationale: "Keep estimates and amounts due distinct from payments.",
      addition: { kind: "predicate", definition: { name: predicate, kind: "fact", valueType: "number", fromTypes: ["agency"], toTypes: [] } }
    }, 200, actor, feeWorkspace);
    const fee = { ...fact, assertionId: "as_" + predicate, schemaId, predicate, value: { type: "number", value, unit: "USD" },
      evidence: [{ ...feeRef, quote: "Example Sheriff" }, { ...feeRef, quote }] };
    await submit("propose-manual", { proposal: fee }, 200, actor, feeWorkspace);
    await accept(fee.assertionId, feeWorkspace);
  }
  const checkedFees = await createWorkspaceKnowledgeService(feeWorkspace).read(actor);
  expect(checkedFees.proposals.filter(p => p.kind === "fact")).toEqual([
    expect.objectContaining({ reviewState: "accepted", predicate: "records_fee_estimate", value: { type: "number", value: 12.5, unit: "USD" } }),
    expect.objectContaining({ reviewState: "accepted", predicate: "records_fee_due", value: { type: "number", value: 800.1, unit: "USD" } })
  ]);
});
it("replays a derivation that was already written and maps the copy back to its source", async () => {
  const workspace = await prepared("Café program is active.");
  const source = await readableText(workspace, "Café program");
  const passage = source.extraction!.passages[0]!;
  const text = passage.text;
  const derivation = {
    evidenceId: source.item.evidenceId,
    extractionId: source.extraction!.extractionId,
    extractionHash: source.extractionHash!,
    excerpts: [{ passageIndex: 0, startByte: 0, endByte: Buffer.byteLength(text), passageHash: hash(text), excerptHash: hash(text) }]
  };
  const evidenceId = "ev_excerpt_historical";
  const extractionId = "parse_excerpt_historical";
  const stored = await workspace.blobStore.put(Buffer.from(text, "utf8"));
  const artifact = extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1", extractionId, evidenceId, sourceContentHash: stored.contentHash,
    extractor: { name: "source-excerpt", version: "1" }, format: "text", text,
    passages: [{ text, locator: { kind: "text", block: 1, start: 0, end: text.length } }]
  });
  const derivative = await workspace.derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
  const parent = (await workspace.ledger.readAll()).find(event => event.type === "ingestion.parse.completed" && event.payload.evidenceId === source.item.evidenceId)!;
  if (parent.type !== "ingestion.parse.completed") throw new Error("Missing source parse");
  const occurredAt = "2026-12-10T12:00:00.000Z";
  const context = { actor, occurredAt, correlationId: "historical_excerpt", causationId: parent.id, coreVersion: "0.1.0", packVersions: {} };
  const transport = new InMemoryHelixGraphTransport();
  const projection = { transport, databaseName: "ws_excerpt", ledger: workspace.ledger,
    blobStore: workspace.blobStore, derivativeStore: workspace.derivativeStore };
  await syncLedgerToHelix(projection);
  await workspace.ledger.appendBatch!([
    { type: "evidence.ingested", version: 1, streamId: `evidence_${evidenceId}`, context, payload: {
      evidenceId, contentHash: stored.contentHash, mediaType: "text/plain", sizeBytes: stored.sizeBytes,
      source: { kind: "manual", label: "Selected source excerpts" }, derivation
    } },
    { type: "ingestion.parse.completed", version: 1, streamId: `evidence_${evidenceId}`, context, payload: {
      evidenceId, parseJobId: extractionId, sourceCollectionId: parent.payload.sourceCollectionId,
      importBatchId: parent.payload.importBatchId, lane: "local", parser: { name: "source-excerpt", version: "1" },
      outputHash: derivative.contentHash, outputMediaType: "application/vnd.cestus.extraction+json", completedAt: occurredAt
    } }
  ], { decisionId: "historical_excerpt", expectedGlobalEventCount: (await workspace.ledger.readAll()).length, expectedNextSequences: { [`evidence_${evidenceId}`]: 1 } });
  const copy = await readEvidenceContent(workspace, actor, evidenceId, extractionId);
  expect(copy.derivation).toEqual(derivation);
  expect(copy.extraction?.text).toBe(text);
  expect(await resolveKnowledgeCitation(workspace, actor, copy.citations[0]!)).toBe(text);
  const head = await workspace.ledger.readAll();
  const syncRead = vi.spyOn(workspace.ledger, "readAll").mockRejectedValue(new Error("Derived sync read full history."));
  const blobs = vi.spyOn(workspace.blobStore, "get");
  const derivatives = vi.spyOn(workspace.derivativeStore, "get");
  await syncLedgerToHelix(projection).finally(() => syncRead.mockRestore());
  expect(blobs.mock.calls).toEqual([[stored.contentHash]]);
  expect(derivatives.mock.calls).toEqual([[derivative.contentHash]]);
  blobs.mockRestore();
  derivatives.mockRestore();
  const clean = new InMemoryHelixGraphTransport();
  await rebuildHelixFromLedger({ ...projection, transport: clean, events: head });
  const dto = await readOntologyWorkspaceFromHelix(projection);
  expect(dto.documents).toEqual(expect.arrayContaining([expect.objectContaining({ evidenceId })]));
  expect(dto).toEqual(await readOntologyWorkspaceFromHelix({ ...projection, transport: clean }));
  const writer = createCestusHelixWriter(transport, projection.databaseName);
  const before = await writer.readLatestWatermark();
  expect(before).toEqual(await createCestusHelixWriter(clean, projection.databaseName).readLatestWatermark());
  await new GovernanceService({ ledger: workspace.ledger, actor }).quarantineEvidence({
    evidenceId: source.item.evidenceId, quarantineId: "quarantine_historical_source", quarantinedBy: actor.id, reason: "Synthetic source revocation", lockLevel: "all"
  });
  await expect(readEvidenceContent(workspace, actor, evidenceId, extractionId)).rejects.toThrow("unavailable under current provenance or governance");
  const revocationRead = vi.spyOn(workspace.ledger, "readAll").mockRejectedValue(new Error("Revocation sync read full history."));
  await expect(syncLedgerToHelix({ ...projection, incrementalOnly: true }).finally(() => revocationRead.mockRestore()))
    .rejects.toThrow("visibility changes require an explicit ledger rebuild");
  expect(await writer.readLatestWatermark()).toEqual(before);
  const targetedRead = vi.spyOn(workspace.ledger, "readAll").mockRejectedValue(new Error("Targeted revocation read full history."));
  const dropDbSpy = vi.spyOn(transport, "dropDatabase");
  await syncLedgerToHelix(projection).finally(() => targetedRead.mockRestore());
  expect(dropDbSpy).not.toHaveBeenCalled();
  dropDbSpy.mockRestore();
  const afterRevocation = await readOntologyWorkspaceFromHelix(projection);
  expect(afterRevocation.documents?.some(doc => doc.evidenceId === source.item.evidenceId || doc.evidenceId === evidenceId)).toBe(false);
  expect((await transport.findNodesByLabel(projection.databaseName, "Passage")).some(
    node => node.properties.evidenceId === source.item.evidenceId || node.properties.evidenceId === evidenceId
  )).toBe(false);
  const cleanAfter = new InMemoryHelixGraphTransport();
  await rebuildHelixFromLedger({ ...projection, transport: cleanAfter, events: await workspace.ledger.readAll() });
  expect(afterRevocation).toEqual(await readOntologyWorkspaceFromHelix({ ...projection, transport: cleanAfter }));
});
it("uses two request-scoped ledger reads, preserves PDF page coverage and binds it to the transfer selection", async () => {
  const workspace = await prepared();
  const reads = vi.spyOn(workspace.ledger, "readAll");
  const found = await searchEvidence(workspace, actor, query);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(found.total).toBe(2);
  const pdf = found.results.find(result => result.pdfCoverage)!;
  expect(pdf).toMatchObject({ locator: { kind: "pdf", page: 3 }, pdfCoverage: { status: "partial", pages: [{ page: 1, status: "text-extracted" }, { page: 2, status: "unextracted" }, { page: 3, status: "text-extracted" }] } });
  const content = await readEvidenceContent(workspace, actor, pdf.evidenceId, pdf.extractionId);
  expect(content.extraction?.passages[pdf.passageIndex]?.text).toContain(query.q);
  const governance = new GovernanceService({ ledger: workspace.ledger, actor });
  const policy = { policyId: "gov_policy_default", version: "0.1.0" };
  await governance.classifyEvidence({ evidenceId: pdf.evidenceId, policy, classifier: { actorId: actor.id, kind: "human", label: actor.label }, tags: [{ tag: "public_safe", rationale: "Reviewed synthetic fixture", confidence: 1 }] });
  await governance.reviewEvidenceGovernance({ evidenceId: pdf.evidenceId, policy, reviewedBy: actor.id, decisions: [{ tag: "public_safe", action: "affirm", rationale: "Reviewed synthetic fixture" }] });
  const selection = await resolveExternalDocumentSelection(workspace, actor, { evidenceId: pdf.evidenceId, extractionId: pdf.extractionId, passageIndexes: [pdf.passageIndex] });
  expect(selection.pdfCoverage).toEqual(pdf.pdfCoverage);
});
it("excludes a document revoked during storage reads from both snippets and counts", async () => {
  const workspace = await prepared();
  const initial = await searchEvidence(workspace, actor, query);
  const target = initial.results[0]!.evidenceId;
  const originalGet = workspace.derivativeStore.get.bind(workspace.derivativeStore);
  let revoked = false;
  vi.spyOn(workspace.derivativeStore, "get").mockImplementation(async contentHash => {
    const bytes = await originalGet(contentHash);
    if (!revoked) {
      revoked = true;
      await new GovernanceService({ ledger: workspace.ledger, actor }).quarantineEvidence({ evidenceId: target, quarantineId: "quarantine_during_search", quarantinedBy: actor.id, reason: "Synthetic concurrent revocation", lockLevel: "all" });
    }
    return bytes;
  });
  const found = await searchEvidence(workspace, actor, query);
  expect(found.total).toBe(1);
  expect(found.results.some(result => result.evidenceId === target)).toBe(false);
});
it("checks the ledger tail before returning an exact citation and refuses a concurrent revocation", async () => {
  const workspace = await prepared();
  const match = (await searchEvidence(workspace, actor, query)).results[0]!;
  const content = await readEvidenceContent(workspace, actor, match.evidenceId, match.extractionId);
  const citation = content.citations[match.passageIndex]!;
  const readAll = vi.spyOn(workspace.ledger, "readAll");
  expect(await resolveKnowledgeCitation(workspace, actor, citation)).toBe(citation.quote);
  expect(readAll).toHaveBeenCalledTimes(1);

  const get = workspace.derivativeStore.get.bind(workspace.derivativeStore);
  vi.spyOn(workspace.derivativeStore, "get").mockImplementationOnce(async hash => {
    const bytes = await get(hash);
    await new GovernanceService({ ledger: workspace.ledger, actor }).quarantineEvidence({
      evidenceId: match.evidenceId, quarantineId: "quarantine_during_citation", quarantinedBy: actor.id,
      reason: "Synthetic concurrent revocation", lockLevel: "all"
    });
    return bytes;
  });
  await expect(resolveKnowledgeCitation(workspace, actor, citation)).rejects.toMatchObject({ status: 403 });
});
it("does not reuse previous snippets when an original or derivative becomes unreadable", async () => {
  const workspace = await prepared();
  expect((await searchEvidence(workspace, actor, query)).total).toBe(2);
  const originals = vi.spyOn(workspace.blobStore, "get").mockRejectedValue(new Error("Hash mismatch"));
  expect((await searchEvidence(workspace, actor, query)).total).toBe(0);
  originals.mockRestore();
  vi.spyOn(workspace.derivativeStore, "get").mockRejectedValue(new Error("Missing derivative"));
  expect((await searchEvidence(workspace, actor, query)).results).toEqual([]);
});
it("rejects tampered, secret-bearing, and nonhuman excerpt replays without writing", async () => {
  const flagged = "Password: synthetic-fixture";
  const workspace = await prepared(`Café program is active.\n\n${flagged}\n\napi\n\nkey: synthetic-cross`);
  const events = await workspace.ledger.readAll();
  const artifactEvent = events.findLast(event => event.type === "ingestion.parse.completed");
  if (artifactEvent?.type !== "ingestion.parse.completed") throw new Error("Missing fixture extraction");
  const artifact = extractionArtifactSchema.parse(JSON.parse((await workspace.derivativeStore.get(artifactEvent.payload.outputHash as `sha256:${string}`)).toString("utf8")));
  const excerpt = (text: string) => {
    const passageIndex = artifact.passages.findIndex(passage => passage.text.includes(text));
    const passage = artifact.passages[passageIndex]!.text;
    const startByte = Buffer.byteLength(passage.slice(0, passage.indexOf(text)));
    return { passageIndex, startByte, endByte: startByte + Buffer.byteLength(text), passageHash: hash(passage), excerptHash: hash(text) };
  };
  const store = async (label: string, text: string, excerpts: ReturnType<typeof excerpt>[]) => {
    const evidenceId = `ev_${label}`;
    const extractionId = `parse_${label}`;
    const stored = await workspace.blobStore.put(Buffer.from(text, "utf8"));
    const copy = extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1", extractionId, evidenceId, sourceContentHash: stored.contentHash,
      extractor: { name: "source-excerpt", version: "1" }, format: "text", text,
      passages: [{ text, locator: { kind: "text", block: 1, start: 0, end: text.length } }]
    });
    const derivative = await workspace.derivativeStore.put(Buffer.from(JSON.stringify(copy), "utf8"));
    const occurredAt = "2026-12-10T12:00:00.000Z";
    const context = { actor, occurredAt, correlationId: label, causationId: artifactEvent.id, coreVersion: "0.1.0", packVersions: {} };
    await workspace.ledger.appendBatch!([{
      type: "evidence.ingested", version: 1, streamId: `evidence_${evidenceId}`, context, payload: {
        evidenceId, contentHash: stored.contentHash, mediaType: "text/plain", sizeBytes: stored.sizeBytes,
        source: { kind: "manual", label }, derivation: { evidenceId: artifactEvent.payload.evidenceId, extractionId: artifactEvent.payload.parseJobId, extractionHash: artifactEvent.payload.outputHash, excerpts }
      }
    }, {
      type: "ingestion.parse.completed", version: 1, streamId: `evidence_${evidenceId}`, context, payload: {
        evidenceId, parseJobId: extractionId, sourceCollectionId: artifactEvent.payload.sourceCollectionId,
        importBatchId: artifactEvent.payload.importBatchId, lane: "local", parser: { name: "source-excerpt", version: "1" },
        outputHash: derivative.contentHash, outputMediaType: "application/vnd.cestus.extraction+json", completedAt: occurredAt
      }
    }], { decisionId: label, expectedGlobalEventCount: (await workspace.ledger.readAll()).length, expectedNextSequences: { [`evidence_${evidenceId}`]: 1 } });
    return { evidenceId, extractionId };
  };
  const before = (await workspace.ledger.readAll()).length;
  const tampered = await store("tampered_excerpt", "program is active.", [{ ...excerpt("program is active."), excerptHash: hash("bad hash") }]);
  await expect(readEvidenceContent(workspace, actor, tampered.evidenceId, tampered.extractionId)).rejects.toThrow("contiguous UTF-8 span");
  const secretValue = await store("secret_value_excerpt", "synthetic-fixture", [excerpt("synthetic-fixture")]);
  await expect(readEvidenceContent(workspace, actor, secretValue.evidenceId, secretValue.extractionId)).rejects.toThrow("Content requires credential-risk review");
  const split = await store("split_secret_excerpt", "synthetic-cross", [excerpt("synthetic-cross")]);
  await expect(readEvidenceContent(workspace, actor, split.evidenceId, split.extractionId)).rejects.toThrow("Content requires credential-risk review");
  const clean = await store("clean_heading_excerpt", "program is active.", [excerpt("program is active.")]);
  await expect(readEvidenceContent(workspace, { ...actor, kind: "agent" }, clean.evidenceId, clean.extractionId)).rejects.toThrow("Evidence access is not authorized");
  const readable = await readEvidenceContent(workspace, actor, clean.evidenceId, clean.extractionId);
  expect(readable.extraction?.text).toBe("program is active.");
  expect(readable.extraction?.text).not.toContain("synthetic-fixture");
  expect((await workspace.ledger.readAll()).length).toBe(before + 8);
});
it.each(["clean", "sheet", "unused header", "preamble", "split header only"])("enforces workbook access for %s fixtures", async (placement) => {
  const workspace = createFakeMountedWorkspace();
  roots.push(workspace.rootDir);
  const sourceRoot = join(workspace.rootDir, "sheets");
  mkdirSync(sourceRoot);
  const files: Record<string, string> = {
    "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Roster" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>name</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Ada</t></is></c></row></sheetData></worksheet>`
  };
  const fixtureText = "Bearer fixture-authorization-value";
  if (placement === "split header only") files["xl/worksheets/sheet1.xml"] = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Bearer</t></is></c><c r="B1" t="inlineStr"><is><t>fixture-authorization-value</t></is></c></row></sheetData></worksheet>`;
  if (placement === "sheet") files["xl/workbook.xml"] = files["xl/workbook.xml"]!.replace("Roster", fixtureText);
  if (placement === "unused header") files["xl/worksheets/sheet1.xml"] = files["xl/worksheets/sheet1.xml"]!.replace("</c></row>", `</c><c r="B1" t="inlineStr"><is><t>${fixtureText}</t></is></c></row>`);
  if (placement === "preamble") files["xl/worksheets/sheet1.xml"] = files["xl/worksheets/sheet1.xml"]!
    .replace('r="2"', 'r="3"').replace('r="A2"', 'r="A3"').replace('r="A1"', 'r="A2"').replace('r="1"', 'r="2"')
    .replace("<sheetData>", `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${fixtureText}</t></is></c></row>`)
    .replace("</c></row><row r=\"3\"", '</c><c r="B2" t="inlineStr"><is><t>role</t></is></c></row><row r="3"');
  writeFileSync(join(sourceRoot, "roster.xlsx"), Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)])))));
  const runtime = createIngestionRuntime({ mountedWorkspace: workspace, actor });
  await runtime.registerSource({ sourceCollectionId: "src_xlsx", label: "Sheets", rootUri: `file://${sourceRoot}`, sourceRoot });
  const batch = { sourceCollectionId: "src_xlsx", scanBatchId: "scan_xlsx", importBatchId: "imp_xlsx" };
  await runtime.dryRunScan(batch);
  await runtime.approveRawImport({ ...batch, approvedBy: actor.id });
  await runtime.importApproved(batch);
  await runtime.runParseJobs({});
  const found = await searchEvidence(workspace, actor, { q: "Ada", format: "xlsx", limit: 20, offset: 0 });
  if (placement !== "clean") {
    const source = (await workspace.ledger.readAll()).find(event => event.type === "evidence.ingested");
    if (source?.type !== "evidence.ingested") throw new Error("Missing imported workbook");
    await expect(readEvidenceOriginal(workspace, actor, source.payload.evidenceId)).rejects.toThrow("credential-risk review");
    if (placement !== "preamble") {
      await expect(readEvidenceContent(workspace, actor, source.payload.evidenceId)).rejects.toThrow("credential-risk review");
      expect(found.total).toBe(0);
    }
    return;
  }
  expect(found.total).toBe(1);
  expect(found.results[0]?.snippet).toContain("Ada");
});
