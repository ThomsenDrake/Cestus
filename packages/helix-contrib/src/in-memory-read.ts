import type { ReadBatch, WriteBatch } from "@helix-db/helix-db";
import { HelixHybridSearchError } from "./hybrid-search.js";
import {
  HelixTextIndexError,
  helixTextQueryTokens,
  helixTextTokens,
  type InMemoryTextIndexRegistry
} from "./text-index.js";
import type { ScalarPropertyValue, VectorPropertyValue } from "./text-span.js";
import {
  HelixVectorIndexError,
  isFiniteF32Array,
  type InMemoryVectorIndexRegistry,
  type VectorDistanceMetricName
} from "./vector-index.js";

export interface InMemoryReadableNode {
  readonly engineId?: string;
  readonly label: string;
  readonly databaseName: string;
  readonly stableKey: string;
  readonly properties: Readonly<Record<string, ScalarPropertyValue>>;
  readonly vectors?: Readonly<Record<string, VectorPropertyValue>>;
}

export interface InMemoryReadableEdge {
  readonly engineId?: string;
  readonly label: string;
  readonly databaseName: string;
  readonly stableKey: string;
  readonly fromEngineId?: string;
  readonly toEngineId?: string;
  readonly fromStableKey?: string;
  readonly toStableKey?: string;
  readonly properties: Readonly<Record<string, ScalarPropertyValue>>;
}

export interface InMemoryReadContext {
  readonly textIndexes?: InMemoryTextIndexRegistry;
  readonly vectorIndexes?: InMemoryVectorIndexRegistry;
}

export function executeInMemoryRead(
  nodes: readonly InMemoryReadableNode[],
  batch: ReadBatch,
  edges: readonly InMemoryReadableEdge[] = [],
  context?: InMemoryReadContext
): Record<string, unknown> {
  return executeInMemoryRawRead(nodes, batch.toQueryJson(), edges, context);
}

export function executeInMemoryRawRead(
  nodes: readonly InMemoryReadableNode[],
  payload: string | Readonly<Record<string, unknown>>,
  edges: readonly InMemoryReadableEdge[] = [],
  context?: InMemoryReadContext
): Record<string, unknown> {
  const parsed = typeof payload === "string" ? (JSON.parse(payload) as unknown) : payload;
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
    result[name] = rowsForRoot(query.root, nodes, edges, context);
  }
  return result;
}

