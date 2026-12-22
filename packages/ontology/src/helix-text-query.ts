import {
  HELIX_TEXT_SEARCH_LIMIT,
  helixTextQueryTokens,
  readNodesByLabel,
  readNodesContainingAny,
  searchNodeTextIndex,
  type HelixReadClient,
  type RankedTextHit,
  type RankedTextNode,
  type ScalarPropertyValue,
  type StoredHelixNode
} from "../../helix-contrib/src/index.js";

export interface HelixPassageHit {
  readonly passageId: string;
  readonly locator: string | null;
  readonly snippet: string;
  readonly documentId: string | null;
  readonly evidenceId: string | null;
  readonly contentHash: string | null;
  readonly sourceCollectionId: string | null;
  readonly agencyName: string | null;
  readonly producerAgencyId?: string;
  readonly score?: number;
}

export interface HelixPassageAgencyCount {
  readonly agencyName: string | null;
  readonly sourceCollectionId: string | null;
  readonly hitCount: number;
}

export interface HelixPassageQuerySummary {
  readonly hitCount: number;
  readonly agencyCount: number;
  readonly spansMinAgencies: boolean | null;
  readonly hitsByAgency: readonly HelixPassageAgencyCount[];
  readonly truncated?: true;
}

export interface HelixPassageQueryResult {
  readonly databaseName: string;
  readonly terms: readonly string[];
  readonly agency: string | null;
  readonly minAgencies: number | null;
  readonly summary: HelixPassageQuerySummary;
  readonly hits: readonly HelixPassageHit[];
  readonly retrieval?: "bm25";
}

export interface HelixQueryReport {
  readonly ok: true;
  readonly stale?: true;
  readonly endpoint: string;
  readonly database: string;
  readonly terms: readonly string[];
  readonly agency: string | null;
  readonly minAgencies: number | null;
  readonly summary: HelixPassageQuerySummary;
  readonly hits: readonly HelixPassageHit[];
  readonly retrieval?: "bm25";
}

export interface HelixPassageQueryInput {
  readonly databaseName: string;
  readonly terms: readonly string[];
  readonly agency?: string;
  readonly minAgencies?: number;
}

export interface HelixBm25PassageQueryInput {
  readonly databaseName: string;
  readonly query: string;
  readonly k?: number;
  readonly agency?: string;
  readonly minAgencies?: number;
}

const PASSAGE_BM25_PROPERTIES = ["locator", "evidenceId", "sourceId", "contentHash", "extractionId"] as const;

const SNIPPET_CONTEXT = 80;

export async function queryHelixPassages(
  client: HelixReadClient,
  input: HelixPassageQueryInput
): Promise<HelixPassageQueryResult> {
  if (input.databaseName.trim().length === 0) {
    throw new Error("databaseName must be a non-empty string.");
  }
  if (input.terms.length === 0 || input.terms.some((term) => term.length === 0)) {
    throw new Error("At least one non-empty --contains term is required.");
  }
  if (input.agency !== undefined && input.agency.trim().length === 0) {
    throw new Error("agency filter must be a non-empty string.");
  }
  if (
    input.minAgencies !== undefined &&
    (!Number.isSafeInteger(input.minAgencies) || input.minAgencies < 1)
  ) {
    throw new Error("minAgencies must be an integer greater than or equal to 1.");
  }

  const [passages, documents, agencies] = await Promise.all([
    readNodesContainingAny(client, {
      label: "Passage",
      databaseName: input.databaseName,
      property: "text",
      terms: input.terms,
      binding: "passages"
    }),
    readNodesByLabel(client, input.databaseName, "Document"),
    readNodesByLabel(client, input.databaseName, "Agency")
  ]);

  const hits = shapePassageHits(
    passages.map((node) => ({ node })),
    documents,
    agencies,
    await readEvidenceProducers(client, input.databaseName, agencies),
    input.terms,
    input.agency,
    true
  );
  sortContainsHits(hits);
  return freezePassageResult(input.databaseName, input.terms, input.agency, input.minAgencies, hits);
}

