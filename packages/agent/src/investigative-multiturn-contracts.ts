import { z } from "zod";
import { containsCredentialShapedEvidenceText } from "../../ontology/src/credential-text.js";
import { boundedJsonObject } from "./bounded-json.js";
import { assertAgentSecretSafeText, isAgentSecretSafeText } from "./secret-safety.js";

export const INVESTIGATIVE_MULTITURN_PROTOCOL_VERSION = "investigative-multiturn.v1" as const;
export const MAX_INVESTIGATIVE_FOLLOW_UP_TURNS = 3;
export const MAX_INVESTIGATIVE_QUERIES_PER_TURN = 4;
export const MAX_INVESTIGATIVE_PASSAGE_SEARCH_LIMIT = 10;
export const MAX_INVESTIGATIVE_CONNECTION_HOPS = 4;
export const MAX_INVESTIGATIVE_CONNECTION_PATHS = 5;
export const MAX_INVESTIGATIVE_TABULAR_ROWS = 12;
export const MAX_INVESTIGATIVE_CUMULATIVE_FOLLOW_UP_PASSAGES = 24;
export const MAX_INVESTIGATIVE_CUMULATIVE_FOLLOW_UP_BYTES = 48 * 1024;
export const DEFAULT_INVESTIGATIVE_WALL_CLOCK_BUDGET_MS = 10 * 60 * 1000;
export const MAX_INVESTIGATIVE_PASSAGE_TEXT_CHARACTERS = 4000;

export const investigativeIdentifierHubKinds = [
  "contract",
  "vendor",
  "agency",
  "facility",
  "address",
  "prr"
] as const;

export type InvestigativeIdentifierHubKind = typeof investigativeIdentifierHubKinds[number];

const evidenceIdPattern = /^ev_[a-zA-Z0-9_-]+$/;
const sha256Pattern = /^sha256:[a-f0-9]{64}$/;

const safeQueryString = (label: string, maxLen: number) =>
  z.string().trim().min(1).max(maxLen).superRefine((value, ctx) => {
    if (!isAgentSecretSafeText(value) || containsCredentialShapedEvidenceText(value)) {
      ctx.addIssue({ code: "custom", message: `${label} must be secret-safe and credential-free` });
    }
  });

const evidenceIdSchema = z.string().regex(evidenceIdPattern);

const uniqueEvidenceIdsSchema = (maxItems: number) =>
  z.array(evidenceIdSchema).min(1).max(maxItems).superRefine((values, ctx) => {
    if (new Set(values).size !== values.length) {
      ctx.addIssue({ code: "custom", message: "evidenceIds must be unique" });
    }
  });

export const maxFollowUpTurnsSchema = z
  .number()
  .int()
  .min(0)
  .max(MAX_INVESTIGATIVE_FOLLOW_UP_TURNS);

export const investigativeSearchPassagesQuerySchema = z.object({
  kind: z.literal("search_passages"),
  query: safeQueryString("search_passages.query", 300),
  evidenceIds: uniqueEvidenceIdsSchema(24).optional(),
  agency: safeQueryString("search_passages.agency", 120).optional(),
  limit: z.number().int().min(1).max(MAX_INVESTIGATIVE_PASSAGE_SEARCH_LIMIT).optional()
}).strict();

export const investigativeConnectionPathsQuerySchema = z.object({
  kind: z.literal("connection_paths"),
  sourceHubKey: safeQueryString("connection_paths.sourceHubKey", 240).optional(),
  sourceQuery: safeQueryString("connection_paths.sourceQuery", 240).optional(),
  targetHubKeys: z.array(safeQueryString("connection_paths.targetHubKeys", 240)).min(1).max(8).optional(),
  targetQuery: safeQueryString("connection_paths.targetQuery", 240).optional(),
  targetHubKinds: z.array(z.enum(investigativeIdentifierHubKinds)).min(1).max(investigativeIdentifierHubKinds.length).optional(),
  maxHops: z.number().int().min(1).max(MAX_INVESTIGATIVE_CONNECTION_HOPS).optional(),
  maxPaths: z.number().int().min(1).max(MAX_INVESTIGATIVE_CONNECTION_PATHS).optional()
}).strict().superRefine((value, ctx) => {
  if (value.sourceHubKey === undefined && value.sourceQuery === undefined) {
    ctx.addIssue({ code: "custom", message: "connection_paths requires sourceHubKey or sourceQuery" });
  }
  if (
    value.targetHubKeys === undefined &&
    value.targetQuery === undefined &&
    value.targetHubKinds === undefined
  ) {
    ctx.addIssue({ code: "custom", message: "connection_paths requires targetHubKeys, targetQuery, or targetHubKinds" });
  }
});

