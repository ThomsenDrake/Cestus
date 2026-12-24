import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { createFakeMountedWorkspace } from "../../ingestion/test/runtime-test-helpers.js";
import { createIngestionRuntime } from "../../ingestion/src/runtime.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { createWorkspaceKnowledgeService } from "../src/knowledge-http-routes.js";

const actor = { id: "actor_table", kind: "human" as const, label: "Table reviewer" };
const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });

it("maps an extracted workbook through the workspace knowledge service", async () => {
  const workspace = createFakeMountedWorkspace();
  roots.push(workspace.rootDir);
  const sourceRoot = join(workspace.rootDir, "tables");
  mkdirSync(sourceRoot);
  writeFileSync(join(sourceRoot, "prior.csv"), "id,name,county,signed\n1,Ada,Orange,03/04/2024\n2,Bea,Seminole,03/04/2024\n");
  writeFileSync(join(sourceRoot, "current.csv"), "id,name,county,signed\n1,Ada Morales,,03/04/2024\n3,Cy,Osceola,03/04/2024\n");
  writeFileSync(join(sourceRoot, "empty.csv"), "id,name,county,signed\n");
  writeFileSync(join(sourceRoot, "blank.csv"), "\n");
  const sheet = `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Fee schedule</t></is></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>name</t></is></c><c r="B3" t="inlineStr"><is><t>signed</t></is></c></row><row r="4"><c r="A4" t="inlineStr"><is><t>Ada</t></is></c><c r="B4" s="1"><v>45694</v></c></row></sheetData></worksheet>`;
  const workbook = Buffer.from(zipSync({
    "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Fees" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    "xl/styles.xml": strToU8(`<?xml version="1.0"?><styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`),
    "xl/worksheets/sheet1.xml": strToU8(sheet.replace("</sheetData>", '<row r="5"><c r="A5"><f>1+1</f></c></row></sheetData>'))
  }));
  writeFileSync(join(sourceRoot, "fees.xlsx"), workbook);
  const runtime = createIngestionRuntime({ mountedWorkspace: workspace, actor });
  await runtime.registerSource({ sourceCollectionId: "src_tables", label: "Tables", rootUri: `file://${sourceRoot}`, sourceRoot });
  const batch = { sourceCollectionId: "src_tables", scanBatchId: "scan_tables", importBatchId: "imp_tables" };
  await runtime.dryRunScan(batch);
  await runtime.approveRawImport({ ...batch, approvedBy: actor.id });
  await runtime.importApproved(batch);
  await runtime.runParseJobs({});
  const service = createWorkspaceKnowledgeService(workspace);
  const bySheet = new Map<string, { evidenceId: string; extractionId: string }>();
  for (const event of await workspace.ledger.readAll()) {
    if (event.type !== "ingestion.parse.completed") continue;
    const artifact = JSON.parse((await workspace.derivativeStore.get(event.payload.outputHash as `sha256:${string}`)).toString("utf8")) as { format: string; tableHeaders?: { sheet: string }[]; passages: { locator: { sheet?: string } }[] };
    const sheetName = artifact.passages[0]?.locator.sheet ?? artifact.tableHeaders?.[0]?.sheet ?? artifact.format;
    bySheet.set(sheetName, { evidenceId: event.payload.evidenceId, extractionId: event.payload.parseJobId });
  }
  await service.execute({
    action: "setNumericDateOrder", decisionId: "table_dates", expectedRevision: (await workspace.ledger.readAll()).length,
    order: "month-day", rationale: "The roster uses month/day/year."
  }, actor);
  const current = bySheet.get("current.csv");
  const prior = bySheet.get("prior.csv");
  if (!current || !prior) throw new Error("CSV snapshots were not extracted.");
  const bindings = [
    { column: 1, header: "id", predicate: "identifier", kind: "fact" as const, valueType: "string" as const },
    { column: 2, header: "name", predicate: "name", kind: "entity" as const, entityType: "person", valueType: "string" as const },
    { column: 3, header: "county", predicate: "description", kind: "fact" as const, valueType: "string" as const },
    { column: 4, header: "signed", predicate: "date", kind: "fact" as const, valueType: "date" as const }
  ];
  const command = {
    action: "mapTable", decisionId: "map_roster_files", expectedRevision: (await workspace.ledger.readAll()).length,
    sheet: "current.csv", headerRow: 1, priorSheet: "prior.csv", priorHeaderRow: 1, keyColumns: [1],
    evidenceId: current.evidenceId, extractionId: current.extractionId,
    priorEvidenceId: prior.evidenceId, priorExtractionId: prior.extractionId, bindings
  };
  await service.execute({ ...command, decisionId: "map_prior", ...prior, sheet: "prior.csv",
    priorEvidenceId: undefined, priorExtractionId: undefined, priorSheet: undefined, priorHeaderRow: undefined }, actor);
  const priorGraph = await service.read(actor);
  const { assertionId, proposalEventId } = priorGraph.proposals.find(proposal => proposal.kind === "entity" && proposal.value.type === "string" && proposal.value.value === "Bea")!;
  await service.execute({ action: "review", decisionId: "accept_prior", expectedRevision: priorGraph.revision,
    reviews: [{ assertionId, proposalEventId, action: "accept", rationale: "Reviewed prior roster." }] }, actor);
  command.expectedRevision = (await service.read()).revision;
  const events = await service.execute(command, actor);
  const proposals = events.filter(event => event.type === "knowledge.proposed");
  expect(proposals.some(event => event.type === "knowledge.proposed" && event.payload.kind === "entity" && event.payload.value.type === "string" && event.payload.value.value === "Bea")).toBe(false);
  expect(proposals).toEqual(expect.arrayContaining([
    expect.objectContaining({ payload: expect.objectContaining({ value: { type: "string", value: "Ada Morales" } }) }),
    expect.objectContaining({ payload: expect.objectContaining({ value: { type: "date", value: "2024-03-04", normalization: expect.objectContaining({ sourceExpression: "03/04/2024" }) } }) })
  ]));
  const graph = await service.read(actor);
  expect(graph.proposals.find(proposal => proposal.assertionId === assertionId)?.reviewState).toBe("accepted");
  expect(graph.proposals.filter(proposal => proposal.assertionId !== assertionId).every(proposal => proposal.reviewState === "proposed")).toBe(true);
  const mixed = [
    expect.objectContaining({ kind: "row-removed", priorRow: 3 }),
    expect.objectContaining({ kind: "cell-cleared", priorRow: 2, currentRow: 2, column: 3 })
  ];
  expect(graph.tableSourceChanges).toEqual(expect.arrayContaining(mixed));
  expect(graph.tableSourceChanges).toHaveLength(2);
  expect(await service.execute(command, actor)).toEqual(events);
  const blank = bySheet.get("csv")!;
  const empty = bySheet.get("empty.csv")!;
  const revision = (await service.read()).revision;
  await expect(service.execute({ ...command, decisionId: "missing_header", expectedRevision: revision, ...blank, sheet: "blank.csv" }, actor)).rejects.toThrow(/header/i);
  const removals = await service.execute({ ...command, decisionId: "header_only", expectedRevision: revision, ...empty, sheet: "empty.csv" }, actor);
  expect(removals.map(event => event.type)).toEqual(["knowledge.table.source_changed", "knowledge.table.source_changed"]);
  expect((await service.read(actor)).tableSourceChanges).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "row-removed", priorRow: 2,
      current: expect.objectContaining({ ...empty, sheet: "empty.csv", headerRow: 1, extractionContentHash: expect.stringMatching(/^sha256:/), provenanceEventIds: expect.any(Array) }) })
  ]));
  expect((await service.read(actor)).proposals).toEqual(graph.proposals);
  const feeEntry = bySheet.get("Fees");
  if (!feeEntry) throw new Error("Workbook was not extracted.");
  const dated = await service.execute({
    action: "mapTable", decisionId: "map_fees", expectedRevision: (await workspace.ledger.readAll()).length,
    sheet: "Fees", headerRow: 3, keyColumns: [1], evidenceId: feeEntry.evidenceId, extractionId: feeEntry.extractionId,
    bindings: [
      { column: 1, header: "name", predicate: "name", kind: "entity", entityType: "person", valueType: "string" },
      { column: 2, header: "signed", predicate: "date", kind: "fact", valueType: "date" }
    ]
  }, actor);
  expect(dated.some(event => event.type === "knowledge.proposed" && event.payload.value.type === "date" && event.payload.value.value === "2025-02-06")).toBe(true);
  await new GovernanceService({ ledger: workspace.ledger, actor }).quarantineEvidence({
    evidenceId: empty.evidenceId, quarantineId: "quarantine_empty_roster", quarantinedBy: actor.id, reason: "Synthetic source revocation", lockLevel: "all"
  });
  expect((await service.read(actor)).tableSourceChanges).toHaveLength(2);
});