export function executeInMemoryTextIndexWrite(
  indexes: InMemoryTextIndexRegistry,
  batch: WriteBatch,
  vectorIndexes?: InMemoryVectorIndexRegistry
): Record<string, unknown> {
  const parsed = JSON.parse(batch.toQueryJson()) as unknown;
  const root = asRecord(parsed);
  if (root.request_type !== "write") {
    throw new HelixTextIndexError("text_index_error", "In-memory index writer received a non-write batch.");
  }
  const entries = asRecord(asRecord(root.query).write).entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new HelixTextIndexError("text_index_error", "In-memory index write batch has no entries.");
  }
  const result: Record<string, unknown> = {};
  let handled = false;
  for (const entry of entries) {
    const query = asRecord(asRecord(entry).query);
    const name = typeof query.name === "string" ? query.name : "index";
    const rootStep = asRecord(query.root);
    const create = asRecord(rootStep.create_index);
    const drop = asRecord(rootStep.drop_index);
    if (rootStep.create_index !== undefined) {
      const spec = asRecord(create.spec);
      if (spec.node_text !== undefined) {
        const textSpec = asRecord(spec.node_text);
        if (typeof textSpec.label !== "string" || typeof textSpec.property !== "string" || typeof textSpec.tenant_property !== "string") {
          throw new HelixTextIndexError("invalid_search_input", "Text index create is missing label, property, or tenant_property.");
        }
        indexes.ensure({
          label: textSpec.label,
          property: textSpec.property,
          tenantProperty: textSpec.tenant_property
        });
        result[name] = [{ kind: "already_active", index_id: "1", generation: "1" }];
        handled = true;
        continue;
      }
      if (spec.node_vector !== undefined && vectorIndexes !== undefined) {
        const vecSpec = asRecord(spec.node_vector);
        if (
          typeof vecSpec.label !== "string" ||
          typeof vecSpec.property !== "string" ||
          typeof vecSpec.dimension !== "number" ||
          typeof vecSpec.metric !== "string" ||
          typeof vecSpec.tenant_property !== "string"
        ) {
          throw new HelixVectorIndexError(
            "invalid_vector_index_input",
            "Vector index create is missing label, property, dimension, metric, or tenant_property."
          );
        }
        vectorIndexes.ensure({
          label: vecSpec.label,
          property: vecSpec.property,
          dimension: vecSpec.dimension,
          metric: vecSpec.metric as VectorDistanceMetricName,
          tenantProperty: vecSpec.tenant_property
        });
        result[name] = [{ kind: "already_active", index_id: "1", generation: "1" }];
        handled = true;
        continue;
      }
    }
    if (rootStep.drop_index !== undefined) {
      const spec = asRecord(drop.spec);
      if (spec.node_text !== undefined) {
        const textSpec = asRecord(spec.node_text);
        if (typeof textSpec.label === "string" && typeof textSpec.property === "string" && typeof textSpec.tenant_property === "string") {
          indexes.drop({
            label: textSpec.label,
            property: textSpec.property,
            tenantProperty: textSpec.tenant_property
          });
          result[name] = [{ kind: "accepted", operation_id: "11111111-1111-4111-8111-111111111111", index_id: "1", generation: "1" }];
          handled = true;
          continue;
        }
      }
      if (spec.node_vector !== undefined && vectorIndexes !== undefined) {
        const vecSpec = asRecord(spec.node_vector);
        if (
          typeof vecSpec.label === "string" &&
          typeof vecSpec.property === "string" &&
          typeof vecSpec.dimension === "number" &&
          typeof vecSpec.metric === "string" &&
          typeof vecSpec.tenant_property === "string"
        ) {
          vectorIndexes.drop({
            label: vecSpec.label,
            property: vecSpec.property,
            dimension: vecSpec.dimension,
            metric: vecSpec.metric as VectorDistanceMetricName,
            tenantProperty: vecSpec.tenant_property
          });
          result[name] = [{ kind: "accepted", operation_id: "11111111-1111-4111-8111-111111111111", index_id: "1", generation: "1" }];
          handled = true;
          continue;
        }
      }
    }
  }
  if (!handled) {
    throw new HelixTextIndexError("text_index_error", "In-memory index writer only accepts node text or node vector index operations.");
  }
  return result;
}

function rowsForRoot(
  root: unknown,
  nodes: readonly InMemoryReadableNode[],
  edges: readonly InMemoryReadableEdge[],
  context?: InMemoryReadContext
): unknown[] {
  const rootRecord = asRecord(root);
  if (rootRecord.shortest_path !== undefined) {
    return executeShortestPath(rootRecord.shortest_path, nodes, edges);
  }
  if (rootRecord.edge_properties !== undefined) {
    const edgeProps = asRecord(rootRecord.edge_properties);
    return filterEdges(edgeProps.input, nodes, edges).map((edge) => projectEdge(edge));
  }
  const valueMap = asRecord(rootRecord.value_map);
  if (rootRecord.value_map === undefined) {
    throw new HelixTextIndexError("text_index_error", "In-memory read root is not a value_map.");
  }
  const properties = Array.isArray(valueMap.properties)
    ? valueMap.properties.filter((property): property is string => typeof property === "string")
    : null;
  const inputRecord = asRecord(valueMap.input);
  if (inputRecord.hybrid_search_nodes !== undefined) {
    return executeHybridSearchNodes(inputRecord.hybrid_search_nodes, nodes, properties, context);
  }
  if (inputRecord.text_search_nodes !== undefined) {
    throw new HelixTextIndexError(
      "text_index_error",
      "The in-memory transport does not rank text. Stub Helix text-search rows in the test."
    );
  }
  return filterNodes(valueMap.input, nodes, edges).map((node) => projectNode(node, properties));
}

