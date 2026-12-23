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
  if (record.limit !== undefined) {
    const limit = asRecord(record.limit);
    const count = asRecord(limit.count).literal;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw new HelixTextIndexError("text_index_error", "In-memory limit step is missing a literal count.");
    }
    return filterNodes(limit.input, nodes).slice(0, count);
  }
  if (record.order_by_multiple !== undefined) {
    const orderStep = asRecord(record.order_by_multiple);
    const orderings = orderStep.orderings;
    if (!Array.isArray(orderings)) {
      throw new HelixTextIndexError("text_index_error", "In-memory order_by_multiple step is missing orderings.");
    }
    const items = [...filterNodes(orderStep.input, nodes)];
    items.sort((left, right) => compareByOrderings(left, right, orderings));
    return items;
  }
  if (record.order_by !== undefined) {
    const orderStep = asRecord(record.order_by);
    const property = orderStep.property;
    const direction = orderStep.order ?? orderStep.direction ?? "asc";
    if (typeof property !== "string") {
      throw new HelixTextIndexError("text_index_error", "In-memory order_by step is missing a property.");
    }
    const items = [...filterNodes(orderStep.input, nodes)];
    items.sort((left, right) => compareByOrderings(left, right, [[property, direction]]));
    return items;
  }
  if (record.dedup !== undefined) {
    const dedup = asRecord(record.dedup);
    const seen = new Set<string>();
    const unique: InMemoryReadableNode[] = [];
    for (const node of filterNodes(dedup.input, nodes)) {
      const key = `${node.databaseName}\0${node.label}\0${node.engineId ?? node.stableKey}`;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(node);
      }
    }
    return unique;
  }
  if (record.where !== undefined) {
    const where = asRecord(record.where);
    return filterNodes(where.input, nodes).filter((node) => matchPredicate(where.predicate, node));
  }
  if (record.has !== undefined) {
    const has = asRecord(record.has);
    const property = has.property;
    const expected = literalScalar(has.value);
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
  if (record.not !== undefined) {
    const child = asRecord(record.not).predicate;
    if (child === undefined) {
      throw new HelixTextIndexError("text_index_error", "In-memory not predicate is incomplete.");
    }
    return !matchPredicate(child, node);
  }
  if (record.is_in !== undefined) {
    const isIn = asRecord(record.is_in);
    const property = asRecord(isIn.value).property;
    const values = constantScalarArray(isIn.values);
    if (typeof property !== "string" || values === undefined) {
      throw new HelixTextIndexError("text_index_error", "In-memory is_in predicate is incomplete.");
    }
    const actual = readNodeField(node, property);
    if (actual === undefined) {
      return false;
    }
    return values.some((candidate) => candidate === actual);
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
    const right = constantScalar(eq.right);
    if (typeof left !== "string" || right === undefined) {
      throw new HelixTextIndexError("text_index_error", "In-memory eq predicate is incomplete.");
    }
    if (left === "$label") {
      return node.label === right;
    }
    return readNodeField(node, left) === right;
  }
  if (record.gte !== undefined) {
    return matchComparison(record.gte, node, (cmp) => cmp >= 0);
  }
  if (record.gt !== undefined) {
    return matchComparison(record.gt, node, (cmp) => cmp > 0);
  }
  if (record.lte !== undefined) {
    return matchComparison(record.lte, node, (cmp) => cmp <= 0);
  }
  if (record.lt !== undefined) {
    return matchComparison(record.lt, node, (cmp) => cmp < 0);
  }
  if (record.is_not_null !== undefined) {
    const property = asRecord(record.is_not_null).property;
    if (typeof property !== "string") {
      throw new HelixTextIndexError("text_index_error", "In-memory is_not_null predicate is incomplete.");
    }
    return readNodeField(node, property) !== undefined;
  }
  throw new HelixTextIndexError("text_index_error", "Unsupported in-memory predicate.");
}

function matchComparison(
  raw: unknown,
  node: InMemoryReadableNode,
  accept: (comparison: number) => boolean
): boolean {
  const comparison = asRecord(raw);
  const left = asRecord(comparison.left).property;
  const right = constantScalar(comparison.right);
  if (typeof left !== "string" || right === undefined) {
    throw new HelixTextIndexError("text_index_error", "In-memory comparison predicate is incomplete.");
  }
  const actual = readNodeField(node, left);
  if (actual === undefined) {
    return false;
  }
  const compared = compareScalars(actual, right);
  return compared !== undefined && accept(compared);
}