export const investigativeTabularLookupQuerySchema = z.object({
  kind: z.literal("tabular_lookup"),
  evidenceIds: uniqueEvidenceIdsSchema(12).optional(),
  sheet: safeQueryString("tabular_lookup.sheet", 120).optional(),
  columnQuery: safeQueryString("tabular_lookup.columnQuery", 120).optional(),
  valueQuery: safeQueryString("tabular_lookup.valueQuery", 200).optional(),
  compareEvidenceIds: z.tuple([evidenceIdSchema, evidenceIdSchema]).optional(),
  limit: z.number().int().min(1).max(MAX_INVESTIGATIVE_TABULAR_ROWS).optional()
}).strict().superRefine((value, ctx) => {
  if (value.compareEvidenceIds !== undefined && value.compareEvidenceIds[0] === value.compareEvidenceIds[1]) {
    ctx.addIssue({ code: "custom", message: "compareEvidenceIds must name two distinct evidence IDs" });
  }
});

export const investigativeQuerySchema = z.discriminatedUnion("kind", [
  investigativeSearchPassagesQuerySchema,
  investigativeConnectionPathsQuerySchema,
  investigativeTabularLookupQuerySchema
]);

export const investigativeFollowUpRequestSchema = z.object({
  action: z.literal("investigate"),
  rationale: safeQueryString("investigate.rationale", 600),
  queries: z.array(investigativeQuerySchema).min(1).max(MAX_INVESTIGATIVE_QUERIES_PER_TURN)
}).strict();

export type InvestigativeSearchPassagesQuery = z.infer<typeof investigativeSearchPassagesQuerySchema>;
export type InvestigativeConnectionPathsQuery = z.infer<typeof investigativeConnectionPathsQuerySchema>;
export type InvestigativeTabularLookupQuery = z.infer<typeof investigativeTabularLookupQuerySchema>;
export type InvestigativeQuery = z.infer<typeof investigativeQuerySchema>;
export type InvestigativeFollowUpRequest = z.infer<typeof investigativeFollowUpRequestSchema>;

export interface InvestigativeFollowUpPassage {
  readonly passageId: string;
  readonly evidenceId: string;
  readonly contentHash: `sha256:${string}`;
  readonly passageIndex?: number | undefined;
  readonly locator?: string | undefined;
  readonly agency?: string | undefined;
  readonly matchedBy: readonly ("exact" | "bm25")[];
  readonly retrievalMode?: "hybrid-rrf" | "bm25" | "connection-path" | "tabular" | undefined;
  readonly textSha256: `sha256:${string}`;
  readonly text: string;
}

export interface InvestigativeSearchPassagesResult {
  readonly kind: "search_passages";
  readonly query: string;
  readonly retrievalMode: "hybrid-rrf" | "bm25" | "unavailable";
  readonly passages: readonly InvestigativeFollowUpPassage[];
  readonly omittedCount: number;
  readonly note?: string | undefined;
}

export interface InvestigativeConnectionPathHopSummary {
  readonly hopIndex: number;
  readonly edgeLabel: string;
  readonly direction: "out" | "in";
  readonly fromLabel: string;
  readonly fromKey: string;
  readonly toLabel: string;
  readonly toKey: string;
  readonly evidenceId?: string | undefined;
}

export interface InvestigativeConnectionPathSummary {
  readonly pathId: string;
  readonly hopCount: number;
  readonly viaShortestPath: boolean;
  readonly hops: readonly InvestigativeConnectionPathHopSummary[];
  readonly agencies: readonly string[];
  readonly hubKeys: readonly string[];
  readonly evidenceIds: readonly string[];
}

export interface InvestigativeConnectionPathsResult {
  readonly kind: "connection_paths";
  readonly paths: readonly InvestigativeConnectionPathSummary[];
  readonly passages: readonly InvestigativeFollowUpPassage[];
  readonly omittedCount: number;
  readonly note?: string | undefined;
}

export interface InvestigativeTabularCellSummary {
  readonly column: number;
  readonly header: string;
  readonly value: string;
}

export interface InvestigativeTabularRowSummary {
  readonly evidenceId: string;
  readonly contentHash: `sha256:${string}`;
  readonly sheet: string;
  readonly headerRow: number;
  readonly row: number;
  readonly passageId: string;
  readonly passageIndex?: number | undefined;
  readonly locator?: string | undefined;
  readonly agency?: string | undefined;
  readonly cells: readonly InvestigativeTabularCellSummary[];
  readonly quote: string;
}