function executeHybridSearchNodes(
  rawStep: unknown,
  nodes: readonly InMemoryReadableNode[],
  properties: readonly string[] | null,
  context?: InMemoryReadContext
): unknown[] {
  const step = asRecord(rawStep);
  const label = typeof step.label === "string" ? step.label : "";
  const tenantValue = constantString(step.tenant_value);
  const vectorArm = asRecord(step.vector);
  const textArm = asRecord(step.text);
  const vectorProperty = typeof vectorArm.property === "string" ? vectorArm.property : "";
  const queryVectorRaw = asRecord(asRecord(vectorArm.query_vector).value).f32_array;
  const vectorK = asRecord(vectorArm.k).literal;
  const textProperty = typeof textArm.property === "string" ? textArm.property : "";
  const queryText = constantString(textArm.query_text);
  const textK = asRecord(textArm.k).literal;
  const rrfK = step.rrf_k;
  const limit = asRecord(step.limit).literal;

  if (
    label.length === 0 ||
    vectorProperty.length === 0 ||
    !isFiniteF32Array(queryVectorRaw) ||
    typeof vectorK !== "number" ||
    !Number.isSafeInteger(vectorK) ||
    vectorK < 1 ||
    textProperty.length === 0 ||
    queryText === undefined ||
    queryText.trim().length === 0 ||
    typeof textK !== "number" ||
    !Number.isSafeInteger(textK) ||
    textK < 1 ||
    typeof rrfK !== "number" ||
    !Number.isSafeInteger(rrfK) ||
    rrfK < 1 ||
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  ) {
    throw new HelixHybridSearchError(
      "invalid_hybrid_search_input",
      "In-memory hybrid_search_nodes step is incomplete or invalid."
    );
  }

  let metric: VectorDistanceMetricName = "cosine";
  if (context?.vectorIndexes !== undefined) {
    const activeVec = context.vectorIndexes.getActive(label, vectorProperty);
    if (activeVec === undefined) {
      throw new HelixHybridSearchError(
        "index_not_found",
        `Helix vector index ${label}.${vectorProperty} is not active (index_not_found).`
      );
    }
    if (activeVec.dimension !== queryVectorRaw.length) {
      throw new HelixHybridSearchError(
        "invalid_hybrid_search_input",
        `Hybrid search queryVector dimension (${queryVectorRaw.length}) does not match active index dimension (${activeVec.dimension}).`
      );
    }
    metric = activeVec.metric;
  }
  if (context?.textIndexes !== undefined && !context.textIndexes.isActive(label, textProperty)) {
    throw new HelixHybridSearchError(
      "index_not_found",
      `Helix text index ${label}.${textProperty} is not active (index_not_found).`
    );
  }

  const candidates = nodes.filter(
    (node) => node.label === label && (tenantValue === undefined || node.databaseName === tenantValue)
  );

  const vectorRanked: Array<{ readonly node: InMemoryReadableNode; readonly distance: number }> = [];
  for (const node of candidates) {
    const candidateVec = node.vectors?.[vectorProperty];
    if (!isFiniteF32Array(candidateVec) || candidateVec.length !== queryVectorRaw.length) {
      continue;
    }
    const distance = computeVectorDistance(queryVectorRaw, candidateVec, metric);
    if (distance === undefined) {
      continue;
    }
    vectorRanked.push({ node, distance });
  }
  vectorRanked.sort(
    (left, right) => left.distance - right.distance || left.node.stableKey.localeCompare(right.node.stableKey)
  );
  const topVector = vectorRanked.slice(0, vectorK);

  const queryTokens = helixTextQueryTokens(queryText);
  const textRanked: Array<{ readonly node: InMemoryReadableNode; readonly score: number }> = [];
  if (queryTokens.length > 0) {
    const docs: Array<{ readonly node: InMemoryReadableNode; readonly tokens: readonly string[]; readonly freq: Map<string, number> }> = [];
    const docFreq = new Map<string, number>();
    let totalLength = 0;
    for (const node of candidates) {
      const value = node.properties[textProperty];
      if (typeof value !== "string") continue;
      const tokens = helixTextTokens(value);
      totalLength += tokens.length;
      const freq = new Map<string, number>();
      for (const token of tokens) {
        freq.set(token, (freq.get(token) ?? 0) + 1);
      }
      for (const uniqueToken of freq.keys()) {
        docFreq.set(uniqueToken, (docFreq.get(uniqueToken) ?? 0) + 1);
      }
      docs.push({ node, tokens, freq });
    }
    const docCount = docs.length;
    const avgDocLength = docCount > 0 ? totalLength / docCount : 1;
    const k1 = 1.2;
    const b = 0.75;
    for (const doc of docs) {
      let score = 0;
      for (const token of queryTokens) {
        const tf = doc.freq.get(token) ?? 0;
        if (tf === 0) continue;
        const df = docFreq.get(token) ?? 0;
        const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
        const denom = tf + k1 * (1 - b + b * (doc.tokens.length / Math.max(avgDocLength, 1)));
        score += idf * ((tf * (k1 + 1)) / denom);
      }
      if (score > 0) {
        textRanked.push({ node: doc.node, score });
      }
    }
  }
  textRanked.sort(
    (left, right) => right.score - left.score || left.node.stableKey.localeCompare(right.node.stableKey)
  );
  const topText = textRanked.slice(0, textK);

  const fused = new Map<
    string,
    {
      readonly node: InMemoryReadableNode;
      rrfScore: number;
      distance?: number;
      score?: number;
    }
  >();
  const keyFor = (node: InMemoryReadableNode) => `${node.databaseName}\u0000${node.label}\u0000${node.engineId ?? node.stableKey}`;

  for (let index = 0; index < topVector.length; index += 1) {
    const entry = topVector[index]!;
    const key = keyFor(entry.node);
    const contribution = 1 / (rrfK + index + 1);
    fused.set(key, { node: entry.node, rrfScore: contribution, distance: entry.distance });
  }
  for (let index = 0; index < topText.length; index += 1) {
    const entry = topText[index]!;
    const key = keyFor(entry.node);
    const contribution = 1 / (rrfK + index + 1);
    const existing = fused.get(key);
    if (existing !== undefined) {
      existing.rrfScore += contribution;
      existing.score = entry.score;
    } else {
      fused.set(key, { node: entry.node, rrfScore: contribution, score: entry.score });
    }
  }

  const ordered = [...fused.values()]
    .sort((left, right) => right.rrfScore - left.rrfScore || left.node.stableKey.localeCompare(right.node.stableKey))
    .slice(0, limit);

  return ordered.map((hit) => {
    const base = projectNode(hit.node, properties);
    const withScores: Record<string, unknown> = {
      ...base,
      $rrf_score: hit.rrfScore,
      ...(hit.distance === undefined ? {} : { $distance: hit.distance }),
      ...(hit.score === undefined ? {} : { $score: hit.score })
    };
    if (properties !== null) {
      const filtered: Record<string, unknown> = {};
      for (const property of properties) {
        if (Object.hasOwn(withScores, property)) {
          filtered[property] = withScores[property];
        }
      }
      return filtered;
    }
    return withScores;
  });
}

