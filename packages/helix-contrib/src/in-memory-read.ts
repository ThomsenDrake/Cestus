import type { ReadBatch, WriteBatch } from "@helix-db/helix-db";
import { HelixTextIndexError, type InMemoryTextIndexRegistry } from "./text-index.js";
import type { ScalarPropertyValue } from "./text-span.js";

export interface InMemoryReadableNode {
  readonly engineId?: string;
  readonly label: string;
  readonly databaseName: string;
  readonly stableKey: string;
  readonly properties: Readonly<Record<string, ScalarPropertyValue>>;
}

export function executeInMemoryRead(
  nodes: readonly InMemoryReadableNode[],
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
    result[name] = rowsForRoot(query.root, nodes);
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

function rowsForRoot(root: unknown, nodes: readonly InMemoryReadableNode[]): unknown[] {
  const valueMap = asRecord(asRecord(root).value_map);
  if (asRecord(root).value_map === undefined) {
    throw new HelixTextIndexError("text_index_error", "In-memory read root is not a value_map.");
  }
  const properties = Array.isArray(valueMap.properties)
    ? valueMap.properties.filter((property): property is string => typeof property === "string")
    : null;
  if (asRecord(valueMap.input).text_search_nodes !== undefined) {
    throw new HelixTextIndexError(
      "text_index_error",
      "The in-memory transport does not rank text. Stub Helix text-search rows in the test."
    );
  }
  return filterNodes(valueMap.input, nodes).map((node) => projectNode(node, properties));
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

function projectNode(node: InMemoryReadableNode, properties: readonly string[] | null): Record<string, unknown> {
  const full: Record<string, unknown> = {
    $id: node.engineId ?? node.stableKey,
    $label: node.label,
    ...node.properties
  };
  if (properties === null) {
    return full;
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

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}
