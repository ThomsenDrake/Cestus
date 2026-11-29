import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ReadBatch } from "@helix-db/helix-db";
import { HelixClient } from "../../packages/helix-contrib/src/index.js";
import {
  assertHelixProjectionCaughtUp,
  HelixProjectionLagError
} from "../../packages/ontology/src/helix-adapter.js";
import {
  queryHelixPassages,
  queryHelixPassagesByBm25,
  readHelixProjectionWatermark,
  toHelixQueryReport,
  type HelixQueryReport
} from "../../packages/ontology/src/helix-text-query.js";
import {
  openReadOnlyEventLedger,
  type ReadOnlyEventLedger
} from "../../packages/ontology/src/sqlite-event-ledger.js";
import { readPortableWorkspaceManifest } from "../../packages/workspace/src/index.js";

export const DEFAULT_HELIX_QUERY_URL = "http://127.0.0.1:6969";

const WORKSPACE_ID_PATTERN = /^ws_[a-zA-Z0-9_-]+$/;

export interface HelixQueryCliOptions {
  readonly helixUrl: string;
  readonly workspace?: string;
  readonly helixDatabase?: string;
  readonly terms: readonly string[];
  readonly bm25?: string;
  readonly agency?: string;
  readonly minAgencies?: number;
  readonly json: boolean;
  readonly allowStale: boolean;
}

export type HelixQueryCliParseResult =
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ok"; readonly options: HelixQueryCliOptions };

export interface HelixQueryCliClient {
  readonly endpoint?: string;
  executeRead<R = Record<string, unknown>>(batch: ReadBatch): Promise<R>;
  close?(): Promise<void>;
}

export interface HelixQueryCliIO {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly openClient?: (url: string) => HelixQueryCliClient | Promise<HelixQueryCliClient>;
}

export function formatHelixQueryUsage(): string {
  return [
    "Usage: npm run helix:query -- [options]",
    "",
    "Read Passage text from the configured Helix endpoint and attach Document and Agency fields.",
    "Reads only. Does not write to Helix or the Cestus ledger.",
    "When --workspace is a portable workspace root, compares the projection watermark to the",
    "ledger head and exits if the projection lags. A database id with no ledger root cannot",
    "be freshness-checked and requires --allow-stale.",
    "",
    "Options:",
    "  --workspace <root-or-db-id>   Portable workspace root, or a Helix database id (ws_...)",
    "                                Default: CESTUS_WORKSPACE_ROOT",
    "  --contains <term>             Exact substring on Passage text. Repeat to OR terms. Case-sensitive.",
    "  --bm25 <query>                Ranked BM25 search of the Passage text index. One query.",
    "                                Fails if that index is not active.",
    "  --agency <label-or-source-id> Keep hits for this Agency.name or sourceCollectionId",
    "  --min-agencies <n>            Report whether hits span at least n agencies",
    "  --json                        Print the JSON report (default is human-readable text)",
    "  --allow-stale                 Continue when the projection lags the ledger, or when no",
    "                                ledger root is available. Prints a warning and sets stale: true.",
    "  --helix-url <url>             Helix endpoint (default: CESTUS_HELIX_URL or http://127.0.0.1:6969)",
    "  --helix-database <id>         Logical database id (default: CESTUS_HELIX_DATABASE or the workspace id)",
    "  --help                        Show this help."
  ].join("\n");
}