function computeVectorDistance(
  left: readonly number[],
  right: readonly number[],
  metric: VectorDistanceMetricName
): number | undefined {
  if (metric === "cosine") {
    let dot = 0;
    let normLeft = 0;
    let normRight = 0;
    for (let index = 0; index < left.length; index += 1) {
      const a = Math.fround(left[index]!);
      const b = Math.fround(right[index]!);
      dot += a * b;
      normLeft += a * a;
      normRight += b * b;
    }
    if (normLeft <= 0 || normRight <= 0) return undefined;
    const similarity = dot / (Math.sqrt(normLeft) * Math.sqrt(normRight));
    if (!Number.isFinite(similarity)) return undefined;
    return Math.max(0, 1 - Math.max(-1, Math.min(1, similarity)));
  }
  if (metric === "euclidean") {
    let sumSq = 0;
    for (let index = 0; index < left.length; index += 1) {
      const diff = Math.fround(left[index]!) - Math.fround(right[index]!);
      sumSq += diff * diff;
    }
    const dist = Math.sqrt(sumSq);
    return Number.isFinite(dist) ? dist : undefined;
  }
  let sumAbs = 0;
  for (let index = 0; index < left.length; index += 1) {
    sumAbs += Math.abs(Math.fround(left[index]!) - Math.fround(right[index]!));
  }
  return Number.isFinite(sumAbs) ? sumAbs : undefined;
}

