import { Predicate, g, readBatch, type ReadBatch } from "@helix-db/helix-db";
import { storedNodesFromReadRows, type HelixRawReadClient, type StoredHelixNode } from "./client.js";

// Structural read API implemented by HelixClient.executeRead. Helpers here build read batches only.
export interface HelixReadClient {
  executeRead<R = Record<string, unknown>>(batch: ReadBatch): Promise<R>;
  executeRawRead?: HelixRawReadClient["executeRawRead"];
}

export interface PropertyContainsAnyQuery {
  readonly label: string;
  readonly databaseName: string;
  readonly property: string;
  readonly terms: readonly string[];
  readonly binding?: string;
}

export function buildPropertyContainsAnyBatch(query: PropertyContainsAnyQuery): ReadBatch {
  assertToken("label", query.label);
  assertToken("databaseName", query.databaseName);
  assertToken("property", query.property);
  const binding = query.binding ?? "nodes";
  assertToken("binding", binding);
  if (query.terms.length === 0) {
    throw new Error("Contains query requires at least one term.");
  }
  const terms: string[] = [];
  for (const term of query.terms) {
    if (typeof term !== "string" || term.length === 0) {
      throw new Error("Contains terms must be non-empty strings.");
    }
    terms.push(term);
  }
  return readBatch()
    .varAs(
      binding,
      g()
        .nWithLabel(query.label)
        .has("_db", query.databaseName)
        .where(containsAnyPredicate(query.property, terms))
        .valueMap()
    )
    .returning([binding]);
}

export async function readNodesContainingAny(
  client: HelixReadClient,
  query: PropertyContainsAnyQuery
): Promise<readonly StoredHelixNode[]> {
  const binding = query.binding ?? "nodes";
  const result = await client.executeRead<Record<string, unknown>>(buildPropertyContainsAnyBatch(query));
  return storedNodesFromReadRows(result[binding], query.databaseName, query.label);
}

export async function readNodesByLabel(
  client: HelixReadClient,
  databaseName: string,
  label: string
): Promise<readonly StoredHelixNode[]> {
  assertToken("databaseName", databaseName);
  assertToken("label", label);
  const batch = readBatch()
    .varAs("nodes", g().nWithLabel(label).has("_db", databaseName).valueMap())
    .returning(["nodes"]);
  const result = await client.executeRead<{ nodes?: unknown }>(batch);
  return storedNodesFromReadRows(result.nodes, databaseName, label);
}

function containsAnyPredicate(property: string, terms: readonly string[]): Predicate {
  const predicates = terms.map((term) => Predicate.contains(property, term));
  const [only, ...rest] = predicates;
  if (only !== undefined && rest.length === 0) {
    return only;
  }
  return Predicate.or(predicates);
}

function assertToken(field: string, value: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string.`);
  }
}