export function parseHelixQueryArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env
): HelixQueryCliParseResult {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { kind: "help" };
  }

  let workspace = envString(env, "CESTUS_WORKSPACE_ROOT");
  let helixDatabase = envString(env, "CESTUS_HELIX_DATABASE");
  let helixUrl = envString(env, "CESTUS_HELIX_URL") ?? DEFAULT_HELIX_QUERY_URL;
  let agency: string | undefined;
  let minAgencies: number | undefined;
  let json = false;
  let allowStale = false;
  let bm25: string | undefined;
  const terms: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      continue;
    }
    const next = argv[index + 1];
    if (arg === "--workspace") {
      const value = requiredValue(arg, next);
      if (typeof value !== "string") {
        return value;
      }
      workspace = value;
      index += 1;
    } else if (arg === "--helix-database") {
      const value = requiredValue(arg, next);
      if (typeof value !== "string") {
        return value;
      }
      helixDatabase = value;
      index += 1;
    } else if (arg === "--helix-url") {
      const value = requiredValue(arg, next);
      if (typeof value !== "string") {
        return value;
      }
      helixUrl = value;
      index += 1;
    } else if (arg === "--contains") {
      const value = requiredValue(arg, next);
      if (typeof value !== "string") {
        return value;
      }
      if (value.length === 0) {
        return { kind: "error", message: "--contains requires a non-empty term." };
      }
      terms.push(value);
      index += 1;
    } else if (arg === "--bm25") {
      const value = requiredValue(arg, next);
      if (typeof value !== "string") {
        return value;
      }
      if (value.length === 0) {
        return { kind: "error", message: "--bm25 requires a non-empty query." };
      }
      if (bm25 !== undefined) {
        return { kind: "error", message: "Only one --bm25 query is allowed." };
      }
      bm25 = value;
      index += 1;
    } else if (arg === "--agency") {
      const value = requiredValue(arg, next);
      if (typeof value !== "string") {
        return value;
      }
      if (value.length === 0) {
        return { kind: "error", message: "--agency requires a label or source id." };
      }
      agency = value;
      index += 1;
    } else if (arg === "--min-agencies") {
      const value = requiredValue(arg, next);
      if (typeof value !== "string") {
        return value;
      }
      if (!/^\d+$/.test(value)) {
        return { kind: "error", message: "--min-agencies must be an integer greater than or equal to 1." };
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        return { kind: "error", message: "--min-agencies must be an integer greater than or equal to 1." };
      }
      minAgencies = parsed;
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--allow-stale") {
      allowStale = true;
    } else {
      return { kind: "error", message: `Unexpected argument "${arg}".` };
    }
  }

  const uniqueTerms = dedupeTerms(terms);
  if (bm25 !== undefined && uniqueTerms.length > 0) {
    return { kind: "error", message: "Use either --contains or --bm25, not both." };
  }
  if (bm25 === undefined && uniqueTerms.length === 0) {
    return { kind: "error", message: "At least one --contains <term> or one --bm25 <query> is required." };
  }
  if (workspace === undefined && helixDatabase === undefined) {
    return {
      kind: "error",
      message: "Missing --workspace <root-or-db-id> (or CESTUS_WORKSPACE_ROOT / CESTUS_HELIX_DATABASE)."
    };
  }

  return {
    kind: "ok",
    options: {
      helixUrl,
      terms: uniqueTerms,
      json,
      allowStale,
      ...(bm25 === undefined ? {} : { bm25 }),
      ...(workspace === undefined ? {} : { workspace }),
      ...(helixDatabase === undefined ? {} : { helixDatabase }),
      ...(agency === undefined ? {} : { agency }),
      ...(minAgencies === undefined ? {} : { minAgencies })
    }
  };
}

export function resolveHelixQueryDatabase(input: {
  readonly workspace: string | undefined;
  readonly helixDatabase: string | undefined;
}): string {
  if (input.helixDatabase !== undefined && input.helixDatabase.trim().length > 0) {
    return input.helixDatabase.trim();
  }
  if (input.workspace === undefined || input.workspace.trim().length === 0) {
    throw new Error("Missing --workspace <root-or-db-id> (or CESTUS_WORKSPACE_ROOT / CESTUS_HELIX_DATABASE).");
  }
  const workspace = input.workspace.trim();
  if (existsSync(workspace) && statSync(workspace).isDirectory()) {
    const manifestPath = join(resolve(workspace), "cestus-workspace.json");
    if (!existsSync(manifestPath)) {
      throw new Error(`No cestus-workspace.json in ${resolve(workspace)}.`);
    }
    return readPortableWorkspaceManifest({ manifestPath }).workspaceId;
  }
  if (!existsSync(workspace) && WORKSPACE_ID_PATTERN.test(workspace)) {
    return workspace;
  }
  throw new Error(
    `Workspace path not found: ${workspace}. Pass a portable workspace root or a database id such as ws_i4_corridor.`
  );
}