export interface InvestigativeTabularDiffCellChange {
  readonly column: number;
  readonly header: string;
  readonly before: string;
  readonly after: string;
}

export interface InvestigativeTabularDiffSummary {
  readonly beforeEvidenceId: string;
  readonly afterEvidenceId: string;
  readonly sheet: string;
  readonly headerRow: number;
  readonly totalAdded: number;
  readonly totalRemoved: number;
  readonly totalChanged: number;
  readonly sampled: boolean;
  readonly truncated: boolean;
  readonly addedRows: readonly { readonly key: string; readonly row: number; readonly passageId: string; readonly cells: readonly InvestigativeTabularCellSummary[] }[];
  readonly removedRows: readonly { readonly key: string; readonly row: number; readonly passageId: string; readonly cells: readonly InvestigativeTabularCellSummary[] }[];
  readonly changedRows: readonly { readonly key: string; readonly beforeRow: number; readonly afterRow: number; readonly beforePassageId: string; readonly afterPassageId: string; readonly changes: readonly InvestigativeTabularDiffCellChange[] }[];
}

export interface InvestigativeTabularLookupResult {
  readonly kind: "tabular_lookup";
  readonly rows: readonly InvestigativeTabularRowSummary[];
  readonly diff?: InvestigativeTabularDiffSummary | undefined;
  readonly passages: readonly InvestigativeFollowUpPassage[];
  readonly omittedCount: number;
  readonly note?: string | undefined;
}

export type InvestigativeQueryResult =
  | InvestigativeSearchPassagesResult
  | InvestigativeConnectionPathsResult
  | InvestigativeTabularLookupResult;

export interface InvestigativeTurnEvidenceRecord {
  readonly turn: number;
  readonly rationale: string;
  readonly results: readonly InvestigativeQueryResult[];
  readonly offeredPassages: readonly InvestigativeFollowUpPassage[];
}

export type InvestigativeMultiTurnStoppedReason =
  | "final-output"
  | "turn-budget"
  | "passage-budget"
  | "byte-budget"
  | "wall-clock-budget"
  | "cancelled"
  | "invalid-envelope";

export type InvestigativeMultiTurnBudgetReason =
  | "turn-budget"
  | "passage-budget"
  | "byte-budget"
  | "wall-clock-budget";

export interface InvestigativeMultiTurnQueryTrace {
  readonly turn: number;
  readonly kind: InvestigativeQuery["kind"];
  readonly returnedCount: number;
}

export interface InvestigativeMultiTurnTelemetry {
  readonly protocolVersion: typeof INVESTIGATIVE_MULTITURN_PROTOCOL_VERSION;
  readonly enabled: boolean;
  readonly maxFollowUpTurns: number;
  readonly turnsUsed: number;
  readonly followUpTurnsUsed: number;
  readonly queriesExecuted: readonly InvestigativeMultiTurnQueryTrace[];
  readonly newPassagesOffered: number;
  readonly newEvidenceIdsDiscovered: readonly string[];
  readonly cumulativeFollowUpBytes: number;
  readonly perTurnLatencyMs: readonly number[];
  readonly stoppedReason: InvestigativeMultiTurnStoppedReason;
}

export type ParsedInvestigativeTurnEnvelope =
  | { readonly kind: "investigate"; readonly request: InvestigativeFollowUpRequest }
  | { readonly kind: "invalid-investigate"; readonly reason: string }
  | { readonly kind: "final-candidate" };

export function parseMaxFollowUpTurns(value: unknown): number {
  if (value === undefined) return 0;
  const parsed = maxFollowUpTurnsSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`maxFollowUpTurns must be an integer between 0 and ${MAX_INVESTIGATIVE_FOLLOW_UP_TURNS}.`);
  }
  return parsed.data;
}

export function isValidMaxFollowUpTurns(value: unknown): value is number {
  return maxFollowUpTurnsSchema.safeParse(value).success;
}

export function parseInvestigativeFollowUpRequest(outputText: string): ParsedInvestigativeTurnEnvelope {
  let json: unknown;
  try {
    json = JSON.parse(boundedJsonObject(outputText));
  } catch {
    return { kind: "final-candidate" };
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    return { kind: "final-candidate" };
  }
  const record = json as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, "action")) {
    return { kind: "final-candidate" };
  }
  if (record.action !== "investigate") {
    return { kind: "invalid-investigate", reason: "Unsupported investigative tool-request action." };
  }
  const parsed = investigativeFollowUpRequestSchema.safeParse(record);
  if (!parsed.success) {
    return { kind: "invalid-investigate", reason: "Investigative tool-request envelope failed strict schema validation." };
  }
  return { kind: "investigate", request: parsed.data };
}

