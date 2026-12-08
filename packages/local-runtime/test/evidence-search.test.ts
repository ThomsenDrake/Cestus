import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFakeMountedWorkspace } from "../../ingestion/test/runtime-test-helpers.js";
import { createIngestionRuntime, runAfterLedgerCommit } from "../../ingestion/src/runtime.js";
import { syntheticPdf } from "../../ingestion/test/fixtures/synthetic-pdf.js";
import { InMemoryHelixGraphTransport } from "../../helix-contrib/src/index.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { readOntologyWorkspaceFromHelix, syncLedgerToHelix } from "../../ontology/src/helix-adapter.js";
import { createEvidenceExcerptCopy, readEvidenceContent, readEvidenceOriginal, searchEvidence, resolveExternalDocumentSelection, resolveKnowledgeCitation } from "../src/evidence-content.js";
import { handleEvidenceHttpRoute } from "../src/evidence-http-routes.js";
import { createWorkspaceKnowledgeService, handleKnowledgeHttpRoute } from "../src/knowledge-http-routes.js";
import { createKnowledgeGraphGateway } from "../src/knowledge-graph-gateway.js";
import { extractionArtifactSchema } from "../../ontology/src/extraction-contracts.js";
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
async function excerptFixture(clean = "Café program is active.", selected = "program is active.") {
  const flagged = "Password: synthetic-fixture";
  const workspace = await prepared(`${clean}\n\n${flagged}`);
  const events = await workspace.ledger.readAll();
  const source = events.findLast(event => event.type === "ingestion.parse.completed")!;
  if (source.type !== "ingestion.parse.completed") throw new Error("Missing fixture extraction");
  const extractionHash = source.payload.outputHash as `sha256:${string}`;
  const artifact = extractionArtifactSchema.parse(JSON.parse((await workspace.derivativeStore.get(extractionHash)).toString()));
  function excerpt(text: string) {
    const passageIndex = artifact.passages.findIndex(passage => passage.text.includes(text));
    const passage = artifact.passages[passageIndex]!.text;
    const startByte = Buffer.byteLength(passage.slice(0, passage.indexOf(text)));
    return { passageIndex, startByte, endByte: startByte + Buffer.byteLength(text), passageHash: hash(passage), excerptHash: hash(text) };
  }
  return { workspace, clean, flagged, excerpt, events, input: { evidenceId: source.payload.evidenceId, extractionId: source.payload.parseJobId, extractionHash, excerpts: [excerpt(selected)] } };
}
async function markPublicSafe(workspace: Awaited<ReturnType<typeof prepared>>, evidenceId: string) {
  const governance = new GovernanceService({ ledger: workspace.ledger, actor });
  const policy = { policyId: "gov_policy_default", version: "0.1.0" };
  await governance.classifyEvidence({ evidenceId, policy, classifier: { actorId: actor.id, kind: "human", label: actor.label }, tags: [{ tag: "public_safe", rationale: "Reviewed synthetic fixture", confidence: 1 }] });
  await governance.reviewEvidenceGovernance({ evidenceId, policy, reviewedBy: actor.id, decisions: [{ tag: "public_safe", action: "affirm", rationale: "Reviewed synthetic fixture" }] });
}
it("creates a human-attributed, independently reviewed copy whose citations map to exact source bytes", async () => {
  const { workspace, clean, excerpt, input } = await excerptFixture();
  await markPublicSafe(workspace, input.evidenceId);
  const response = await handleEvidenceHttpRoute({
    request: { method: "POST", url: "/api/evidence/excerpt-copies", body: JSON.stringify(input) },
    ledger: workspace.ledger, mountedWorkspace: workspace, actor
  });
  expect(response?.status).toBe(201);
  const { evidenceId, extractionId } = JSON.parse(response!.body);
  const beforeReview = await workspace.ledger.readAll();
  expect(beforeReview.find(event => event.type === "evidence.ingested" && event.payload.evidenceId === evidenceId)).toMatchObject({ context: { actor }, payload: { derivation: input } });
  const content = await readEvidenceContent(workspace, actor, evidenceId, extractionId);
  expect(content.derivation).toEqual(input);
  expect(content.item.governanceTags).toEqual([]);
  expect(content.extraction?.text).toBe("program is active.");
  expect(await resolveKnowledgeCitation(workspace, actor, content.citations[0]!)).toBe("program is active.");
  expect(Buffer.from((await readEvidenceOriginal(workspace, actor, evidenceId)).base64, "base64").toString()).toBe("program is active.");
  const selection = { evidenceId, extractionId, passageIndexes: [0] };
  await expect(resolveExternalDocumentSelection(workspace, actor, selection)).rejects.toThrow("Review this evidence as public_safe");
  await markPublicSafe(workspace, evidenceId);
  await expect(resolveExternalDocumentSelection(workspace, actor, selection)).resolves.toMatchObject({ passages: [{ text: "program is active." }] });
  await expect(readEvidenceContent(workspace, actor, input.evidenceId, input.extractionId)).rejects.toThrow("Content requires credential-risk review");
  const whole = await createEvidenceExcerptCopy(workspace, actor, { ...input, excerpts: [excerpt(clean)] });
  expect((await readEvidenceContent(workspace, actor, whole.evidenceId)).extraction?.text).toBe(clean);
  await new GovernanceService({ ledger: workspace.ledger, actor }).quarantineEvidence({
    evidenceId: input.evidenceId, quarantineId: "quarantine_excerpt_source", quarantinedBy: actor.id, reason: "Synthetic source revocation", lockLevel: "all"
  });
  await expect(resolveExternalDocumentSelection(workspace, actor, selection)).rejects.toThrow("unavailable under current provenance or governance");
});
it("rejects tampered and non-contiguous excerpts, retained flagged text, and nonhuman requests without writes", async () => {
  const { workspace, flagged, excerpt, input, events } = await excerptFixture();
  for (const excerptHash of [hash("bad hash"), hash("program active.")]) {
    await expect(createEvidenceExcerptCopy(workspace, actor, { ...input, excerpts: [{ ...input.excerpts[0], excerptHash }] })).rejects.toThrow("contiguous UTF-8 span");
  }
  await expect(createEvidenceExcerptCopy(workspace, actor, { ...input, excerpts: [excerpt(flagged)] })).rejects.toThrow("Content requires credential-risk review");
  await expect(createEvidenceExcerptCopy(workspace, { ...actor, kind: "agent" }, input)).rejects.toThrow("Evidence access is not authorized");
  expect(await workspace.ledger.readAll()).toEqual(events);
});
it("rejects a value-only excerpt from a flagged label line", async () => {
  const { workspace, excerpt, input, events } = await excerptFixture();
  await expect(createEvidenceExcerptCopy(workspace, actor, { ...input, excerpts: [excerpt("synthetic-fixture")] }))
    .rejects.toThrow("Content requires credential-risk review");
  expect(await workspace.ledger.readAll()).toEqual(events);
});
it("rejects a value when the corresponding detector match spans source passages", async () => {
  const { workspace, excerpt, input, events } = await excerptFixture("Café program is active.\n\napi\n\nkey: synthetic-cross");
  await expect(createEvidenceExcerptCopy(workspace, actor, { ...input, excerpts: [excerpt("synthetic-cross")] }))
    .rejects.toThrow("Content requires credential-risk review");
  expect(await workspace.ledger.readAll()).toEqual(events);
});
it("can copy a heading from the same passage as a flagged title on another line", async () => {
  const { workspace, input } = await excerptFixture("Deputy Secretary\nCafé program is active.");
  const copy = await createEvidenceExcerptCopy(workspace, actor, input);
  expect((await readEvidenceContent(workspace, actor, copy.evidenceId)).extraction?.text).toBe("program is active.");
});
it("authors and separately reviews exact hand citations to a memo copy and typed fee quotes", async () => {
  const memo = "Example Sheriff participates in the 287(g) Task Force Model as of 2/6/2025.";
  const fees = "Example Sheriff: Total Estimate $12.50. Total Due: $800.10.";
  const { workspace, input } = await excerptFixture(memo, memo);
  const copy = await createEvidenceExcerptCopy(workspace, actor, input);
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
  const memoRef = { evidenceId: copy.evidenceId, extractionId: copy.extractionId, passageIndex: 0 };
  const cite = (quote: string) => ({ ...memoRef, quote });
  const entity = { assertionId: "as_hand_agency", schemaId: "investigation.v1", kind: "entity", predicate: "name",
    value: { type: "string", value: "Example Sheriff" }, entityType: "agency", mentionId: "mention_hand_agency",
    evidence: [cite("Example Sheriff")] };
  const before = await workspace.ledger.readAll();
  await submit("propose-manual", { proposal: entity }, 503, { ...actor, kind: "agent" });
  await submit("propose-manual", { proposal: { ...entity, provenance: { kind: "provider" } } }, 409);
  await submit("propose-manual", { proposal: { ...entity, modelScore: 1 } }, 409);
  await submit("propose-manual", { proposal: { ...entity, evidence: [cite("EXAMPLE SHERIFF")] } }, 409);
  await submit("propose-manual", { proposal: { ...entity, evidence: [{ ...cite("Example Sheriff"), extractionId: input.extractionId }] } }, 409);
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
    evidenceId: input.evidenceId, quarantineId: "quarantine_hand_citation", quarantinedBy: actor.id, reason: "Synthetic source revocation", lockLevel: "all"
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
it("advances the Helix watermark after an HTTP excerpt copy", async () => {
  const { workspace, input } = await excerptFixture();
  const transport = new InMemoryHelixGraphTransport();
  const databaseName = workspace.workspaceId;
  const sync = async () => syncLedgerToHelix({
    transport, databaseName, events: await workspace.ledger.readAll(),
    blobStore: workspace.blobStore, derivativeStore: workspace.derivativeStore, incrementalOnly: true
  });
  await sync();
  const response = await handleEvidenceHttpRoute({
    request: { method: "POST", url: "/api/evidence/excerpt-copies", body: JSON.stringify(input) },
    ledger: workspace.ledger, mountedWorkspace: workspace, actor,
    syncWorkspace: mount => runAfterLedgerCommit(async () => { await sync(); return { ok: true, stale: false }; }, mount)
  });
  expect(response?.status).toBe(201);
  await expect(readOntologyWorkspaceFromHelix({ transport, databaseName, ledger: workspace.ledger })).resolves.toBeDefined();
  expect(JSON.parse(response!.body).helixSync).toEqual({ ok: true, stale: false });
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
it("does not reuse previous snippets when an original or derivative becomes unreadable", async () => {
  const workspace = await prepared();
  expect((await searchEvidence(workspace, actor, query)).total).toBe(2);
  const originals = vi.spyOn(workspace.blobStore, "get").mockRejectedValue(new Error("Hash mismatch"));
  expect((await searchEvidence(workspace, actor, query)).total).toBe(0);
  originals.mockRestore();
  vi.spyOn(workspace.derivativeStore, "get").mockRejectedValue(new Error("Missing derivative"));
  expect((await searchEvidence(workspace, actor, query)).results).toEqual([]);
});
