import { createHash } from "node:crypto";
import type { ExtractionArtifact, EvidenceLocator } from "./extraction-contracts.js";
import { findQuotedExactNumbers, type KnowledgeCitation, type KnowledgeProposal, type KnowledgeValue } from "./knowledge-contracts.js";
import { normalizeWrittenDate } from "./knowledge-dates.js";

export interface TableCell {
  readonly column: number;
  readonly header: string;
  readonly value: string;
}

export interface TabularRow {
  readonly row: number;
  readonly passageIndex: number;
  readonly text: string;
  readonly cells: readonly TableCell[];
  readonly locator: EvidenceLocator;
}

export interface TabularSheet {
  readonly sheet: string;
  readonly headerRow: number;
  readonly headers: readonly string[];
  readonly columnStart: number;
  readonly columnEnd: number;
  readonly rows: readonly TabularRow[];
}

export interface TableBinding {
  readonly column: number;
  readonly header: string;
  readonly predicate: string;
  readonly kind: "entity" | "fact";
  readonly entityType?: string | undefined;
  readonly valueType: "string" | "number" | "date";
}

export interface TableMapping {
  readonly sheet: string;
  readonly headerRow: number;
  readonly keyColumns: readonly number[];
  readonly bindings: readonly TableBinding[];
}

export interface TableCellChange {
  readonly column: number;
  readonly header: string;
  readonly before: string;
  readonly after: string;
}

export interface TableDiff {
  readonly added: readonly { readonly key: string; readonly row: TabularRow }[];
  readonly removed: readonly { readonly key: string; readonly row: TabularRow }[];
  readonly changed: readonly {
    readonly key: string;
    readonly before: TabularRow;
    readonly after: TabularRow;
    readonly cells: readonly TableCellChange[];
  }[];
}

export class TableMappingError extends Error {}

export function tabularSheetFromArtifact(artifact: ExtractionArtifact, sheet: string, headerRow: number): TabularSheet {
  const rows: TabularRow[] = [];
  let headers: readonly string[] | undefined;
  let columnStart = 0;
  let columnEnd = 0;
  artifact.passages.forEach((passage, passageIndex) => {
    const locator = passage.locator;
    if (locator.kind !== "csv" && locator.kind !== "xlsx") return;
    if (!("headerRow" in locator) || locator.sheet !== sheet || locator.headerRow !== headerRow) return;
    if (headers === undefined) {
      headers = locator.headers;
      columnStart = locator.columnStart;
      columnEnd = locator.columnEnd;
    } else if (headers.join("\u0000") !== locator.headers.join("\u0000") || columnStart !== locator.columnStart || columnEnd !== locator.columnEnd) {
      throw new TableMappingError("Stored table rows do not share one header.");
    }
    rows.push({ row: locator.row, passageIndex, text: passage.text, cells: locator.cells, locator });
  });
  if (headers === undefined) throw new TableMappingError("Stored extraction has no header-bound rows for that sheet.");
  return { sheet, headerRow, headers, columnStart, columnEnd, rows };
}

export function diffTabularSnapshots(before: TabularSheet | undefined, after: TabularSheet, keyColumns: readonly number[]): TableDiff {
  if (before !== undefined && (before.headers.join("\u0000") !== after.headers.join("\u0000") || before.headerRow !== after.headerRow || before.sheet !== after.sheet)) {
    throw new TableMappingError("Snapshots do not share the approved headers.");
  }
  const prior = indexRows(before?.rows ?? [], keyColumns);
  const next = indexRows(after.rows, keyColumns);
  const added = [...next.entries()].filter(([key]) => !prior.has(key)).map(([key, row]) => ({ key, row }));
  const removed = [...prior.entries()].filter(([key]) => !next.has(key)).map(([key, row]) => ({ key, row }));
  const changed = [...next.entries()].flatMap(([key, row]) => {
    const previous = prior.get(key);
    if (previous === undefined) return [];
    const columns = new Set([...previous.cells.map((cell) => cell.column), ...row.cells.map((cell) => cell.column)]);
    const cells = [...columns].sort((left, right) => left - right).flatMap((column) => {
      const beforeValue = cellValue(previous, column);
      const afterValue = cellValue(row, column);
      if (beforeValue === afterValue) return [];
      const header = row.cells.find((cell) => cell.column === column)?.header
        ?? previous.cells.find((cell) => cell.column === column)?.header
        ?? headerAt(after, column);
      return [{ column, header, before: beforeValue, after: afterValue }];
    });
    return cells.length === 0 ? [] : [{ key, before: previous, after: row, cells }];
  });
  return { added, removed, changed };
}