export async function queryHelixPassagesByBm25(
  client: HelixReadClient,
  input: HelixBm25PassageQueryInput
): Promise<HelixPassageQueryResult> {
  if (input.databaseName.trim().length === 0) {
    throw new Error("databaseName must be a non-empty string.");
  }
  if (input.query.trim().length === 0) {
    throw new Error("BM25 query must be a non-empty string.");
  }
  if (input.agency !== undefined && input.agency.trim().length === 0) {
    throw new Error("agency filter must be a non-empty string.");
  }
  if (
    input.minAgencies !== undefined &&
    (!Number.isSafeInteger(input.minAgencies) || input.minAgencies < 1)
  ) {
    throw new Error("minAgencies must be an integer greater than or equal to 1.");
  }
  const requestedK = input.k ?? HELIX_TEXT_SEARCH_LIMIT;
  const extractions = await readHelixExtractionRecords(client, input.databaseName);
  const latestByEvidence = new Map<string, string>();
  for (const extraction of extractions) {
    if (extraction.extractionStatus !== "parse-failed" && extraction.extractionId !== null) {
      latestByEvidence.set(extraction.evidenceId, extraction.extractionId);
    }
  }
  const staleCount = Math.max(0, extractions.length - latestByEvidence.size);
  const validK = Number.isSafeInteger(requestedK) && requestedK >= 1 && requestedK <= HELIX_TEXT_SEARCH_LIMIT;
  const oversampledK = !validK || extractions.length === 0 || staleCount === 0
    ? requestedK
    : Math.min(
      HELIX_TEXT_SEARCH_LIMIT,
      Math.max(
        requestedK * Math.ceil((extractions.length + 1) / Math.max(1, latestByEvidence.size)),
        requestedK + staleCount * 4
      )
    );
  const runSearch = (searchK: number) => searchNodeTextIndex(client, {
    label: "Passage",
    property: "text",
    tenantValue: input.databaseName,
    queryText: input.query,
    k: searchK,
    binding: "passages",
    properties: PASSAGE_BM25_PROPERTIES
  });
  const filterRanked = (rows: readonly RankedTextHit[]) => {
    const kept = rows.filter((hit) => {
      if (hit.node.databaseName !== input.databaseName) return false;
      if (extractions.length === 0) return true;
      const evidenceId = stringProp(hit.node.properties.evidenceId) ?? stringProp(hit.node.properties.sourceId);
      const extractionId = stringProp(hit.node.properties.extractionId);
      return evidenceId !== undefined && extractionId !== undefined && latestByEvidence.get(evidenceId) === extractionId;
    });
    kept.sort((left, right) => right.score - left.score || left.node.stableKey.localeCompare(right.node.stableKey));
    return kept;
  };
  const [initialRanked, documents, agencies] = await Promise.all([
    runSearch(oversampledK),
    readNodesByLabel(client, input.databaseName, "Document"),
    readNodesByLabel(client, input.databaseName, "Agency")
  ]);
  let ranked = initialRanked;
  let finalK = oversampledK;
  let filtered = filterRanked(ranked);
  if (
    extractions.length > 0 &&
    latestByEvidence.size > 0 &&
    filtered.length <= requestedK &&
    ranked.length >= oversampledK &&
    oversampledK < HELIX_TEXT_SEARCH_LIMIT
  ) {
    finalK = HELIX_TEXT_SEARCH_LIMIT;
    ranked = await runSearch(finalK);
    filtered = filterRanked(ranked);
  }
  const truncated = filtered.length > requestedK || ranked.length >= finalK;
  const topRanked = filtered.slice(0, requestedK);
  const snippetTerms = helixTextQueryTokens(input.query);
  const hits = shapePassageHits(
    topRanked.map((hit) => ({ node: hit.node, score: hit.score })),
    documents,
    agencies,
    await readEvidenceProducers(client, input.databaseName, agencies),
    snippetTerms.length > 0 ? snippetTerms : [input.query],
    input.agency,
    false
  );
  hits.sort(
    (left, right) =>
      (right.score ?? 0) - (left.score ?? 0) ||
      compareNullable(left.agencyName, right.agencyName) ||
      compareNullable(left.sourceCollectionId, right.sourceCollectionId) ||
      compareNullable(left.documentId, right.documentId) ||
      left.passageId.localeCompare(right.passageId) ||
      compareNullable(left.locator, right.locator)
  );
  return freezePassageResult(
    input.databaseName,
    [input.query],
    input.agency,
    input.minAgencies,
    hits,
    "bm25",
    truncated
  );
}

export function toHelixQueryReport(
  result: HelixPassageQueryResult,
  endpoint: string,
  stale = false
): HelixQueryReport {
  return Object.freeze({
    ok: true,
    ...(stale ? { stale: true as const } : {}),
    endpoint,
    database: result.databaseName,
    terms: result.terms,
    agency: result.agency,
    minAgencies: result.minAgencies,
    summary: result.summary,
    hits: result.hits,
    ...(result.retrieval === undefined ? {} : { retrieval: result.retrieval })
  });
}

