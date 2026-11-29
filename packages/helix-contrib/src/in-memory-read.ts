import type { ReadBatch, WriteBatch } from "@helix-db/helix-db";
import {
  HelixTextIndexError,
  InMemoryTextIndexRegistry,
  helixTextQueryTokens,
  helixTextTokens,
  type InMemoryTextIndex
} from "./text-index.js";
import type { ScalarPropertyValue } from "./text-span.js";

const BM25_K1 = 1.2;
const BM25_B = 0.75;

export interface InMemoryReadableNode {
  readonly engineId?: string;
  readonly label: string;
  readonly databaseName: string;
  readonly stableKey: string;
  readonly properties: Readonly<Record<string, ScalarPropertyValue>>;
}

export function executeInMemoryRead(
  nodes: readonly InMemoryReadableNode[],
  indexes: InMemoryTextIndexRegistry,
  batch: ReadBatch
): Record<string, unknown> {
  const parsed = JSON.parse(batch.toQueryJson()) as unknown;
  const root = asRecord(parsed);
  if (root.request_type !== "read") {
    throw new HelixTextIndexError("text_index_error", "In-memory read executor received a non-read batch.");
  }
  const entries = asRecord(asRecord(root.query).read).entries;
  if (!Array.isArray(entries)) {
    throw new HelixTextIndexError("text_index_error", "In-memory read batch has no entries.");
  }
  const result: Record<string, unknown> = {};
  for (const entry of entries) {
    const query = asRecord(asRecord(entry).query);
    const name = query.name;
    if (typeof name !== "string" || name.length === 0) {
      throw new HelixTextIndexError("text_index_error", "In-memory read entry is missing a binding name.");
    }
    result[name] = rowsForRoot(query.root, nodes, indexes);
  }
  return result;
}

export function executeInMemoryTextIndexWrite(
  indexes: InMemoryTextIndexRegistry,
  batch: WriteBatch
): void {
  const parsed = JSON.parse(batch.toQueryJson()) as unknown;
  const root = asRecord(parsed);
  if (root.request_type !== "write") {
    throw new HelixTextIndexError("text_index_error", "In-memory index writer received a non-write batch.");
  }
  const entries = asRecord(asRecord(root.query).write).entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new HelixTextIndexError("text_index_error", "In-memory index write batch has no entries.");
  }
  let created = false;
  for (const entry of entries) {
    const create = asRecord(asRecord(asRecord(asRecord(entry).query).root).create_index);
    const spec = asRecord(asRecord(create.spec).node_text);
    if (typeof spec.label !== "string") {
      continue;
    }
    if (typeof spec.property !== "string" || typeof spec.tenant_property !== "string") {
      throw new HelixTextIndexError("invalid_search_input", "Text index create is missing property or tenant_property.");
    }
    indexes.ensure({
      label: spec.label,
      property: spec.property,
      tenantProperty: spec.tenant_property
    });
    created = true;
  }
  if (!created) {
    throw new HelixTextIndexError("text_index_error", "In-memory index writer only accepts node text index creates.");
  }
}

function rowsForRoot(
  root: unknown,
  nodes: readonly InMemoryReadableNode[],
  indexes: InMemoryTextIndexRegistry
): unknown[] {
  const valueMap = asRecord(asRecord(root).value_map);
  if (asRecord(root).value_map === undefined) {
    throw new HelixTextIndexError("text_index_error", "In-memory read root is not a value_map.");
  }
  const properties = Array.isArray(valueMap.properties)
    ? valueMap.properties.filter((property): property is string => typeof property === "string")
    : null;
  const search = asRecord(valueMap.input).text_search_nodes;
  if (search !== undefined) {
    return textSearchRows(asRecord(search), nodes, indexes, properties);
  }
  return filterNodes(valueMap.input, nodes).map((node) => projectNode(node, properties));
}

function textSearchRows(
  search: Record<string, unknown>,
  nodes: readonly InMemoryReadableNode[],
  indexes: InMemoryTextIndexRegistry,
  properties: readonly string[] | null
): unknown[] {
  const label = search.label;
  const property = search.property;
  const queryText = propertyInputString(search.query_text);
  const tenantValue = propertyInputString(search.tenant_value);
  const k = literalNumber(search.k);
  if (typeof label !== "string" || typeof property !== "string" || queryText === undefined || tenantValue === undefined || k === undefined) {
    throw new HelixTextIndexError("text_index_error", "In-memory text search batch is missing label, property, query, tenant, or k.");
  }
  const index = indexes.requireActive(label, property);
  if (!Number.isSafeInteger(k) || k < 1) {
    throw new HelixTextIndexError("invalid_search_input", "Text search k must be a positive integer.");
  }
  const queryTokens = helixTextQueryTokens(queryText);
  if (queryTokens.length === 0) {
    return [];
  }
  const corpus = nodes.filter((node) => searchable(node, index, tenantValue));
  if (corpus.length === 0) {
    return [];
  }
  const docs = corpus.map((node) => ({
    node,
    tokens: helixTextTokens(String(node.properties[property]))
  }));
  const averageLength = Math.max(docs.reduce((sum, doc) => sum + doc.tokens.length, 0) / docs.length, 1);
  const documentFrequency = new Map<string, number>();
  for (const token of queryTokens) {
    documentFrequency.set(token, docs.filter((doc) => doc.tokens.includes(token)).length);
  }
  const ranked: Array<{ node: InMemoryReadableNode; score: number }> = [];
  for (const doc of docs) {
    const termFrequency = new Map<string, number>();
    for (const token of doc.tokens) {
      termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1);
    }
    let score = 0;
    for (const token of queryTokens) {
      const frequency = termFrequency.get(token) ?? 0;
      if (frequency === 0) {
        continue;
      }
      const matchingDocs = documentFrequency.get(token) ?? 0;
      const idf = Math.log(1 + (docs.length - matchingDocs + 0.5) / (matchingDocs + 0.5));
      const denominator = frequency + BM25_K1 * (1 - BM25_B + BM25_B * (doc.tokens.length / averageLength));
      score += idf * ((frequency * (BM25_K1 + 1)) / denominator);
    }
    if (score > 0) {
      ranked.push({ node: doc.node, score });
    }
  }
  ranked.sort(
    (left, right) =>
      right.score - left.score ||
      left.node.stableKey.localeCompare(right.node.stableKey) ||
      (left.node.engineId ?? "").localeCompare(right.node.engineId ?? "")
  );
  return ranked.slice(0, k).map((hit) => projectNode(hit.node, properties, hit.score));
}