function executeShortestPath(
  step: unknown,
  nodes: readonly InMemoryReadableNode[],
  edges: readonly InMemoryReadableEdge[]
): unknown[] {
  const record = asRecord(step);
  const sourceIds = extractNodeRefIds(record.source);
  const targetIds = extractNodeRefIds(record.target);
  const maxDepth = record.max_depth;
  const label = typeof record.label === "string" ? record.label : undefined;
  const direction = record.direction === "out" || record.direction === "in" || record.direction === "both"
    ? record.direction
    : "both";
  if (
    sourceIds.length !== 1 ||
    targetIds.length !== 1 ||
    typeof maxDepth !== "number" ||
    !Number.isSafeInteger(maxDepth) ||
    maxDepth < 1
  ) {
    throw new HelixTextIndexError("text_index_error", "In-memory shortest_path step is incomplete.");
  }
  const sourceId = sourceIds[0]!;
  const targetId = targetIds[0]!;
  const nodeById = new Map<string, InMemoryReadableNode>();
  for (const node of nodes) {
    if (node.engineId !== undefined) {
      nodeById.set(node.engineId, node);
    }
  }
  if (!nodeById.has(sourceId) || !nodeById.has(targetId)) {
    return [];
  }
  if (sourceId === targetId) {
    return [sourceId];
  }

  const outAdj = new Map<string, string[]>();
  const inAdj = new Map<string, string[]>();
  const addAdj = (map: Map<string, string[]>, from: string, to: string) => {
    const list = map.get(from);
    if (list) list.push(to);
    else map.set(from, [to]);
  };
  for (const edge of edges) {
    if (label !== undefined && edge.label !== label) continue;
    if (edge.fromEngineId === undefined || edge.toEngineId === undefined) continue;
    addAdj(outAdj, edge.fromEngineId, edge.toEngineId);
    addAdj(inAdj, edge.toEngineId, edge.fromEngineId);
  }
  const neighbors = (id: string, dir: "out" | "in" | "both"): string[] => {
    if (dir === "out") return outAdj.get(id) ?? [];
    if (dir === "in") return inAdj.get(id) ?? [];
    return [...(outAdj.get(id) ?? []), ...(inAdj.get(id) ?? [])];
  };
  const reverseDirection = direction === "out" ? "in" : direction === "in" ? "out" : "both";

  const fwdParent = new Map<string, string | null>([[sourceId, null]]);
  const bwdParent = new Map<string, string | null>([[targetId, null]]);
  let fwdFrontier = [sourceId];
  let bwdFrontier = [targetId];
  let fwdDepth = 0;
  let bwdDepth = 0;

  while (fwdFrontier.length > 0 && bwdFrontier.length > 0 && fwdDepth + bwdDepth < maxDepth) {
    if (fwdFrontier.length <= bwdFrontier.length) {
      fwdDepth += 1;
      const nextFrontier: string[] = [];
      for (const current of fwdFrontier) {
        for (const next of neighbors(current, direction)) {
          if (fwdParent.has(next)) continue;
          fwdParent.set(next, current);
          if (bwdParent.has(next)) {
            return reconstructBidirectionalPath(next, fwdParent, bwdParent);
          }
          nextFrontier.push(next);
        }
      }
      fwdFrontier = nextFrontier;
    } else {
      bwdDepth += 1;
      const nextFrontier: string[] = [];
      for (const current of bwdFrontier) {
        for (const next of neighbors(current, reverseDirection)) {
          if (bwdParent.has(next)) continue;
          bwdParent.set(next, current);
          if (fwdParent.has(next)) {
            return reconstructBidirectionalPath(next, fwdParent, bwdParent);
          }
          nextFrontier.push(next);
        }
      }
      bwdFrontier = nextFrontier;
    }
  }
  return [];
}