function readEvidenceProducers(client: HelixReadClient, databaseName: string, agencies: readonly StoredHelixNode[]) {
  return agencies.some(agency => typeof agency.properties.producerAgencyId === "string")
    ? readNodesByLabel(client, databaseName, "EvidenceProducer")
    : [];
}

function shapePassageHits(
  passages: readonly { readonly node: StoredHelixNode | RankedTextNode; readonly score?: number }[],
  documents: readonly StoredHelixNode[],
  agencies: readonly StoredHelixNode[],
  producers: readonly StoredHelixNode[],
  terms: readonly string[],
  agencyFilter: string | undefined,
  matchCase: boolean
): HelixPassageHit[] {
  const documentsByEvidence = indexDocuments(documents);
  const agenciesBySource = indexAgencies(agencies);
  const producersByEvidence = new Map<string, StoredHelixNode[]>();
  for (const producer of producers) {
    const evidenceId = stringProp(producer.properties.evidenceId);
    if (evidenceId === undefined || producer.properties.sourceId !== evidenceId) continue;
    const entries = producersByEvidence.get(evidenceId) ?? [];
    entries.push(producer);
    producersByEvidence.set(evidenceId, entries);
  }
  const hits: HelixPassageHit[] = [];
  for (const passage of passages) {
    const node = passage.node;
    const passageId = node.stableKey.length > 0 ? node.stableKey : (node.engineId ?? "");
    if (passageId.length === 0) {
      continue;
    }
    const evidenceId = stringProp(node.properties.evidenceId) ?? stringProp(node.properties.sourceId) ?? null;
    const document = evidenceId === null ? undefined : documentsByEvidence.get(evidenceId);
    let sourceCollectionId =
      document === undefined ? null : (stringProp(document.properties.sourceCollectionId) ?? null);
    let producerAgencyId = document === undefined ? undefined : stringProp(document.properties.producerAgencyId);
    let agency = producerAgencyId !== undefined ? agenciesBySource.get(`producer:${producerAgencyId}`) :
      sourceCollectionId === null ? undefined : agenciesBySource.get(`legacy:${sourceCollectionId}`);
    const matchesPrimary = agencyFilter !== undefined && agencyMatches({
      sourceCollectionId, agencyName: stringProp(agency?.properties.name) ?? null,
      ...(producerAgencyId === undefined ? {} : { producerAgencyId })
    }, agencyFilter);
    if (document && evidenceId !== null && (agencyFilter === undefined ? agency === undefined : !matchesPrimary)) {
      const attributions = (producersByEvidence.get(evidenceId) ?? [])
        .filter(producer => producer.properties._db === document.databaseName &&
          producer.properties.contentHash === document.properties.contentHash)
        .sort((a, b) => a.stableKey.localeCompare(b.stableKey));
      for (const attribution of attributions) {
        const id = stringProp(attribution.properties.producerAgencyId);
        const collection = stringProp(attribution.properties.sourceCollectionId);
        const candidate = id === undefined ? undefined : agenciesBySource.get(`producer:${id}`);
        if (id === undefined || candidate === undefined || collection === undefined ||
            (agencyFilter !== undefined && !agencyMatches({
              producerAgencyId: id, sourceCollectionId: collection, agencyName: stringProp(candidate.properties.name) ?? null
            }, agencyFilter))) continue;
        producerAgencyId = id;
        sourceCollectionId = collection;
        agency = candidate;
        break;
      }
    }
    // Agency.name is the producing-agency label. The document's ingest-time label snapshot is not read.
    const agencyName = agency === undefined ? null : (stringProp(agency.properties.name) ?? null);
    const contentHash =
      (document === undefined ? undefined : stringProp(document.properties.contentHash)) ??
      stringProp(node.properties.contentHash) ??
      null;
    const hit: HelixPassageHit = {
      passageId,
      locator: stringProp(node.properties.locator) ?? null,
      snippet: passageSnippet(stringProp(node.properties.text) ?? "", terms, matchCase),
      documentId: document === undefined || document.stableKey.length === 0 ? null : document.stableKey,
      evidenceId,
      contentHash,
      sourceCollectionId,
      agencyName,
      ...(agency === undefined || producerAgencyId === undefined ? {} : { producerAgencyId }),
      ...(passage.score === undefined ? {} : { score: passage.score })
    };
    if (agencyFilter !== undefined && !agencyMatches(hit, agencyFilter)) {
      continue;
    }
    hits.push(hit);
  }
  return hits;
}