export function assertInvestigativeFollowUpRequestSecretSafe(request: InvestigativeFollowUpRequest): void {
  assertAgentSecretSafeText(request.rationale, "investigative follow-up rationale");
  for (const query of request.queries) {
    if (query.kind === "search_passages") {
      assertAgentSecretSafeText(query.query, "search_passages query");
      if (query.agency !== undefined) assertAgentSecretSafeText(query.agency, "search_passages agency");
    } else if (query.kind === "connection_paths") {
      if (query.sourceHubKey !== undefined) assertAgentSecretSafeText(query.sourceHubKey, "connection_paths sourceHubKey");
      if (query.sourceQuery !== undefined) assertAgentSecretSafeText(query.sourceQuery, "connection_paths sourceQuery");
      if (query.targetQuery !== undefined) assertAgentSecretSafeText(query.targetQuery, "connection_paths targetQuery");
      for (const key of query.targetHubKeys ?? []) {
        assertAgentSecretSafeText(key, "connection_paths targetHubKey");
      }
    } else {
      if (query.sheet !== undefined) assertAgentSecretSafeText(query.sheet, "tabular_lookup sheet");
      if (query.columnQuery !== undefined) assertAgentSecretSafeText(query.columnQuery, "tabular_lookup columnQuery");
      if (query.valueQuery !== undefined) assertAgentSecretSafeText(query.valueQuery, "tabular_lookup valueQuery");
    }
  }
}

export function isValidFollowUpPassageShape(passage: InvestigativeFollowUpPassage): boolean {
  return (
    passage.passageId.length > 0 &&
    passage.passageId.length <= 200 &&
    evidenceIdPattern.test(passage.evidenceId) &&
    sha256Pattern.test(passage.contentHash) &&
    sha256Pattern.test(passage.textSha256) &&
    passage.text.length > 0 &&
    passage.text.length <= MAX_INVESTIGATIVE_PASSAGE_TEXT_CHARACTERS &&
    (passage.locator === undefined || (passage.locator.length <= 500 && isAgentSecretSafeText(passage.locator))) &&
    (passage.agency === undefined || (passage.agency.length <= 200 && isAgentSecretSafeText(passage.agency))) &&
    isAgentSecretSafeText(passage.passageId) &&
    isAgentSecretSafeText(passage.text) &&
    !containsCredentialShapedEvidenceText(passage.text)
  );
}

export function serializeInvestigativeTurnEvidencePack(
  record: InvestigativeTurnEvidenceRecord
): string {
  return JSON.stringify({
    turn: record.turn,
    rationale: record.rationale,
    results: record.results.map((result) => {
      if (result.kind === "search_passages") {
        return {
          kind: result.kind,
          query: result.query,
          retrievalMode: result.retrievalMode,
          omittedCount: result.omittedCount,
          ...(result.note === undefined ? {} : { note: result.note }),
          returnedPassageIds: result.passages.map((passage) => passage.passageId)
        };
      }
      if (result.kind === "connection_paths") {
        return {
          kind: result.kind,
          omittedCount: result.omittedCount,
          ...(result.note === undefined ? {} : { note: result.note }),
          paths: result.paths,
          returnedPassageIds: result.passages.map((passage) => passage.passageId)
        };
      }
      return {
        kind: result.kind,
        omittedCount: result.omittedCount,
        ...(result.note === undefined ? {} : { note: result.note }),
        rows: result.rows.map((row) => ({
          evidenceId: row.evidenceId,
          contentHash: row.contentHash,
          sheet: row.sheet,
          headerRow: row.headerRow,
          row: row.row,
          passageId: row.passageId,
          ...(row.agency === undefined ? {} : { agency: row.agency }),
          cells: row.cells
        })),
        ...(result.diff === undefined ? {} : { diff: result.diff }),
        returnedPassageIds: result.passages.map((passage) => passage.passageId)
      };
    }),
    passages: record.offeredPassages.map((passage) => ({
      passageId: passage.passageId,
      evidenceId: passage.evidenceId,
      contentHash: passage.contentHash,
      ...(passage.passageIndex === undefined ? {} : { passageIndex: passage.passageIndex }),
      ...(passage.locator === undefined ? {} : { locator: passage.locator }),
      ...(passage.agency === undefined ? {} : { agency: passage.agency }),
      textSha256: passage.textSha256,
      text: passage.text
    }))
  });
}
