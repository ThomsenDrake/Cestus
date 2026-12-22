import type { ReadBatch } from "@helix-db/helix-db";
import { helixTextTokens, type HelixReadClient } from "../../helix-contrib/src/index.js";

export interface FixtureHelixRow {
  readonly label: string;
  readonly row: Readonly<Record<string, string | number | boolean>>;
}

export interface FixtureHelixReadClient extends HelixReadClient {
  readonly reads: readonly ReadBatch[];
}

export function createFixtureHelixReadClient(nodes: readonly FixtureHelixRow[]): FixtureHelixReadClient {
  const reads: ReadBatch[] = [];
  return {
    reads,
    async executeRead<R>(batch: ReadBatch): Promise<R> {
      reads.push(batch);
      const searches = parseTextSearches(batch.toQueryJson());
      if (searches.length > 0) {
        const result: Record<string, unknown> = {};
        for (const search of searches) {
          result[search.binding] = rankFixtureNodes(nodes, search);
        }
        return result as R;
      }
      const parsed = parseReadBatch(batch.toQueryJson());
      let matched = nodes.filter((node) => node.label === parsed.label);
      if (parsed.databaseName !== null) {
        matched = matched.filter((node) => node.row._db === parsed.databaseName);
      }
      if (parsed.terms.length > 0) {
        matched = matched.filter((node) => {
          const text = node.row.text;
          return typeof text === "string" && parsed.terms.some((term) => text.includes(term));
        });
      }
      return { [parsed.binding]: matched.map((node) => node.row) } as R;
    }
  };
}

interface ParsedTextSearch {
  readonly binding: string;
  readonly label: string;
  readonly property: string;
  readonly databaseName: string;
  readonly queryText: string;
  readonly k: number;
  readonly candidates?: { readonly property: string; readonly values: readonly string[] };
}

function parseTextSearches(json: string): readonly ParsedTextSearch[] {
  const parsed: unknown = JSON.parse(json);
  const entries = (parsed as { query?: { read?: { entries?: unknown } } }).query?.read?.entries;
  if (!Array.isArray(entries)) return [];
  const results: ParsedTextSearch[] = [];
  for (const entry of entries) {
    const query = (entry as { query?: { name?: unknown; root?: unknown } }).query;
    const binding = typeof query?.name === "string" && query.name.length > 0 ? query.name : returnBinding(parsed);
    const search = findKey(query?.root, "text_search_nodes") ?? findKey(query?.root, "text_search_nodes_within");
    if (search === undefined) continue;
    const inIs = findKey(search, "is_in");
    const candidateProperty = (inIs?.value as { property?: unknown } | undefined)?.property;
    const candidateValues = ((inIs?.values as { constant?: { string_array?: unknown } } | undefined)?.constant)?.string_array;
    results.push({
      binding,
      label: String(search.label),
      property: String(search.property),
      databaseName: String((search.tenant_value as { value: { string: unknown } }).value.string),
      queryText: String((search.query_text as { value: { string: unknown } }).value.string),
      k: Number((search.k as { literal: unknown }).literal),
      ...(typeof candidateProperty === "string" && Array.isArray(candidateValues)
        ? { candidates: { property: candidateProperty, values: candidateValues.map(String) } }
        : {})
    });
  }
  return results;
}

function findKey(value: unknown, key: string): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findKey(item, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const direct = record[key];
  if (direct !== null && typeof direct === "object" && !Array.isArray(direct)) {
    return direct as Record<string, unknown>;
  }
  for (const child of Object.values(record)) {
    const found = findKey(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function rankFixtureNodes(nodes: readonly FixtureHelixRow[], search: ParsedTextSearch): Record<string, unknown>[] {
  const corpus = nodes.filter((node) =>
    node.label === search.label &&
    node.row._db === search.databaseName &&
    typeof node.row[search.property] === "string" &&
    (search.candidates === undefined || search.candidates.values.includes(String(node.row[search.candidates.property])))
  );
  const documents = corpus.map((node) => helixTextTokens(String(node.row[search.property])));
  const averageLength = documents.reduce((sum, tokens) => sum + tokens.length, 0) / Math.max(1, documents.length);
  const queryTokens = [...new Set(helixTextTokens(search.queryText))];
  const scored = corpus.map((node, index) => {
    const tokens = documents[index]!;
    let score = 0;
    for (const token of queryTokens) {
      const frequency = tokens.filter((candidate) => candidate === token).length;
      if (frequency === 0) continue;
      const containing = documents.filter((document) => document.includes(token)).length;
      const idf = Math.log(1 + (documents.length - containing + 0.5) / (containing + 0.5));
      score += idf * (frequency * 2.2) / (frequency + 1.2 * (0.25 + 0.75 * tokens.length / Math.max(1, averageLength)));
    }
    return { node, score };
  }).filter((entry) => entry.score > 0);
  scored.sort((left, right) => right.score - left.score || String(left.node.row.stableKey).localeCompare(String(right.node.row.stableKey)));
  return scored.slice(0, search.k).map(({ node, score }) => ({ $id: node.row.stableKey, $label: node.label, $score: score, ...node.row }));
}

interface ParsedReadBatch {
  readonly binding: string;
  readonly label: string | null;
  readonly databaseName: string | null;
  readonly terms: readonly string[];
}

function parseReadBatch(json: string): ParsedReadBatch {
  const parsed: unknown = JSON.parse(json);
  const found = {
    terms: [] as string[],
    label: null as string | null,
    databaseName: null as string | null
  };
  walk(parsed, found);
  return {
    binding: returnBinding(parsed),
    label: found.label,
    databaseName: found.databaseName,
    terms: found.terms
  };
}

function returnBinding(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return "nodes";
  }
  const query = (value as { query?: { read?: { returns?: unknown } } }).query?.read?.returns;
  const binding = Array.isArray(query) ? query[0] : undefined;
  return typeof binding === "string" && binding.length > 0 ? binding : "nodes";
}

function walk(
  value: unknown,
  found: { terms: string[]; label: string | null; databaseName: string | null }
): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      walk(item, found);
    }
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  const record = value as Record<string, unknown>;
  const contains = record.contains;
  if (contains !== null && typeof contains === "object") {
    const substring = (contains as { substring?: { constant?: { string?: unknown } } }).substring?.constant?.string;
    if (typeof substring === "string") {
      found.terms.push(substring);
    }
  }
  const eq = record.eq;
  if (eq !== null && typeof eq === "object") {
    const left = (eq as { left?: { property?: unknown } }).left?.property;
    const right = (eq as { right?: { constant?: { string?: unknown } } }).right?.constant?.string;
    if (left === "$label" && typeof right === "string") {
      found.label = right;
    }
  }
  if (record.property === "_db") {
    const databaseName = (record.value as { string?: unknown } | undefined)?.string;
    if (typeof databaseName === "string") {
      found.databaseName = databaseName;
    }
  }
  for (const child of Object.values(record)) {
    walk(child, found);
  }
}