function reconstructBidirectionalPath(
  meeting: string,
  fwdParent: ReadonlyMap<string, string | null>,
  bwdParent: ReadonlyMap<string, string | null>
): string[] {
  const left: string[] = [];
  let cursor: string | null | undefined = meeting;
  while (cursor !== null && cursor !== undefined) {
    left.push(cursor);
    cursor = fwdParent.get(cursor);
  }
  left.reverse();
  let rightCursor = bwdParent.get(meeting);
  while (rightCursor !== null && rightCursor !== undefined) {
    left.push(rightCursor);
    rightCursor = bwdParent.get(rightCursor);
  }
  return left;
}

function extractNodeRefIds(ref: unknown): string[] {
  const ids = asRecord(ref).ids;
  if (!Array.isArray(ids)) return [];
  const out: string[] = [];
  for (const item of ids) {
    if (typeof item === "number" || typeof item === "bigint") out.push(String(item));
    else if (typeof item === "string" && /^\d+$/.test(item)) out.push(item);
  }
  return out;
}

function filterNodes(
  step: unknown,
  nodes: readonly InMemoryReadableNode[],
  edges: readonly InMemoryReadableEdge[]
): InMemoryReadableNode[] {
  const record = asRecord(step);
  if (record.limit !== undefined) {
    const limit = asRecord(record.limit);
    const count = asRecord(limit.count).literal;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw new HelixTextIndexError("text_index_error", "In-memory limit step is missing a literal count.");
    }
    return filterNodes(limit.input, nodes, edges).slice(0, count);
  }
  if (record.order_by_multiple !== undefined) {
    const orderStep = asRecord(record.order_by_multiple);
    const orderings = orderStep.orderings;
    if (!Array.isArray(orderings)) {
      throw new HelixTextIndexError("text_index_error", "In-memory order_by_multiple step is missing orderings.");
    }
    const items = [...filterNodes(orderStep.input, nodes, edges)];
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
    const items = [...filterNodes(orderStep.input, nodes, edges)];
    items.sort((left, right) => compareByOrderings(left, right, [[property, direction]]));
    return items;
  }
  if (record.dedup !== undefined) {
    const dedup = asRecord(record.dedup);
    const seen = new Set<string>();
    const unique: InMemoryReadableNode[] = [];
    for (const node of filterNodes(dedup.input, nodes, edges)) {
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
    return filterNodes(where.input, nodes, edges).filter((node) => matchPredicate(where.predicate, node));
  }
  if (record.has !== undefined) {
    const has = asRecord(record.has);
    const property = has.property;
    const expected = literalScalar(has.value);
    if (typeof property !== "string" || expected === undefined) {
      throw new HelixTextIndexError("text_index_error", "In-memory has step is missing a property or value.");
    }
    return filterNodes(has.input, nodes, edges).filter((node) => scalarsEqual(readNodeField(node, property), expected));
  }
  if (record.out_n !== undefined) {
    const outN = asRecord(record.out_n);
    const matchedEdges = filterEdges(outN.input, nodes, edges);
    const nodeById = indexNodesByEngineId(nodes);
    const out: InMemoryReadableNode[] = [];
    for (const edge of matchedEdges) {
      const target = edge.toEngineId === undefined ? undefined : nodeById.get(edge.toEngineId);
      if (target !== undefined) out.push(target);
    }
    return out;
  }
  if (record.in_n !== undefined) {
    const inN = asRecord(record.in_n);
    const matchedEdges = filterEdges(inN.input, nodes, edges);
    const nodeById = indexNodesByEngineId(nodes);
    const out: InMemoryReadableNode[] = [];
    for (const edge of matchedEdges) {
      const source = edge.fromEngineId === undefined ? undefined : nodeById.get(edge.fromEngineId);
      if (source !== undefined) out.push(source);
    }
    return out;
  }
  if (record.nodes !== undefined) {
    const reference = asRecord(record.nodes).reference;
    if (reference === "all") {
      return [...nodes];
    }
    const ids = new Set(extractNodeRefIds(reference));
    if (ids.size > 0) {
      return nodes.filter((node) => node.engineId !== undefined && ids.has(node.engineId));
    }
    throw new HelixTextIndexError("text_index_error", "Unsupported in-memory nodes reference.");
  }
  if (record.nodes_where !== undefined) {
    const predicate = asRecord(record.nodes_where).predicate;
    return nodes.filter((node) => matchPredicate(predicate, node));
  }
  throw new HelixTextIndexError("text_index_error", "Unsupported in-memory read step.");
}