it("maps a split >1200-character string cell end-to-end across contiguous chunk citations", async () => {
  const workspace = createFakeMountedWorkspace();
  roots.push(workspace.rootDir);
  const sourceRoot = join(workspace.rootDir, "split-table");
  mkdirSync(sourceRoot);
  const longDescription = Array.from({ length: 130 }, (_, i) => `Clause-${i} governs detention billing.`).join(" ");
  expect(longDescription.length).toBeGreaterThan(1_500);
  const workbook = Buffer.from(zipSync({
    "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Contracts" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    "xl/worksheets/sheet1.xml": strToU8(
      `<?xml version="1.0"?><worksheet><sheetData>` +
      `<row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>agency</t></is></c><c r="C1" t="inlineStr"><is><t>description</t></is></c></row>` +
      `<row r="2"><c r="A2" t="inlineStr"><is><t>CTR-1</t></is></c><c r="B2" t="inlineStr"><is><t>Orange County</t></is></c><c r="C2" t="inlineStr"><is><t>${longDescription}</t></is></c></row>` +
      `</sheetData></worksheet>`
    )
  }));
  writeFileSync(join(sourceRoot, "contracts.xlsx"), workbook);
  const runtime = createIngestionRuntime({ mountedWorkspace: workspace, actor });
  await runtime.registerSource({ sourceCollectionId: "src_split", label: "Split Table", rootUri: `file://${sourceRoot}`, sourceRoot });
  const batch = { sourceCollectionId: "src_split", scanBatchId: "scan_split", importBatchId: "imp_split" };
  await runtime.dryRunScan(batch);
  await runtime.approveRawImport({ ...batch, approvedBy: actor.id });
  await runtime.importApproved(batch);
  await runtime.runParseJobs({});
  const completed = (await workspace.ledger.readAll()).find(event => event.type === "ingestion.parse.completed");
  if (!completed || completed.type !== "ingestion.parse.completed") throw new Error("Expected completed parse job");

  const service = createWorkspaceKnowledgeService(workspace);
  const proposed = await service.execute({
    action: "mapTable",
    decisionId: "map_split_desc",
    expectedRevision: (await workspace.ledger.readAll()).length,
    sheet: "Contracts",
    headerRow: 1,
    keyColumns: [1],
    evidenceId: completed.payload.evidenceId,
    extractionId: completed.payload.parseJobId,
    bindings: [
      { column: 2, header: "agency", predicate: "name", kind: "entity", entityType: "organization", valueType: "string" },
      { column: 3, header: "description", predicate: "description", kind: "fact", valueType: "string" }
    ]
  }, actor);
  const descProposal = proposed.find(
    event => event.type === "knowledge.proposed" && event.payload.predicate === "description"
  );
  expect(descProposal?.type).toBe("knowledge.proposed");
  if (descProposal?.type === "knowledge.proposed") {
    expect(descProposal.payload.value).toEqual({ type: "string", value: longDescription });
    expect(descProposal.payload.evidence.length).toBeGreaterThan(1);
  }
});