function compareByOrderings(
  left: InMemoryReadableNode,
  right: InMemoryReadableNode,
  orderings: readonly unknown[]
): number {
  for (const entry of orderings) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") {
      continue;
    }
    const property = entry[0];
    const desc = entry[1] === "desc";
    const lv = readNodeField(left, property);
    const rv = readNodeField(right, property);
    if (lv === undefined && rv === undefined) {
      continue;
    }
    if (lv === undefined) {
      return 1;
    }
    if (rv === undefined) {
      return -1;
    }
    const cmp = compareScalars(lv, rv);
    if (cmp !== undefined && cmp !== 0) {
      return desc ? -cmp : cmp;
    }
  }
  return 0;
}

function readNodeField(node: InMemoryReadableNode, property: string): ScalarPropertyValue | bigint | undefined {
  if (property === "$id") {
    const raw = node.engineId ?? node.stableKey;
    return /^\d+$/.test(raw) ? BigInt(raw) : raw;
  }
  if (property === "$label") {
    return node.label;
  }
  return node.properties[property];
}

function compareScalars(
  left: ScalarPropertyValue | bigint,
  right: ScalarPropertyValue | bigint
): number | undefined {
  if (typeof left === "bigint" || typeof right === "bigint") {
    const lb = toComparableBigInt(left);
    const rb = toComparableBigInt(right);
    if (lb === undefined || rb === undefined) {
      return undefined;
    }
    return lb < rb ? -1 : lb > rb ? 1 : 0;
  }
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (typeof left === "string" && typeof right === "string") {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (typeof left === "boolean" && typeof right === "boolean") {
    return left === right ? 0 : left ? 1 : -1;
  }
  return undefined;
}

function toComparableBigInt(value: ScalarPropertyValue | bigint): bigint | undefined {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  return undefined;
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

function extractTaggedScalar(record: Record<string, unknown>): ScalarPropertyValue | bigint | undefined {
  if (typeof record.string === "string") return record.string;
  if (typeof record.i64 === "number") return record.i64;
  if (typeof record.i64 === "string" && /^-?\d+$/.test(record.i64)) return BigInt(record.i64);
  if (typeof record.u64 === "number") return record.u64;
  if (typeof record.u64 === "string" && /^\d+$/.test(record.u64)) return BigInt(record.u64);
  if (typeof record.u128 === "number") return record.u128;
  if (typeof record.u128 === "string" && /^\d+$/.test(record.u128)) return BigInt(record.u128);
  if (typeof record.f64 === "number") return record.f64;
  if (typeof record.bool === "boolean") return record.bool;
  if (typeof record.boolean === "boolean") return record.boolean;
  if (typeof record.integer === "number") return record.integer;
  if (typeof record.float === "number") return record.float;
  if (typeof record.id === "number") return record.id;
  if (typeof record.id === "string" && /^\d+$/.test(record.id)) return BigInt(record.id);
  return undefined;
}

function literalScalar(value: unknown): ScalarPropertyValue | bigint | undefined {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return value;
  }
  const record = asRecord(value);
  const direct = extractTaggedScalar(record);
  if (direct !== undefined) {
    return direct;
  }
  const inner = asRecord(record.value);
  return extractTaggedScalar(inner);
}

function constantScalar(value: unknown): ScalarPropertyValue | bigint | undefined {
  const record = asRecord(value);
  if (record.constant !== undefined) {
    const fromConstant = literalScalar(record.constant);
    if (fromConstant !== undefined) {
      return fromConstant;
    }
  }
  return literalScalar(value);
}

function constantString(value: unknown): string | undefined {
  const scalar = constantScalar(value);
  return typeof scalar === "string" ? scalar : undefined;
}

function constantScalarArray(value: unknown): readonly (ScalarPropertyValue | bigint)[] | undefined {
  const record = asRecord(value);
  const constant = record.constant !== undefined ? asRecord(record.constant) : record;
  if (Array.isArray(constant.string_array)) {
    return constant.string_array.filter((item): item is string => typeof item === "string");
  }
  if (Array.isArray(constant.i64_array)) {
    return constant.i64_array.filter((item): item is number => typeof item === "number");
  }
  if (Array.isArray(constant.f64_array)) {
    return constant.f64_array.filter((item): item is number => typeof item === "number");
  }
  if (Array.isArray(constant.bool_array)) {
    return constant.bool_array.filter((item): item is boolean => typeof item === "boolean");
  }
  if (Array.isArray(constant.array)) {
    const out: (ScalarPropertyValue | bigint)[] = [];
    for (const item of constant.array) {
      const scalar = literalScalar(item);
      if (scalar !== undefined) out.push(scalar);
    }
    return out;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}