function filterEdges(
  step: unknown,
  nodes: readonly InMemoryReadableNode[],
  edges: readonly InMemoryReadableEdge[]
): InMemoryReadableEdge[] {
  const record = asRecord(step);
  if (record.limit !== undefined) {
    const limit = asRecord(record.limit);
    const count = asRecord(limit.count).literal;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw new HelixTextIndexError("text_index_error", "In-memory edge limit step is missing a literal count.");
    }
    return filterEdges(limit.input, nodes, edges).slice(0, count);
  }
  if (record.order_by !== undefined) {
    const orderStep = asRecord(record.order_by);
    const property = orderStep.property;
    const direction = orderStep.order ?? orderStep.direction ?? "asc";
    if (typeof property !== "string") {
      throw new HelixTextIndexError("text_index_error", "In-memory edge order_by step is missing a property.");
    }
    const items = [...filterEdges(orderStep.input, nodes, edges)];
    items.sort((left, right) => compareByOrderings(left, right, [[property, direction]]));
    return items;
  }
  if (record.dedup !== undefined) {
    const dedup = asRecord(record.dedup);
    const seen = new Set<string>();
    const unique: InMemoryReadableEdge[] = [];
    for (const edge of filterEdges(dedup.input, nodes, edges)) {
      const key = `${edge.databaseName}\0${edge.label}\0${edge.engineId ?? edge.stableKey}`;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(edge);
      }
    }
    return unique;
  }
  if (record.where !== undefined) {
    const where = asRecord(record.where);
    return filterEdges(where.input, nodes, edges).filter((edge) => matchPredicate(where.predicate, edge));
  }
  if (record.has !== undefined || record.edge_has !== undefined) {
    const has = asRecord(record.has ?? record.edge_has);
    const property = has.property;
    const expected = literalScalar(has.value);
    if (typeof property !== "string" || expected === undefined) {
      throw new HelixTextIndexError("text_index_error", "In-memory edge has step is missing a property or value.");
    }
    return filterEdges(has.input, nodes, edges).filter((edge) => scalarsEqual(readElementField(edge, property), expected));
  }
  if (record.out_e !== undefined) {
    const outE = asRecord(record.out_e);
    const label = typeof outE.label === "string" ? outE.label : undefined;
    const sourceNodes = filterNodes(outE.input, nodes, edges);
    const sourceIds = new Set(sourceNodes.map((node) => node.engineId).filter((id): id is string => id !== undefined));
    return edges.filter(
      (edge) =>
        edge.fromEngineId !== undefined &&
        sourceIds.has(edge.fromEngineId) &&
        (label === undefined || edge.label === label)
    );
  }
  if (record.in_e !== undefined) {
    const inE = asRecord(record.in_e);
    const label = typeof inE.label === "string" ? inE.label : undefined;
    const targetNodes = filterNodes(inE.input, nodes, edges);
    const targetIds = new Set(targetNodes.map((node) => node.engineId).filter((id): id is string => id !== undefined));
    return edges.filter(
      (edge) =>
        edge.toEngineId !== undefined &&
        targetIds.has(edge.toEngineId) &&
        (label === undefined || edge.label === label)
    );
  }
  if (record.edges !== undefined) {
    const reference = asRecord(record.edges).reference;
    if (reference === "all") {
      return [...edges];
    }
    const ids = new Set(extractNodeRefIds(reference));
    if (ids.size > 0) {
      return edges.filter((edge) => edge.engineId !== undefined && ids.has(edge.engineId));
    }
    throw new HelixTextIndexError("text_index_error", "Unsupported in-memory edges reference.");
  }
  if (record.edges_where !== undefined) {
    const predicate = asRecord(record.edges_where).predicate;
    return edges.filter((edge) => matchPredicate(predicate, edge));
  }
  throw new HelixTextIndexError("text_index_error", "Unsupported in-memory edge read step.");
}

