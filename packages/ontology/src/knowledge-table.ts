import { createHash } from "node:crypto";
import type { ExtractionArtifact, EvidenceLocator, ExtractedTableHeader } from "./extraction-contracts.js";
import { findQuotedExactNumbers, type KnowledgeCitation, type KnowledgeProposal, type KnowledgeValue } from "./knowledge-contracts.js";
import { normalizeWrittenDate, partialDateSchema } from "./knowledge-dates.js";

export interface TableCell {
  readonly column: number;
  readonly header: string;
  readonly value: string;
}

export interface TabularRowChunk {
  readonly passageIndex: number;
  readonly text: string;
  readonly cells: readonly TableCell[];
  readonly locator: EvidenceLocator;
}

export interface TabularRow {
  readonly row: number;
  readonly passageIndex: number;
  readonly text: string;
  readonly cells: readonly TableCell[];
  readonly locator: EvidenceLocator;
  readonly chunks?: readonly TabularRowChunk[];
}

export interface TabularSheet {
  readonly sheet: string;
  readonly headerRow: number;
  readonly headers: readonly string[];
  readonly columnStart: number;
  readonly columnEnd: number;
  readonly rows: readonly TabularRow[];
  readonly incompleteRows?: boolean;
  readonly declaredHeaders?: ExtractedTableHeader["declaredHeaders"];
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

export interface BoundedTableDiff extends TableDiff {
  readonly totalAdded: number;
  readonly totalRemoved: number;
  readonly totalChanged: number;
  readonly beforeRowCount: number;
  readonly afterRowCount: number;
  readonly comparedBeforeRowCount: number;
  readonly comparedAfterRowCount: number;
  readonly sampled: boolean;
  readonly truncated: boolean;
}

export const TABULAR_COMPARISON_MAX_INDEXED_ROWS = 100_000;

export class TableMappingError extends Error {}

export function tabularRowChunkGroupKey(locator: EvidenceLocator): string | undefined {
  if ((locator.kind !== "csv" && locator.kind !== "xlsx") || !("headerRow" in locator)) {
    return undefined;
  }
  if (locator.chunkCount === undefined || locator.chunkCount <= 1) {
    return undefined;
  }
  return `${locator.kind}\0${locator.sheet}\0${locator.headerRow}\0${locator.row}`;
}

export function mergeTabularRowCellsLossless(
  chunks: readonly { readonly chunkIndex?: number | undefined; readonly cells: readonly TableCell[] }[]
): readonly TableCell[] {
  const ordered = [...chunks].sort((left, right) => (left.chunkIndex ?? 0) - (right.chunkIndex ?? 0));
  const merged = new Map<number, { column: number; header: string; value: string }>();
  for (const chunk of ordered) {
    for (const cell of chunk.cells) {
      const prior = merged.get(cell.column);
      if (prior !== undefined) {
        prior.value = `${prior.value}${cell.value}`;
      } else {
        merged.set(cell.column, { column: cell.column, header: cell.header, value: cell.value });
      }
    }
  }
  return [...merged.values()].sort((left, right) => left.column - right.column);
}

export function tabularSheetFromArtifact(artifact: ExtractionArtifact, sheet: string, headerRow: number): TabularSheet {
  const rows: TabularRow[] = [];
  const rowIndexByNumber = new Map<number, number>();
  const header: ExtractedTableHeader | undefined = artifact.tableHeaders?.find(header => header.sheet === sheet && header.headerRow === headerRow);
  let headers: readonly string[] | undefined = header?.headers;
  let columnStart = header?.columnStart ?? 0;
  let columnEnd = header?.columnEnd ?? 0;
  artifact.passages.forEach((passage, passageIndex) => {
    const locator = passage.locator;
    if (locator.kind !== "csv" && locator.kind !== "xlsx") return;
    if (!("headerRow" in locator) || locator.sheet !== sheet || locator.headerRow !== headerRow) return;
    const locatorHeaders = locator.headers;
    if (headers === undefined) {
      if (locatorHeaders === undefined) {
        throw new TableMappingError("Stored extraction has no verified header for that sheet.");
      }
      headers = locatorHeaders;
      columnStart = locator.columnStart;
      columnEnd = locator.columnEnd;
    } else if (
      (locatorHeaders !== undefined && !sameHeaders(headers, locatorHeaders)) ||
      columnStart !== locator.columnStart ||
      columnEnd !== locator.columnEnd
    ) {
      throw new TableMappingError("Stored table rows do not share one header.");
    }
    const existingIndex = rowIndexByNumber.get(locator.row);
    if (existingIndex !== undefined && locator.chunkCount !== undefined && locator.chunkCount > 1) {
      const existing = rows[existingIndex]!;
      const priorChunks: TabularRowChunk[] = existing.chunks
        ? [...existing.chunks]
        : [{ passageIndex: existing.passageIndex, text: existing.text, cells: existing.cells, locator: existing.locator }];
      priorChunks.push({ passageIndex, text: passage.text, cells: locator.cells, locator });
      const mergedCells = mergeTabularRowCellsLossless(
        priorChunks.map((chunk) => ({
          chunkIndex: "chunkIndex" in chunk.locator ? chunk.locator.chunkIndex : undefined,
          cells: chunk.cells
        }))
      );
      rows[existingIndex] = {
        row: existing.row,
        passageIndex: existing.passageIndex,
        text: existing.text,
        cells: mergedCells,
        locator: existing.locator,
        chunks: priorChunks
      };
      return;
    }
    rowIndexByNumber.set(locator.row, rows.length);
    rows.push({ row: locator.row, passageIndex, text: passage.text, cells: locator.cells, locator });
  });
  if (headers === undefined) throw new TableMappingError("Stored extraction has no verified header for that sheet.");
  return { sheet, headerRow, headers, columnStart, columnEnd, rows,
    incompleteRows: header?.incompleteRows ?? false, declaredHeaders: header?.declaredHeaders };
}

export function diffTabularSnapshots(before: TabularSheet | undefined, after: TabularSheet, keyColumns: readonly number[]): TableDiff {
  if (before !== undefined && !sameTableHeaders(before, after)) {
    throw new TableMappingError("Snapshots do not share the approved headers.");
  }
  const prior = indexRows(before?.rows ?? [], keyColumns);
  const next = indexRows(after.rows, keyColumns);
  const added = [...next.entries()].filter(([key]) => !prior.has(key)).map(([key, row]) => ({ key, row }));
  const removed = after.incompleteRows ? [] : [...prior.entries()].filter(([key]) => !next.has(key)).map(([key, row]) => ({ key, row }));
  const changed = [...next.entries()].flatMap(([key, row]) => {
    const previous = prior.get(key);
    if (previous === undefined) return [];
    const cells = diffRowCells(after, previous, row);
    return cells.length === 0 ? [] : [{ key, before: previous, after: row, cells }];
  });
  return { added, removed, changed };
}

export function diffTabularSnapshotsBounded(
  before: TabularSheet | undefined,
  after: TabularSheet,
  keyColumns: readonly number[],
  options: { readonly limit: number; readonly maxIndexedRows?: number }
): BoundedTableDiff {
  if (before !== undefined && !sameTableHeaders(before, after)) {
    throw new TableMappingError("Snapshots do not share the approved headers.");
  }
  const maxIndexedRows = options.maxIndexedRows ?? TABULAR_COMPARISON_MAX_INDEXED_ROWS;
  if (!Number.isSafeInteger(maxIndexedRows) || maxIndexedRows < 1) {
    throw new TableMappingError("Workbook comparison streaming ceiling must be a positive integer.");
  }
  const beforeRows = before?.rows ?? [];
  const afterRows = after.rows;
  const beforeRowCount = beforeRows.length;
  const afterRowCount = afterRows.length;
  const sampled = beforeRowCount > maxIndexedRows || afterRowCount > maxIndexedRows;
  const maxCount = Math.max(beforeRowCount, afterRowCount, 1);
  const sampleThreshold = sampled ? Math.max(1, Math.floor(0xffffffff * (maxIndexedRows / maxCount))) : 0xffffffff;
  const includeKey = (key: string) =>
    !sampled || createHash("sha256").update(key).digest().readUInt32BE(0) <= sampleThreshold;

  const priorIndex = new Map<string, number>();
  for (let index = 0; index < beforeRowCount; index += 1) {
    const row = beforeRows[index]!;
    const key = rowKey(row, keyColumns);
    if (!includeKey(key)) continue;
    if (priorIndex.has(key)) throw new TableMappingError("A row key is not unique in the stored sheet.");
    priorIndex.set(key, index);
  }
  const comparedBeforeRowCount = priorIndex.size;

  const matchedBefore = new Uint8Array(beforeRowCount);
  const seenAfterKeys = new Set<string>();
  const added: { readonly key: string; readonly row: TabularRow }[] = [];
  const removed: { readonly key: string; readonly row: TabularRow }[] = [];
  const changed: {
    readonly key: string;
    readonly before: TabularRow;
    readonly after: TabularRow;
    readonly cells: readonly TableCellChange[];
  }[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  let totalChanged = 0;

  for (let index = 0; index < afterRowCount; index += 1) {
    const row = afterRows[index]!;
    const key = rowKey(row, keyColumns);
    if (!includeKey(key)) continue;
    if (seenAfterKeys.has(key)) throw new TableMappingError("A row key is not unique in the stored sheet.");
    seenAfterKeys.add(key);
    const priorIdx = priorIndex.get(key);
    if (priorIdx === undefined) {
      totalAdded += 1;
      if (added.length < options.limit) added.push({ key, row });
      continue;
    }
    matchedBefore[priorIdx] = 1;
    const previous = beforeRows[priorIdx]!;
    const cells = diffRowCells(after, previous, row);
    if (cells.length > 0) {
      totalChanged += 1;
      if (changed.length < options.limit) changed.push({ key, before: previous, after: row, cells });
    }
  }
  const comparedAfterRowCount = seenAfterKeys.size;

  if (!after.incompleteRows) {
    for (const [key, priorIdx] of priorIndex) {
      if (matchedBefore[priorIdx] === 1) continue;
      totalRemoved += 1;
      if (removed.length < options.limit) removed.push({ key, row: beforeRows[priorIdx]! });
    }
  }

  return {
    added,
    removed,
    changed,
    totalAdded,
    totalRemoved,
    totalChanged,
    beforeRowCount,
    afterRowCount,
    comparedBeforeRowCount,
    comparedAfterRowCount,
    sampled,
    truncated: sampled || totalAdded > options.limit || totalRemoved > options.limit || totalChanged > options.limit
  };
}

function rowKey(row: TabularRow, keyColumns: readonly number[]): string {
  const parts = keyColumns.map((column) => cellValue(row, column));
  if (parts.some((part) => !part.trim())) throw new TableMappingError(`Row ${row.row} has a blank key column.`);
  return parts.join("\u0000");
}

function diffRowCells(after: TabularSheet, previous: TabularRow, row: TabularRow): TableCellChange[] {
  const columns = new Set([...previous.cells.map((cell) => cell.column), ...row.cells.map((cell) => cell.column)]);
  return [...columns].sort((left, right) => left - right).flatMap((column) => {
    const beforeValue = cellValue(previous, column);
    const afterValue = cellValue(row, column);
    if (beforeValue === afterValue || cellWasOmitted(previous, column) || cellWasOmitted(row, column)) return [];
    const header = row.cells.find((cell) => cell.column === column)?.header
      ?? previous.cells.find((cell) => cell.column === column)?.header
      ?? headerAt(after, column);
    return [{ column, header, before: beforeValue, after: afterValue }];
  });
}

export function planTableMappingProposals(input: {
  readonly decisionId: string;
  readonly workspaceId: string;
  readonly schemaId: string;
  readonly mapping: TableMapping;
  readonly diff: TableDiff;
  readonly cite: (row: TabularRow, column?: number) => KnowledgeCitation | readonly KnowledgeCitation[];
  readonly usDateOrder?: boolean;
  readonly rowStart?: number;
  readonly rowEnd?: number;
}): { proposals: KnowledgeProposal[]; removed: TableDiff["removed"]; cleared: { before: TabularRow; after: TabularRow; column: number }[] } {
  const proposals: KnowledgeProposal[] = [];
  const cleared: { before: TabularRow; after: TabularRow; column: number }[] = [];
  const mapped = new Set(input.mapping.bindings.map((binding) => binding.column));
  const inRange = (row: number) => (input.rowStart === undefined || row >= input.rowStart) && (input.rowEnd === undefined || row <= input.rowEnd);
  const pushRow = (change: "added" | "changed", key: string, row: TabularRow, columns: readonly number[]) => {
    const mentionId = mentionFor(input.decisionId, input.mapping.sheet, key);
    const entity = input.mapping.bindings.find((binding) => binding.kind === "entity");
    if (entity === undefined) throw new TableMappingError("Table mapping requires one entity column.");
    const selected = new Set(columns.filter((column) => mapped.has(column)));
    if (selected.size === 0 || (change === "changed" && !cellValue(row, entity.column))) return;
    proposals.push(proposalFor(input, change, key, row, entity, mentionId));
    for (const binding of input.mapping.bindings) {
      if (binding.kind === "entity" || !selected.has(binding.column)) continue;
      if (!cellValue(row, binding.column)) continue;
      proposals.push(proposalFor(input, change, key, row, binding, mentionId));
    }
  };
  for (const item of input.diff.added) if (inRange(item.row.row)) pushRow("added", item.key, item.row, input.mapping.bindings.map((binding) => binding.column));
  for (const item of input.diff.changed) if (inRange(item.after.row)) {
    for (const cell of item.cells) if (mapped.has(cell.column) && cell.before.trim() && !cell.after.trim())
      cleared.push({ before: item.before, after: item.after, column: cell.column });
    pushRow("changed", item.key, item.after, item.cells.filter(cell => cell.after.trim()).map(cell => cell.column));
  }
  return { proposals, removed: input.diff.removed.filter((item) => inRange(item.row.row)), cleared };
}

function proposalFor(
  input: { decisionId: string; workspaceId: string; schemaId: string; usDateOrder?: boolean; cite: (row: TabularRow, column?: number) => KnowledgeCitation | readonly KnowledgeCitation[] },
  change: string,
  key: string,
  row: TabularRow,
  binding: TableBinding,
  mentionId: string
): KnowledgeProposal {
  const value = knowledgeValue(binding, cellValue(row, binding.column), input.usDateOrder === true);
  const cited = input.cite(row, binding.column);
  const evidence = Array.isArray(cited) ? [...cited] : [cited];
  const proposal: KnowledgeProposal = {
    assertionId: deterministicId("as_", [input.decisionId, change, key, String(binding.column), binding.predicate]),
    workspaceId: input.workspaceId,
    kind: binding.kind,
    predicate: binding.predicate,
    value,
    evidence,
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

function knowledgeValue(binding: TableBinding, raw: string, usDateOrder: boolean): KnowledgeValue {
  if (!raw) throw new TableMappingError(`Column ${binding.header} has no stored value.`);
  if (binding.valueType === "string") return { type: "string", value: raw };
  if (binding.valueType === "number") {
    const trimmed = raw.trim();
    const unit = /^\$/.test(trimmed) || /(?:^|\s)USD(?:\s|$)/i.test(trimmed) ? "USD" as const : undefined;
    const body = trimmed.replace(/^\$\s*/, "").replace(/^USD\s+/i, "").replace(/\s+USD$/i, "");
    const tokens = findQuotedExactNumbers(unit && body !== trimmed ? body : trimmed);
    const token = tokens.length === 1 ? tokens[0] : undefined;
    if (token === undefined || token.start !== 0 || token.end !== (unit && body !== trimmed ? body : trimmed).length) {
      throw new TableMappingError(`Column ${binding.header} is not one exact number.`);
    }
    return unit === undefined ? { type: "number", value: token.value } : { type: "number", value: token.value, unit };
  }
  if (/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(raw)) {
    if (!partialDateSchema.safeParse(raw).success) throw new TableMappingError(`Column ${binding.header} is not a grounded date.`);
    return { type: "date", value: raw };
  }
  const written = normalizeWrittenDate(raw);
  if (written !== undefined) return { type: "date", value: written, normalization: { method: "written-date.v1", sourceExpression: raw, citationIndex: 0 } };
  const numeric = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw.trim());
  if (numeric) {
    const month = numeric[1]!.padStart(2, "0");
    const day = numeric[2]!.padStart(2, "0");
    const year = numeric[3]!;
    const monthDay = `${year}-${month}-${day}`;
    const dayMonth = `${year}-${day}-${month}`;
    const readings = [...new Set([monthDay, dayMonth].filter((value) => partialDateSchema.safeParse(value).success))];
    const value = readings.length === 1 ? readings[0] : usDateOrder && readings.length === 2 ? monthDay : undefined;
    if (value !== undefined) return { type: "date", value, normalization: { method: "written-date.v1", sourceExpression: raw.trim(), citationIndex: 0 } };
  }
  throw new TableMappingError(`Column ${binding.header} is not a grounded date.`);
}

function indexRows(rows: readonly TabularRow[], keyColumns: readonly number[]): Map<string, TabularRow> {
  const indexed = new Map<string, TabularRow>();
  for (const row of rows) {
    const parts = keyColumns.map((column) => cellValue(row, column));
    if (parts.some(part => !part.trim())) throw new TableMappingError(`Row ${row.row} has a blank key column.`);
    const key = parts.join("\u0000");
    if (indexed.has(key)) throw new TableMappingError("A row key is not unique in the stored sheet.");
    indexed.set(key, row);
  }
  return indexed;
}

function cellValue(row: TabularRow, column: number): string {
  return row.cells.find((cell) => cell.column === column)?.value ?? "";
}

function cellWasOmitted(row: TabularRow, column: number): boolean {
  return "omittedColumns" in row.locator && row.locator.omittedColumns.includes(column);
}

function sameHeaders(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((header, index) => header === right[index]);
}

function sameTableHeaders(before: TabularSheet, after: TabularSheet): boolean {
  if (before.declaredHeaders && after.declaredHeaders) {
    return before.declaredHeaders.length === after.declaredHeaders.length &&
      before.declaredHeaders.every(({ column, name }, index) =>
        after.declaredHeaders?.[index]?.column === column && after.declaredHeaders[index]?.name === name);
  }
  return before.columnStart === after.columnStart && before.columnEnd === after.columnEnd && sameHeaders(before.headers, after.headers);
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