function searchable(node: InMemoryReadableNode, index: InMemoryTextIndex, tenantValue: string): boolean {
  if (node.label !== index.label) {
    return false;
  }
  const tenant = node.properties[index.tenantProperty];
  if (tenant !== tenantValue) {
    return false;
  }
  const text = node.properties[index.property];
  return typeof text === "string";
}

function filterNodes(step: unknown, nodes: readonly InMemoryReadableNode[]): InMemoryReadableNode[] {
  const record = asRecord(step);
  if (record.where !== undefined) {
    const where = asRecord(record.where);
    return filterNodes(where.input, nodes).filter((node) => matchPredicate(where.predicate, node));
  }
  if (record.has !== undefined) {
    const has = asRecord(record.has);
    const property = has.property;
    const expected = literalString(has.value);
    if (typeof property !== "string" || expected === undefined) {
      throw new HelixTextIndexError("text_index_error", "In-memory has step is missing a property or value.");
    }
    return filterNodes(has.input, nodes).filter((node) => node.properties[property] === expected);
  }
  if (record.nodes_where !== undefined) {
    const predicate = asRecord(record.nodes_where).predicate;
    return nodes.filter((node) => matchPredicate(predicate, node));
  }
  throw new HelixTextIndexError("text_index_error", "Unsupported in-memory read step.");
}

function matchPredicate(predicate: unknown, node: InMemoryReadableNode): boolean {
  const record = asRecord(predicate);
  if (record.contains !== undefined) {
    const contains = asRecord(record.contains);
    const property = asRecord(contains.value).property;
    const substring = constantString(contains.substring);
    if (typeof property !== "string" || substring === undefined) {
      throw new HelixTextIndexError("text_index_error", "In-memory contains predicate is incomplete.");
    }
    const value = node.properties[property];
    return typeof value === "string" && value.includes(substring);
  }
  if (record.or !== undefined) {
    const predicates = asRecord(record.or).predicates;
    if (!Array.isArray(predicates)) {
      throw new HelixTextIndexError("text_index_error", "In-memory or predicate is incomplete.");
    }
    return predicates.some((child) => matchPredicate(child, node));
  }
  if (record.and !== undefined) {
    const predicates = asRecord(record.and).predicates;
    if (!Array.isArray(predicates)) {
      throw new HelixTextIndexError("text_index_error", "In-memory and predicate is incomplete.");
    }
    return predicates.every((child) => matchPredicate(child, node));
  }
  if (record.eq !== undefined) {
    const eq = asRecord(record.eq);
    const left = asRecord(eq.left).property;
    const right = constantString(eq.right);
    if (typeof left !== "string" || right === undefined) {
      throw new HelixTextIndexError("text_index_error", "In-memory eq predicate is incomplete.");
    }
    if (left === "$label") {
      return node.label === right;
    }
    return node.properties[left] === right;
  }
  throw new HelixTextIndexError("text_index_error", "Unsupported in-memory predicate.");
}

function projectNode(
  node: InMemoryReadableNode,
  properties: readonly string[] | null,
  score?: number
): Record<string, unknown> {
  const full: Record<string, unknown> = {
    $id: node.engineId ?? node.stableKey,
    $label: node.label,
    ...node.properties
  };
  if (score !== undefined) {
    full.$score = score;
  }
  if (properties === null) {
    const projected = { ...full };
    delete projected.$score;
    return projected;
  }
  const projected: Record<string, unknown> = {};
  for (const property of properties) {
    if (Object.hasOwn(full, property)) {
      projected[property] = full[property];
    }
  }
  return projected;
}

function propertyInputString(value: unknown): string | undefined {
  const record = asRecord(value);
  if (typeof record.string === "string") {
    return record.string;
  }
  const inner = asRecord(record.value);
  if (typeof inner.string === "string") {
    return inner.string;
  }
  return undefined;
}

function literalString(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  return propertyInputString(value);
}

function constantString(value: unknown): string | undefined {
  const record = asRecord(value);
  const constant = asRecord(record.constant);
  if (typeof constant.string === "string") {
    return constant.string;
  }
  return literalString(value);
}

function literalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  const literal = asRecord(value).literal;
  if (typeof literal === "number" && Number.isFinite(literal)) {
    return literal;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}
