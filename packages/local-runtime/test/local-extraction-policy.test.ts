import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createFakeMountedWorkspace } from "../../ingestion/test/runtime-test-helpers.js";
import { createIngestionRuntime } from "../../ingestion/src/runtime.js";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import { createDocumentProcessingService } from "../src/document-processing.js";
import { readEvidenceContent, resolveExternalDocumentSelection } from "../src/evidence-content.js";
import { createWorkspaceKnowledgeService } from "../src/knowledge-http-routes.js";

const actor = { id: "actor_local_extraction", kind: "human" as const, label: "Local investigator" };
const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });

it("extracts quoted literals from non-public evidence without opening an external provider", async () => {
  const workspace = createFakeMountedWorkspace();
  roots.push(workspace.rootDir);
  const sourceRoot = join(workspace.rootDir, "records");
  mkdirSync(sourceRoot);
  const text = "On 2024-03-14 Baker Agency recorded 48 dollars for contract IGSA-14.";
  writeFileSync(join(sourceRoot, "detention-note.txt"), text);
  const runtime = createIngestionRuntime({ mountedWorkspace: workspace, actor });
  await runtime.registerSource({ sourceCollectionId: "src_local", label: "Synthetic detention note", rootUri: `file://${sourceRoot}`, sourceRoot });
  const batch = { sourceCollectionId: "src_local", scanBatchId: "scan_local", importBatchId: "imp_local" };
  await runtime.dryRunScan(batch);
  await runtime.approveRawImport({ ...batch, approvedBy: actor.id });
  await runtime.importApproved(batch);
  await runtime.runParseJobs({});

  const events = await workspace.ledger.readAll();
  const ingested = events.find((event) => event.type === "evidence.ingested");
  if (ingested?.type !== "evidence.ingested") throw new Error("Expected ingested evidence.");
  const content = await readEvidenceContent(workspace, actor, ingested.payload.evidenceId);
  const citation = content.citations.find((item) => item.quote.includes("2024-03-14"));
  if (!citation) throw new Error("Expected a parsed passage.");
  const governance = buildGovernanceProjection(await workspace.ledger.readAll()).evidenceGovernance.get(ingested.payload.evidenceId);
  expect(governance?.currentTags.get("public_safe")?.status).not.toBe("active");

  await expect(resolveExternalDocumentSelection(workspace, actor, {
    evidenceId: citation.evidenceId,
    extractionId: citation.extractionId,
    passageIndexes: [citation.passageIndex]
  })).rejects.toThrow(/public_safe/);

  const service = createWorkspaceKnowledgeService(workspace);
  const revision = async () => (await service.read(actor)).revision;
  await service.execute({
    action: "authorizeLocalExtraction",
    posture: "local-only",
    rationale: "Read this detention note on the machine. Do not send it to a provider.",
    decisionId: "local_only_detention_note",
    expectedRevision: await revision()
  }, actor);
  expect(buildGovernanceProjection(await workspace.ledger.readAll()).evidenceGovernance.get(ingested.payload.evidenceId)?.currentTags.get("public_safe")?.status).not.toBe("active");
  await expect(resolveExternalDocumentSelection(workspace, actor, {
    evidenceId: citation.evidenceId,
    extractionId: citation.extractionId,
    passageIndexes: [citation.passageIndex]
  })).rejects.toThrow(/local-only extraction authorization does not grant an external provider/);

  const before = (await workspace.ledger.readAll()).length;
  const processing = createDocumentProcessingService({
    ledger: workspace.ledger,
    workspaceId: workspace.workspaceId,
    derivativeStore: workspace.derivativeStore,
    resolveSelection: (selection, selectedActor) => resolveExternalDocumentSelection(workspace, selectedActor, selection)
  });
  await expect(processing.preview({
    selection: { evidenceId: citation.evidenceId, extractionId: citation.extractionId, passageIndexes: [citation.passageIndex] },
    operation: "knowledge-extraction.v1",
    budgetUsd: 0.05
  }, actor)).rejects.toThrow(/public_safe|local-only/);
  expect(await workspace.ledger.readAll()).toHaveLength(before);

  const extracted = await service.execute({
    action: "extractLocalLiterals",
    citation,
    decisionId: "extract_detention_note",
    expectedRevision: await revision()
  }, actor);
  expect(extracted.some((event) => event.type === "knowledge.reviewed")).toBe(false);
  const read = await service.read(actor);
  const literals = read.proposals.filter((proposal) => proposal.provenance.kind === "deterministic");
  expect(literals.map((proposal) => proposal.reviewState)).toEqual(["proposed", "proposed"]);
  expect(literals.find((proposal) => proposal.predicate === "amount")?.value).toEqual({ type: "number", value: 48 });
  expect(literals.find((proposal) => proposal.predicate === "date")?.value).toEqual({ type: "date", value: "2024-03-14" });
  expect(read.localExtraction.posture).toBe("local-only");
  expect(read.entities).toEqual([]);
});