function sortContainsHits(hits: HelixPassageHit[]): void {
  hits.sort(
    (left, right) =>
      compareNullable(left.agencyName, right.agencyName) ||
      compareNullable(left.sourceCollectionId, right.sourceCollectionId) ||
      compareNullable(left.documentId, right.documentId) ||
      left.passageId.localeCompare(right.passageId) ||
      compareNullable(left.locator, right.locator)
  );
}

export interface HelixPassageText {
  readonly passageId: string;
  readonly text: string;
  readonly locator: string | null;
  readonly evidenceId: string | null;
  readonly contentHash: string | null;
  readonly extractionId: string | null;
  readonly spanHash: string | null;
}

export interface HelixExtractionRecordView {
  readonly evidenceId: string;
  readonly extractionId: string | null;
  readonly extractionStatus: string | null;
  readonly unextracted: boolean;
  readonly ordinal: number;
}

/** Stored passage text. Claim checks use this, not {@link HelixPassageHit.snippet}. */
export async function readHelixPassageTexts(
  client: HelixReadClient,
  databaseName: string
): Promise<readonly HelixPassageText[]> {
  if (databaseName.trim().length === 0) {
    throw new Error("databaseName must be a non-empty string.");
  }
  const passages = await readNodesByLabel(client, databaseName, "Passage");
  const records: HelixPassageText[] = [];
  for (const passage of passages) {
    const passageId = passage.stableKey.length > 0 ? passage.stableKey : (passage.engineId ?? "");
    const text = stringProp(passage.properties.text);
    if (passageId.length === 0 || text === undefined) {
      continue;
    }
    records.push({
      passageId,
      text,
      locator: stringProp(passage.properties.locator) ?? null,
      evidenceId: stringProp(passage.properties.evidenceId) ?? stringProp(passage.properties.sourceId) ?? null,
      contentHash: stringProp(passage.properties.contentHash) ?? null,
      extractionId: stringProp(passage.properties.extractionId) ?? null,
      spanHash: stringProp(passage.properties.spanHash) ?? null
    });
  }
  records.sort(
    (left, right) => left.passageId.localeCompare(right.passageId) || compareNullable(left.locator, right.locator)
  );
  return Object.freeze(records.map((record) => Object.freeze(record)));
}

export async function readHelixExtractionRecords(
  client: HelixReadClient,
  databaseName: string
): Promise<readonly HelixExtractionRecordView[]> {
  if (databaseName.trim().length === 0) {
    throw new Error("databaseName must be a non-empty string.");
  }
  const nodes = await readNodesByLabel(client, databaseName, "ExtractionRecord");
  const records: HelixExtractionRecordView[] = [];
  for (const node of nodes) {
    const evidenceId = stringProp(node.properties.evidenceId);
    if (evidenceId === undefined) {
      continue;
    }
    const unextracted = node.properties.unextracted;
    const ordinal = node.properties.ordinal;
    records.push({
      evidenceId,
      extractionId: stringProp(node.properties.extractionId) ?? null,
      extractionStatus: stringProp(node.properties.extractionStatus) ?? null,
      unextracted: unextracted === true,
      ordinal: typeof ordinal === "number" && Number.isFinite(ordinal) ? ordinal : 0
    });
  }
  records.sort(
    (left, right) =>
      left.evidenceId.localeCompare(right.evidenceId) ||
      left.ordinal - right.ordinal ||
      compareNullable(left.extractionId, right.extractionId)
  );
  return Object.freeze(records.map((record) => Object.freeze(record)));
}

function freezePassageResult(
  databaseName: string,
  terms: readonly string[],
  agency: string | undefined,
  minAgenciesInput: number | undefined,
  hits: readonly HelixPassageHit[],
  retrieval?: "bm25",
  truncated = false
): HelixPassageQueryResult {
  const minAgencies = minAgenciesInput ?? null;
  const summary = summarize(hits, truncated ? null : minAgencies);
  return Object.freeze({
    databaseName,
    terms: Object.freeze([...terms]),
    agency: agency ?? null,
    minAgencies,
    summary: truncated ? Object.freeze({ ...summary, spansMinAgencies: null, truncated: true as const }) : summary,
    hits: Object.freeze(hits.map((hit) => Object.freeze(hit))),
    ...(retrieval === undefined ? {} : { retrieval })
  });
}

function indexDocuments(nodes: readonly StoredHelixNode[]): Map<string, StoredHelixNode> {
  const byEvidence = new Map<string, StoredHelixNode>();
  for (const document of nodes) {
    const evidenceId = stringProp(document.properties.evidenceId) ?? stringProp(document.properties.sourceId);
    if (evidenceId === undefined) {
      continue;
    }
    const existing = byEvidence.get(evidenceId);
    if (existing === undefined || (document.stableKey === `doc:${evidenceId}` && existing.stableKey !== `doc:${evidenceId}`)) {
      byEvidence.set(evidenceId, document);
    }
  }
  return byEvidence;
}