export function planTableMappingProposals(input: {
  readonly decisionId: string;
  readonly workspaceId: string;
  readonly schemaId: string;
  readonly mapping: TableMapping;
  readonly diff: TableDiff;
  readonly cite: (row: TabularRow) => KnowledgeCitation;
}): KnowledgeProposal[] {
  const proposals: KnowledgeProposal[] = [];
  const pushRow = (change: "added" | "removed" | "changed", key: string, row: TabularRow, columns: readonly number[]) => {
    const mentionId = mentionFor(input.decisionId, input.mapping.sheet, key);
    const entity = input.mapping.bindings.find((binding) => binding.kind === "entity");
    if (entity === undefined) throw new TableMappingError("Table mapping requires one entity column.");
    const selected = new Set(columns);
    if (change !== "changed" || selected.has(entity.column)) {
      proposals.push(proposalFor(input, change, key, row, entity, mentionId));
    } else if (columns.length > 0) {
      proposals.push(proposalFor(input, change, key, row, entity, mentionId));
    }
    for (const binding of input.mapping.bindings) {
      if (binding.kind === "entity" || !selected.has(binding.column)) continue;
      if (!cellValue(row, binding.column)) continue;
      proposals.push(proposalFor(input, change, key, row, binding, mentionId));
    }
  };
  for (const item of input.diff.added) pushRow("added", item.key, item.row, input.mapping.bindings.map((binding) => binding.column));
  for (const item of input.diff.removed) pushRow("removed", item.key, item.row, input.mapping.bindings.map((binding) => binding.column));
  for (const item of input.diff.changed) pushRow("changed", item.key, item.after, item.cells.map((cell) => cell.column));
  return proposals;
}

function proposalFor(
  input: { decisionId: string; workspaceId: string; schemaId: string; cite: (row: TabularRow) => KnowledgeCitation },
  change: string,
  key: string,
  row: TabularRow,
  binding: TableBinding,
  mentionId: string
): KnowledgeProposal {
  const value = knowledgeValue(binding, cellValue(row, binding.column));
  const proposal: KnowledgeProposal = {
    assertionId: deterministicId("as_", [input.decisionId, change, key, String(binding.column), binding.predicate]),
    workspaceId: input.workspaceId,
    kind: binding.kind,
    predicate: binding.predicate,
    value,
    evidence: [input.cite(row)],
    schemaId: input.schemaId,
    provenance: { kind: "manual" }
  };
  if (binding.kind === "entity") {
    if (!binding.entityType || binding.valueType !== "string" || value.type !== "string") {
      throw new TableMappingError("The entity column must be a string name.");
    }
    return { ...proposal, mentionId, entityType: binding.entityType };
  }
  return { ...proposal, subjectMentionId: mentionId };
}

function knowledgeValue(binding: TableBinding, raw: string): KnowledgeValue {
  if (!raw) throw new TableMappingError(`Column ${binding.header} has no stored value.`);
  if (binding.valueType === "string") return { type: "string", value: raw };
  if (binding.valueType === "number") {
    const tokens = findQuotedExactNumbers(raw);
    if (tokens.length !== 1 || tokens[0]!.start !== 0 || tokens[0]!.end !== raw.length) {
      throw new TableMappingError(`Column ${binding.header} is not one exact number.`);
    }
    return { type: "number", value: tokens[0]!.value };
  }
  if (/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(raw)) return { type: "date", value: raw };
  const written = normalizeWrittenDate(raw);
  if (written === undefined) throw new TableMappingError(`Column ${binding.header} is not a grounded date.`);
  return { type: "date", value: written, normalization: { method: "written-date.v1", sourceExpression: raw, citationIndex: 0 } };
}

function indexRows(rows: readonly TabularRow[], keyColumns: readonly number[]): Map<string, TabularRow> {
  const indexed = new Map<string, TabularRow>();
  for (const row of rows) {
    const key = keyColumns.map((column) => cellValue(row, column)).join("\u0000");
    if (indexed.has(key)) throw new TableMappingError("A row key is not unique in the stored sheet.");
    indexed.set(key, row);
  }
  return indexed;
}

function cellValue(row: TabularRow, column: number): string {
  return row.cells.find((cell) => cell.column === column)?.value ?? "";
}

function headerAt(sheet: TabularSheet, column: number): string {
  return sheet.headers[column - sheet.columnStart] ?? `Column ${column}`;
}

function mentionFor(decisionId: string, sheet: string, key: string): string {
  return deterministicId("mention_", [decisionId, sheet, key]);
}

function deterministicId(prefix: string, parts: readonly string[]): string {
  return `${prefix}${createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 24)}`;
}