function indexNodesByEngineId(nodes: readonly InMemoryReadableNode[]): Map<string, InMemoryReadableNode> {
  const byId = new Map<string, InMemoryReadableNode>();
  for (const node of nodes) {
    if (node.engineId !== undefined) {
      byId.set(node.engineId, node);
    }
  }
  return byId;
}

function projectEdge(edge: InMemoryReadableEdge): Record<string, unknown> {
  return {
    $id: edge.engineId ?? edge.stableKey,
    $label: edge.label,
    ...(edge.fromEngineId === undefined ? {} : { $from: edge.fromEngineId }),
    ...(edge.toEngineId === undefined ? {} : { $to: edge.toEngineId }),
    ...edge.properties
  };
}

type ReadableElement = InMemoryReadableNode | InMemoryReadableEdge;

function matchPredicate(predicate: unknown, node: ReadableElement): boolean {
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
    const actual = readElementField(node, property);
    if (actual === undefined) {
      return false;
    }
    return values.some((candidate) => scalarsEqual(candidate, actual));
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
    return scalarsEqual(readElementField(node, left), right);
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
    return readElementField(node, property) !== undefined;
  }
  throw new HelixTextIndexError("text_index_error", "Unsupported in-memory predicate.");
}

function matchComparison(
  raw: unknown,
  node: ReadableElement,
  accept: (comparison: number) => boolean
): boolean {
  const comparison = asRecord(raw);
  const left = asRecord(comparison.left).property;
  const right = constantScalar(comparison.right);
  if (typeof left !== "string" || right === undefined) {
    throw new HelixTextIndexError("text_index_error", "In-memory comparison predicate is incomplete.");
  }
  const actual = readElementField(node, left);
  if (actual === undefined) {
    return false;
  }
  const compared = compareScalars(actual, right);
  return compared !== undefined && accept(compared);
}

function compareByOrderings(
  left: ReadableElement,
  right: ReadableElement,
  orderings: readonly unknown[]
): number {
  for (const entry of orderings) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") {
      continue;
    }
    const property = entry[0];
    const desc = entry[1] === "desc";
    const lv = readElementField(left, property);
    const rv = readElementField(right, property);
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

function readElementField(element: ReadableElement, property: string): ScalarPropertyValue | bigint | undefined {
  return readNodeField(element, property);
}

function readNodeField(node: ReadableElement, property: string): ScalarPropertyValue | bigint | undefined {
  if (property === "$id") {
    const raw = node.engineId ?? node.stableKey;
    return /^\d+$/.test(raw) ? BigInt(raw) : raw;
  }
  if (property === "$label") {
    return node.label;
  }
  return node.properties[property];
}

function scalarsEqual(
  left: ScalarPropertyValue | bigint | undefined,
  right: ScalarPropertyValue | bigint | undefined
): boolean {
  if (left === undefined || right === undefined) return false;
  if (left === right) return true;
  if (typeof left === "bigint" || typeof right === "bigint") {
    const lb = toComparableBigInt(left);
    const rb = toComparableBigInt(right);
    return lb !== undefined && rb !== undefined && lb === rb;
  }
  return false;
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
