import type { ReadBatch } from "@helix-db/helix-db";
import type { HelixReadClient } from "../../helix-contrib/src/index.js";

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
