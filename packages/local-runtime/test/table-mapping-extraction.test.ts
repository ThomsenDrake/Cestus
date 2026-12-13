import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { createFakeMountedWorkspace } from "../../ingestion/test/runtime-test-helpers.js";
import { createIngestionRuntime } from "../../ingestion/src/runtime.js";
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
  writeFileSync(join(sourceRoot, "current.csv"), "id,name,county,signed\n1,Ada Morales,N/A,03/04/2024\n3,Cy,Osceola,03/04/2024\n");
  const sheet = `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Fee schedule</t></is></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>name</t></is></c><c r="B3" t="inlineStr"><is><t>signed</t></is></c></row><row r="4"><c r="A4" t="inlineStr"><is><t>Ada</t></is></c><c r="B4" s="1"><v>45694</v></c></row></sheetData></worksheet>`;
  const workbook = Buffer.from(zipSync({
    "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Fees" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    "xl/styles.xml": strToU8(`<?xml version="1.0"?><styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`),
    "xl/worksheets/sheet1.xml": strToU8(sheet)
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
    const artifact = JSON.parse((await workspace.derivativeStore.get(event.payload.outputHash as `sha256:${string}`)).toString("utf8")) as { format: string; passages: { locator: { sheet?: string } }[] };
    const sheetName = artifact.passages[0]?.locator.sheet ?? artifact.format;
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
  const events = await service.execute({
    action: "mapTable", decisionId: "map_roster_files", expectedRevision: (await workspace.ledger.readAll()).length,
    sheet: "current.csv", headerRow: 1, priorSheet: "prior.csv", priorHeaderRow: 1, keyColumns: [1],
    evidenceId: current.evidenceId, extractionId: current.extractionId,
    priorEvidenceId: prior.evidenceId, priorExtractionId: prior.extractionId, bindings
  }, actor);
  const proposals = events.filter(event => event.type === "knowledge.proposed");
  expect(proposals.some(event => event.type === "knowledge.proposed" && event.payload.kind === "entity" && event.payload.value.type === "string" && event.payload.value.value === "Bea")).toBe(false);
  expect(proposals).toEqual(expect.arrayContaining([
    expect.objectContaining({ payload: expect.objectContaining({ value: { type: "string", value: "Ada Morales" } }) }),
    expect.objectContaining({ payload: expect.objectContaining({ value: { type: "date", value: "2024-03-04", normalization: expect.objectContaining({ sourceExpression: "03/04/2024" }) } }) })
  ]));
  const graph = await service.read(actor);
  expect(graph.proposals.every(proposal => proposal.reviewState === "proposed")).toBe(true);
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
});