export function formatHelixQueryJson(report: HelixQueryReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function formatHelixQueryText(report: HelixQueryReport): string {
  const lines = [
    `Helix ${report.database} @ ${report.endpoint}`,
    report.retrieval === "bm25" ? `bm25: ${report.terms.join(" ")}` : `terms: ${report.terms.join(" OR ")}`
  ];
  if (report.stale === true) {
    lines.push("stale: true");
  }
  if (report.agency !== null) {
    lines.push(`agency: ${report.agency}`);
  }
  const span =
    report.minAgencies === null || report.summary.spansMinAgencies === null
      ? ""
      : ` (spans at least ${report.minAgencies} agencies: ${report.summary.spansMinAgencies ? "yes" : "no"})`;
  const truncated = report.summary.truncated === true ? " (truncated at the BM25 cap; agency span is not exhaustive)" : "";
  lines.push(`hits: ${report.summary.hitCount} across ${report.summary.agencyCount} agencies${span}${truncated}`);
  lines.push("");
  lines.push("hits by agency:");
  if (report.summary.hitsByAgency.length === 0) {
    lines.push("  (none)");
  } else {
    for (const row of report.summary.hitsByAgency) {
      const name = row.agencyName ?? "(unknown agency)";
      const source = row.sourceCollectionId ?? "(no source collection)";
      lines.push(`  ${row.hitCount}  ${name}  (${source})`);
    }
  }
  for (const hit of report.hits) {
    lines.push("");
    lines.push(hit.passageId);
    lines.push(`  locator: ${hit.locator ?? ""}`);
    lines.push(`  document: ${hit.documentId ?? ""}`);
    lines.push(`  evidence: ${hit.evidenceId ?? ""}`);
    lines.push(`  contentHash: ${hit.contentHash ?? ""}`);
    lines.push(`  source: ${hit.sourceCollectionId ?? ""}`);
    lines.push(`  agency: ${hit.agencyName ?? ""}`);
    if (hit.score !== undefined) {
      lines.push(`  score: ${hit.score}`);
    }
    lines.push(`  snippet: ${hit.snippet}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function runHelixQueryCli(argv: readonly string[], io: HelixQueryCliIO = {}): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const env = io.env ?? process.env;
  const parsed = parseHelixQueryArgs(argv, env);
  if (parsed.kind === "help") {
    stdout(`${formatHelixQueryUsage()}\n`);
    return 0;
  }
  if (parsed.kind === "error") {
    stderr(`${parsed.message}\n`);
    return 1;
  }

  const json = parsed.options.json;
  let client: HelixQueryCliClient | undefined;
  let ledger: ReadOnlyEventLedger | undefined;
  try {
    const databaseName = resolveHelixQueryDatabase({
      workspace: parsed.options.workspace,
      helixDatabase: parsed.options.helixDatabase
    });
    const ledgerRoot = resolveHelixQueryLedger(parsed.options.workspace);
    let stale = false;
    if (ledgerRoot.kind === "unchecked") {
      const message = uncheckedFreshnessMessage({
        databaseName,
        workspace: parsed.options.workspace
      });
      if (!parsed.options.allowStale) {
        throw new Error(message);
      }
      stderr(staleOverrideWarning(message));
      stale = true;
    } else if (ledgerRoot.kind === "file") {
      ledger = openReadOnlyEventLedger(ledgerRoot.ledgerPath);
    }

    const openClient =
      io.openClient ??
      ((url: string) => new HelixClient({ url, env }));
    client = await openClient(parsed.options.helixUrl);

    if (ledgerRoot.kind !== "unchecked") {
      const ledgerEvents = ledger === undefined ? [] : await ledger.readAll();
      const watermark = await readHelixProjectionWatermark(client, databaseName);
      try {
        assertHelixProjectionCaughtUp({
          databaseName,
          ledgerEvents,
          watermark
        });
      } catch (error) {
        if (!(error instanceof HelixProjectionLagError) || !parsed.options.allowStale) {
          throw error;
        }
        stderr(staleOverrideWarning(error.message));
        stale = true;
      }
    }

    const filters = {
      ...(parsed.options.agency === undefined ? {} : { agency: parsed.options.agency }),
      ...(parsed.options.minAgencies === undefined ? {} : { minAgencies: parsed.options.minAgencies })
    };
    const result =
      parsed.options.bm25 === undefined
        ? await queryHelixPassages(client, {
            databaseName,
            terms: parsed.options.terms,
            ...filters
          })
        : await queryHelixPassagesByBm25(client, {
            databaseName,
            query: parsed.options.bm25,
            ...filters
          });
    const endpoint = client.endpoint ?? parsed.options.helixUrl;
    const report = toHelixQueryReport(result, endpoint, stale);
    stdout(json ? formatHelixQueryJson(report) : formatHelixQueryText(report));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) {
      stderr(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    } else {
      stderr(`${message}\n`);
    }
    return 1;
  } finally {
    ledger?.close();
    await client?.close?.();
  }
}

type HelixQueryLedgerRoot =
  | { readonly kind: "unchecked" }
  | { readonly kind: "empty" }
  | { readonly kind: "file"; readonly ledgerPath: string };

function resolveHelixQueryLedger(workspace: string | undefined): HelixQueryLedgerRoot {
  if (workspace === undefined || workspace.trim().length === 0) {
    return { kind: "unchecked" };
  }
  const trimmed = workspace.trim();
  if (!(existsSync(trimmed) && statSync(trimmed).isDirectory())) {
    return { kind: "unchecked" };
  }
  const ledgerPath = join(resolve(trimmed), "ledger", "ontology.sqlite");
  if (!existsSync(ledgerPath)) {
    return { kind: "empty" };
  }
  if (!statSync(ledgerPath).isFile()) {
    throw new Error(`Ledger path is not a file: ${ledgerPath}`);
  }
  return { kind: "file", ledgerPath };
}

function uncheckedFreshnessMessage(input: {
  readonly databaseName: string;
  readonly workspace: string | undefined;
}): string {
  if (input.workspace !== undefined) {
    return `Helix projection freshness can't be checked for "${input.databaseName}" because --workspace "${input.workspace}" is a database id with no ledger root. Pass a portable workspace root, or rerun with --allow-stale.`;
  }
  return `Helix projection freshness can't be checked for "${input.databaseName}" because no ledger root is available. Pass --workspace as a portable workspace root, or rerun with --allow-stale.`;
}

function staleOverrideWarning(message: string): string {
  return `Warning: ${message}\nContinuing because --allow-stale was set.\n`;
}

function envString(env: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  const value = env[key];
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function requiredValue(
  flag: string,
  next: string | undefined
): string | { readonly kind: "error"; readonly message: string } {
  if (next === undefined || next.startsWith("--")) {
    return { kind: "error", message: `${flag} requires a value.` };
  }
  const trimmed = next.trim();
  if (trimmed.length === 0) {
    return { kind: "error", message: `${flag} requires a value.` };
  }
  return trimmed;
}

function dedupeTerms(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const term of terms) {
    if (seen.has(term)) {
      continue;
    }
    seen.add(term);
    unique.push(term);
  }
  return unique;
}

const entrypoint = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href;

if (import.meta.url === entrypoint) {
  process.exitCode = await runHelixQueryCli(process.argv.slice(2));
}