function indexAgencies(nodes: readonly StoredHelixNode[]): Map<string, StoredHelixNode> {
  const bySource = new Map<string, StoredHelixNode>();
  for (const agency of nodes) {
    const producerAgencyId = stringProp(agency.properties.producerAgencyId);
    const sourceCollectionId = stringProp(agency.properties.sourceCollectionId);
    const key = producerAgencyId !== undefined ? `producer:${producerAgencyId}` :
      agency.properties.role !== "producer" && sourceCollectionId !== undefined ? `legacy:${sourceCollectionId}` : undefined;
    if (key === undefined) {
      continue;
    }
    const existing = bySource.get(key);
    if (existing === undefined || labelRevision(agency) >= labelRevision(existing)) {
      bySource.set(key, agency);
    }
  }
  return bySource;
}

function labelRevision(node: StoredHelixNode): number {
  const value = node.properties.labelRevision;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function summarize(hits: readonly HelixPassageHit[], minAgencies: number | null): HelixPassageQuerySummary {
  const buckets = new Map<string, { agencyName: string | null; sourceCollectionId: string | null; hitCount: number }>();
  for (const hit of hits) {
    const key = hit.producerAgencyId !== undefined ? `producer:${hit.producerAgencyId}` :
      hit.agencyName === null ? "unknown" : `historical:${hit.sourceCollectionId ?? hit.agencyName}`;
    const existing = buckets.get(key);
    if (existing === undefined) {
      buckets.set(key, {
        agencyName: hit.agencyName,
        sourceCollectionId: hit.agencyName === null ? null : hit.sourceCollectionId,
        hitCount: 1
      });
    } else {
      existing.hitCount += 1;
      if (hit.producerAgencyId !== undefined && existing.sourceCollectionId !== hit.sourceCollectionId) {
        existing.sourceCollectionId = null;
      }
      if (existing.agencyName === null && hit.agencyName !== null) {
        existing.agencyName = hit.agencyName;
      }
    }
  }
  const hitsByAgency = [...buckets.values()]
    .map((row) => Object.freeze({ ...row }))
    .sort(
      (left, right) =>
        compareNullable(left.agencyName, right.agencyName) ||
        compareNullable(left.sourceCollectionId, right.sourceCollectionId)
    );
  const agencyCount = hitsByAgency.filter((row) => row.agencyName !== null).length;
  return Object.freeze({
    hitCount: hits.length,
    agencyCount,
    spansMinAgencies: minAgencies === null ? null : agencyCount >= minAgencies,
    hitsByAgency: Object.freeze(hitsByAgency)
  });
}

function agencyMatches(hit: Pick<HelixPassageHit, "sourceCollectionId" | "agencyName" | "producerAgencyId">, filter: string): boolean {
  if (hit.sourceCollectionId === filter || hit.producerAgencyId === filter) {
    return true;
  }
  if (hit.agencyName === null) {
    return false;
  }
  return hit.agencyName.localeCompare(filter, "en", { sensitivity: "accent" }) === 0;
}

function passageSnippet(text: string, terms: readonly string[], matchCase: boolean): string {
  let matchAt = -1;
  let matchLength = 0;
  const haystack = matchCase ? text : text.toLowerCase();
  for (const term of terms) {
    const needle = matchCase ? term : term.toLowerCase();
    if (needle.length === 0) {
      continue;
    }
    const found = haystack.indexOf(needle);
    if (found !== -1 && (matchAt === -1 || found < matchAt)) {
      matchAt = found;
      matchLength = term.length;
    }
  }
  const start = matchAt === -1 ? 0 : Math.max(0, matchAt - SNIPPET_CONTEXT);
  const end =
    matchAt === -1
      ? Math.min(text.length, SNIPPET_CONTEXT * 2)
      : Math.min(text.length, matchAt + matchLength + SNIPPET_CONTEXT);
  const window = text.slice(start, end).replace(/\s+/g, " ").trim();
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return `${prefix}${window}${suffix}`;
}

function stringProp(value: ScalarPropertyValue | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function compareNullable(left: string | null, right: string | null): number {
  if (left === right) {
    return 0;
  }
  if (left === null) {
    return 1;
  }
  if (right === null) {
    return -1;
  }
  return left.localeCompare(right);
}
