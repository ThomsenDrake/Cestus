import {
  isValidContentHash,
  sha256ContentHash,
  type ContentHash,
  type ElementProvenance,
  type ReplayLogEntry,
  type ScalarPropertyValue
} from "../../helix-contrib/src/index.js";
import { containsCredentialShapedEvidenceText } from "./credential-text.js";
import type { KnowledgeCitation } from "./knowledge-contracts.js";
import { partialDateSchema } from "./knowledge-dates.js";

export const investigativeBridgeLabel = "InvestigativeBridge";
export const investigativeProjectionLabel = "InvestigativeProjection";
export const investigativeProjectionKey = "investigative:v4";
export const HELIX_IDENTIFIER_HUBS_VERSION = 3;
export const identifierHubLabel = "IdentifierHub";
export const linkedToHubEdgeLabel = "LINKED_TO_HUB";
export const identifierHubAuthorityId = "derived:identifier-hub";

export const bridgeKinds = ["person", "facility", "organization", "contract", "address", "date"] as const;
export type BridgeKind = typeof bridgeKinds[number];

export const identifierHubKinds = ["contract", "vendor", "agency", "facility", "address", "prr"] as const;
export type IdentifierHubKind = typeof identifierHubKinds[number];

export interface ExtractedIdentifierHub {
  readonly hubKind: IdentifierHubKind;
  readonly normalizedValue: string;
  readonly displayValue: string;
  readonly stableKey: string;
  readonly rawValue: string;
}

export interface TabularRowMetric {
  readonly kind: "numeric" | "date";
  readonly fieldGroup: string;
  readonly fieldLabel: string;
  readonly numericAmount?: number | undefined;
  readonly unit?: string | undefined;
  readonly isoDate?: string | undefined;
}

export type AdvisoryConflictKind = "quantitative-divergence" | "date-divergence";

export interface ConflictSeedEvidenceRef {
  readonly evidenceId: string;
  readonly documentId: string;
  readonly contentHash: ContentHash;
  readonly extractionId?: string | undefined;
  readonly sourceKind: "assertion" | "occurrence" | "tabular-row";
  readonly nodeStableKey: string;
  readonly assertionId?: string | undefined;
  readonly occurrenceId?: string | undefined;
  readonly predicate?: string | undefined;
  readonly fieldLabel?: string | undefined;
  readonly value: number | string;
  readonly unit?: string | undefined;
  readonly locator?: KnowledgeCitation["locator"] | undefined;
  readonly quote?: string | undefined;
  readonly agencyId?: string | undefined;
  readonly agency?: string | undefined;
  readonly sourceEventIds: readonly string[];
}

export interface AdvisoryConflictSeed {
  readonly seedId: string;
  readonly conflictKind: AdvisoryConflictKind;
  readonly hubKey: string;
  readonly hubKind: IdentifierHubKind;
  readonly hubDisplayValue: string;
  readonly fieldGroup: string;
  readonly unit?: string | undefined;
  readonly distinctDocumentCount: number;
  readonly distinctAgencyCount: number;
  readonly divergenceScore: number;
  readonly values: readonly (number | string)[];
  readonly evidenceRefs: readonly ConflictSeedEvidenceRef[];
}

export interface AdvisoryConflictSeedsResult {
  readonly seeds: readonly AdvisoryConflictSeed[];
  readonly totalCount: number;
  readonly omittedCount: number;
  readonly truncated: boolean;
  readonly nextCursor?: string | undefined;
}

export interface ConflictSeedRetrievalQuery {
  readonly seedId: string;
  readonly conflictKind: AdvisoryConflictKind;
  readonly targetSpecialist: "contradiction-finder" | "timeline-builder";
  readonly hubKey: string;
  readonly hubKind: IdentifierHubKind;
  readonly queryText: string;
  readonly evidenceIds: readonly string[];
  readonly distinctDocumentCount: number;
}

export interface BuildConflictSeedQueriesOptions {
  readonly maxQueries?: number | undefined;
  readonly maxQueryLength?: number | undefined;
  readonly conflictKinds?: readonly AdvisoryConflictKind[] | undefined;
}

const PLACEHOLDER_VALUE_PATTERN =
  /^(?:n\s*\/\s*a|n\.a\.?|na|none|null|nil|unknown|tbd|tba|unspecified|pending|not[\s_-]+(?:applicable|available|provided|specified|disclosed|listed|found)|available|unavailable|yes|no|y|n|true|false|link|link[\s_-]+pending|pending[\s_-]+link|click[\s_-]+here|see[\s_-]+link|view[\s_-]+link|view|download|attached|see[\s_-]+attached|on[\s_-]+file|requested|in[\s_-]+progress|coming[\s_-]+soon|blank|empty|redacted|withheld|omitted|various|multiple|other|same|ditto|[-_—–.]+)$/i;
const BARE_URL_OR_URI_PATTERN = /^(?:(?:https?|ftp):\/\/|mailto:|www\.)/i;
const EMAIL_VALUE_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CURRENCY_PREFIXED_VALUE_PATTERN = /^[$€£]/;
const FOUR_DIGIT_YEAR_PATTERN = /^\d{4}$/;
const EIN_PATTERN = /^(?:(?:ein|fein|tax[\s._-]*id)\s*[:#-]?\s*)?(\d{2})[-\s]?(\d{7})$/i;
const CODE_LIKE_PATTERN = /^[a-z]{1,8}[-_][a-z0-9][a-z0-9_-]*$/;
const HAS_DIGIT_PATTERN = /\d/;
const ADDRESS_WORD_MAP: Readonly<Record<string, string>> = Object.freeze({
  street: "st",
  avenue: "ave",
  boulevard: "blvd",
  road: "rd",
  drive: "dr",
  lane: "ln",
  court: "ct",
  place: "pl",
  parkway: "pkwy",
  highway: "hwy",
  suite: "ste",
  building: "bldg",
  apartment: "apt",
  north: "n",
  south: "s",
  east: "e",
  west: "w"
});

const CONTRACT_LABEL_PREFIX_PATTERN =
  /^(?:contract|agreement|purchase\s+order|solicitation|amendment|award|grant)\b\s*(?:(?:number|num|no|id)\b(?:\.\s*|\s*[:#=-]\s*|\s+)|#\s*[:=-]?\s*|[:#]\s*|\s+)/i;
const PRR_LABEL_PREFIX_PATTERN =
  /^(?:public\s+records?\s+request|foia\s+request|request\s+tracking|tracking)\b\s*(?:(?:number|num|no|id)\b(?:\.\s*|\s*[:#=-]\s*|\s+)|#\s*[:=-]?\s*|[:#]\s*|\s+)/i;
const VENDOR_LABEL_PREFIX_PATTERN =
  /^(?:vendor|payee|supplier)\b\s*(?:(?:number|num|no|id)\b(?:\.\s*|\s*[:#=-]\s*|\s+)|#\s*[:=-]?\s*)/i;
const FACILITY_LABEL_PREFIX_PATTERN =
  /^(?:facility|site|location)\b\s*(?:(?:number|num|no|id|code)\b(?:\.\s*|\s*[:#=-]\s*|\s+)|#\s*[:=-]?\s*)/i;

const TEXT_CONTRACT_LABELED_PATTERN =
  /\b(?:contract|agreement|purchase\s+order|solicitation|amendment)\b\s*(?:(?:number|num|no|id)\b(?:\.\s*|\s*[:#=-]\s*|\s+)|#\s*[:=-]?\s*|[:#]\s*|\s+)([A-Z0-9][A-Z0-9/_-]{2,31})\b/gi;
const TEXT_CONTRACT_PREFIXED_PATTERN =
  /(?<![A-Za-z0-9/_-])((?:CTR|CNT|CON|PO|RFP|RFQ|SOL|IGSA|MOA|MOU|AMD|AGR)[-_][A-Z0-9][A-Z0-9/_-]{1,28})(?![A-Za-z0-9/_-])/g;
const TEXT_EIN_PATTERN =
  /\b(?:EIN|FEIN|Tax[\s_-]*ID)\b\s*[:#-]?\s*(\d{2}[-\s]?\d{7})\b/gi;
const TEXT_VENDOR_LABELED_PATTERN =
  /\b(?:vendor|payee)\b\s*(?:(?:number|num|no|id)\b(?:\.\s*|\s*[:#=-]\s*|\s+)|#\s*[:=-]?\s*)([A-Z0-9][A-Z0-9_-]{2,28})\b/gi;
const TEXT_VENDOR_PREFIXED_PATTERN =
  /(?<![A-Za-z0-9/_-])((?:VND|VEN|VID|VDR)[-_][A-Z0-9][A-Z0-9_-]{1,24})(?![A-Za-z0-9/_-])/g;
const TEXT_FACILITY_LABELED_PATTERN =
  /\bfacility\b\s*(?:(?:number|num|no|id|code)\b(?:\.\s*|\s*[:#=-]\s*|\s+)|#\s*[:=-]?\s*)([A-Z0-9][A-Z0-9_-]{2,28})\b/gi;
const TEXT_FACILITY_PREFIXED_PATTERN =
  /(?<![A-Za-z0-9/_-])((?:FAC|DET|SITE)[-_][A-Z0-9][A-Z0-9_-]{1,24})(?![A-Za-z0-9/_-])/g;
const TEXT_PRR_PREFIXED_PATTERN =
  /\b((?:PRR|FOIA|ORR|CPRA|OPRA)[-\s/#]?\d{2,4}[-\s/#][A-Z0-9_-]{1,20})\b/gi;
const TEXT_PRR_LABELED_PATTERN =
  /\b(?:public\s+records?\s+request|foia\s+request|request\s+tracking)\b\s*(?:(?:number|num|no|id)\b(?:\.\s*|\s*[:#=-]\s*|\s+)|#\s*[:=-]?\s*|[:#]\s*|\s+)([A-Z0-9][A-Z0-9/_-]{2,28})\b/gi;

const CONTRACT_HEADER_PATTERN =
  /\b(?:contract|agreement|po|purchase[\s_-]*order|solicitation|rfp|rfq|amendment|award|grant|igsa|moa|mou)(?:[\s_-]*(?:number|num|no|id|code|#))?\b/i;
const VENDOR_HEADER_PATTERN =
  /\b(?:ein|fein|tax[\s_-]*id|uei|duns|vendor|contractor|payee|supplier|provider)(?:[\s_-]*(?:number|num|no|id|code|name|#))?\b/i;
const AGENCY_HEADER_PATTERN =
  /\b(?:agency|department|bureau|office|sheriff|municipality|issuing[\s_-]*agency|contracting[\s_-]*agency)(?:[\s_-]*(?:id|code|name))?\b/i;
const FACILITY_HEADER_PATTERN =
  /\b(?:facility|detention[\s_-]*center|jail|prison|site|location)(?:[\s_-]*(?:id|code|name))?\b/i;
const ADDRESS_HEADER_PATTERN =
  /\b(?:address|street[\s_-]*address|mailing[\s_-]*address|facility[\s_-]*address)\b/i;
const PRR_HEADER_PATTERN =
  /\b(?:prr|foia|public[\s_-]*records?|request[\s_-]*tracking|tracking)(?:[\s_-]*(?:number|num|no|id|code|#))?\b/i;

const RATE_HEADER_PATTERN =
  /\b(?:rate|per[\s_-]*diem|hourly|daily[\s_-]*rate|weekly[\s_-]*rate|monthly[\s_-]*rate|annual[\s_-]*rate|yearly[\s_-]*rate|unit[\s_-]*price|unit[\s_-]*cost)\b/i;
const PERIODIC_OR_UNIT_RATE_LABEL_PATTERN =
  /\b(?:daily|per[\s_-]*diem|hourly|weekly|monthly|annual|annually|yearly|per[\s_-]*(?:day|hour|hr|week|wk|month|mo|year|yr|bed|detainee|inmate|person|unit))\b/i;
const COUNT_HEADER_PATTERN = /\b(?:beds?|bed[\s_-]*count|units?|unit[\s_-]*count|capacity|headcount|count|detainees?|inmates?|population|quantity|qty)\b/i;
const AMOUNT_HEADER_PATTERN =
  /\b(?:amount|cost|fee|fees|price|payment|paid|salary|budget|total|value|spend|funding|dollar|usd|contract[\s_-]*value|expenditure)\b/i;
const DATE_HEADER_PATTERN =
  /\b(?:date|effective|expiration|expires|start[\s_-]*date|end[\s_-]*date|signed|executed|awarded[\s_-]*on|paid[\s_-]*on|invoice[\s_-]*date|service[\s_-]*date)\b/i;
const NON_IDENTIFIER_HEADER_PATTERN =
  /\b(?:status|type|kind|category|class|classification|tier|level|description|desc|notes?|comments?|remarks?|summary|title|purpose|scope|details?|reason|exemption|disposition|outcome|result|stage|phase|priority|flags?|tags?|contact|email|e-mail|phone|telephone|tel|fax|url|website|city|zip|zipcode|postal|country|region|district|officer|manager|director|coordinator|representative|owner|operator|line|item|index|row|page|version|revision|year|fy|fiscal|period|duration|term|months?|days?|weeks?|quarter|ceiling|cap|limit|balance|charges?|tax(?![\s_-]*id\b)|taxes|discount|billing|revenue|percent|percentage|pct|ratio|score|hours?|annual|annually|yearly|weekly|monthly)\b/i;
const ATTRIBUTE_GEO_HEADER_PATTERN =
  /\b(?:contract|agreement|po|purchase[\s_-]*order|solicitation|rfp|rfq|amendment|award|grant|igsa|moa|mou|vendor|contractor|payee|supplier|provider|agency|department|bureau|office|sheriff|municipality|facility|detention[\s_-]*center|jail|prison|site|location|address|prr|foia)[\s_-]+(?:state|county)\b/i;
const EXPLICIT_CONTRACT_ID_HEADER_PATTERN =
  /\b(?:contract|agreement|po|purchase[\s_-]*order|solicitation|rfp|rfq|amendment|award|grant|igsa|moa|mou)[\s_-]*(?:(?:number|num|no\.?|id|code)\b|#)/i;

const NUMERIC_CELL_PATTERN =
  /^\s*(?:(?<sign1>-)\s*)?(?<currency>[$€£]|USD\s+|EUR\s+|GBP\s+)?(?<sign2>-)?\s*(?<digits>(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(?<suffix>USD|EUR|GBP)?\s*$/i;
const ISO_DATE_STRICT_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

export function entityTypeToHubKind(entityType: string | undefined): IdentifierHubKind | undefined {
  switch (entityType?.toLowerCase()) {
    case "contract":
    case "agreement":
      return "contract";
    case "organization":
    case "vendor":
      return "vendor";
    case "agency":
      return "agency";
    case "facility":
      return "facility";
    case "address":
      return "address";
    default:
      return undefined;
  }
}

export function hubKindForPredicate(
  predicate: string,
  fallbackEntityType?: string
): IdentifierHubKind | undefined {
  const lowered = predicate.toLowerCase();
  if (/(?:prr|foia|public_records|tracking)/.test(lowered)) return "prr";
  if (/(?:contract|agreement|solicitation|po_|purchase_order|amendment|igsa|moa|mou)/.test(lowered)) return "contract";
  if (/(?:ein|fein|vendor|contractor|payee|supplier|uei|duns)/.test(lowered)) return "vendor";
  if (/(?:agency|department|bureau|sheriff)/.test(lowered)) return "agency";
  if (/(?:facility|jail|prison|detention|site)/.test(lowered)) return "facility";
  if (/(?:address|street)/.test(lowered)) return "address";
  if (lowered === "identifier") return entityTypeToHubKind(fallbackEntityType);
  return undefined;
}

function isNonIdentifierHubValue(raw: string): boolean {
  const normalized = raw.normalize("NFKC").trim();
  return (
    PLACEHOLDER_VALUE_PATTERN.test(normalized) ||
    BARE_URL_OR_URI_PATTERN.test(normalized) ||
    EMAIL_VALUE_PATTERN.test(normalized)
  );
}

function isValidContractTableCellValue(value: string): boolean {
  const normalized = value.normalize("NFKC").trim().replace(/[‐‑‒–—−]/gu, "-");
  return (
    HAS_DIGIT_PATTERN.test(normalized) &&
    !ISO_DATE_STRICT_PATTERN.test(normalized) &&
    !FOUR_DIGIT_YEAR_PATTERN.test(normalized) &&
    !CURRENCY_PREFIXED_VALUE_PATTERN.test(normalized)
  );
}

export function normalizeIdentifierHubValue(hubKind: IdentifierHubKind, raw: string): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.normalize("NFKC").trim();
  if (trimmed.length === 0 || trimmed.length > 200) return "";
  if (isNonIdentifierHubValue(trimmed)) return "";
  if (containsCredentialShapedEvidenceText(trimmed)) return "";

  const dashFolded = trimmed.replace(/[‐‑‒–—−]/gu, "-");
  switch (hubKind) {
    case "contract": {
      if (CURRENCY_PREFIXED_VALUE_PATTERN.test(dashFolded) || ISO_DATE_STRICT_PATTERN.test(dashFolded)) return "";
      const stripped = dashFolded.replace(CONTRACT_LABEL_PREFIX_PATTERN, "").trim();
      const candidate = stripped.length >= 2 && HAS_DIGIT_PATTERN.test(stripped) ? stripped : dashFolded;
      const normalized = candidate
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, "-")
        .replace(/^-+|-+$/gu, "");
      if (normalized.length < 3 || normalized.length > 160 || PLACEHOLDER_VALUE_PATTERN.test(normalized)) return "";
      return normalized;
    }
    case "prr": {
      const stripped = dashFolded.replace(PRR_LABEL_PREFIX_PATTERN, "").trim();
      const candidate = stripped.length >= 2 && HAS_DIGIT_PATTERN.test(stripped) ? stripped : dashFolded;
      const normalized = candidate
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, "-")
        .replace(/^-+|-+$/gu, "");
      if (normalized.length < 3 || normalized.length > 160 || !HAS_DIGIT_PATTERN.test(normalized)) return "";
      return normalized;
    }
    case "vendor": {
      const einMatch = EIN_PATTERN.exec(dashFolded);
      if (einMatch !== null) {
        return `ein:${einMatch[1]!}-${einMatch[2]!}`;
      }
      const strippedCode = dashFolded.replace(VENDOR_LABEL_PREFIX_PATTERN, "").trim();
      const codeCandidate = strippedCode.toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "");
      if (CODE_LIKE_PATTERN.test(codeCandidate) && HAS_DIGIT_PATTERN.test(codeCandidate)) {
        const normalized = codeCandidate.replace(/_+/gu, "-").replace(/-+/gu, "-");
        return normalized.length >= 3 && normalized.length <= 160 ? normalized : "";
      }
      const normalized = dashFolded
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .replace(/\s+/gu, " ");
      if (normalized.length < 2 || normalized.length > 160 || PLACEHOLDER_VALUE_PATTERN.test(normalized)) return "";
      return normalized;
    }
    case "agency": {
      const normalized = dashFolded
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .replace(/\s+/gu, " ");
      if (normalized.length < 2 || normalized.length > 160 || PLACEHOLDER_VALUE_PATTERN.test(normalized)) return "";
      return normalized;
    }
    case "facility": {
      const strippedCode = dashFolded.replace(FACILITY_LABEL_PREFIX_PATTERN, "").trim();
      const codeCandidate = strippedCode.toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "");
      if (CODE_LIKE_PATTERN.test(codeCandidate) && HAS_DIGIT_PATTERN.test(codeCandidate)) {
        const normalized = codeCandidate.replace(/_+/gu, "-").replace(/-+/gu, "-");
        return normalized.length >= 3 && normalized.length <= 160 ? normalized : "";
      }
      const normalized = dashFolded
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .replace(/\s+/gu, " ");
      if (normalized.length < 2 || normalized.length > 160 || PLACEHOLDER_VALUE_PATTERN.test(normalized)) return "";
      return normalized;
    }
    case "address": {
      const tokens = dashFolded
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .split(/\s+/gu)
        .filter((token) => token.length > 0)
        .map((token) => (Object.hasOwn(ADDRESS_WORD_MAP, token) ? ADDRESS_WORD_MAP[token]! : token));
      const normalized = tokens.join(" ");
      if (normalized.length < 4 || normalized.length > 160 || PLACEHOLDER_VALUE_PATTERN.test(normalized)) return "";
      return normalized;
    }
  }
}

export function canonicalHubDisplayValue(hubKind: IdentifierHubKind, normalizedValue: string): string {
  if (hubKind === "contract" || hubKind === "prr") {
    return normalizedValue.toUpperCase();
  }
  if (hubKind === "vendor" && normalizedValue.startsWith("ein:")) {
    return `EIN ${normalizedValue.slice(4)}`;
  }
  if ((hubKind === "vendor" || hubKind === "facility") && normalizedValue.includes("-") && HAS_DIGIT_PATTERN.test(normalizedValue)) {
    return normalizedValue.toUpperCase();
  }
  return normalizedValue
    .split(" ")
    .map((word) => (word.length === 0 ? "" : word[0]!.toUpperCase() + word.slice(1)))
    .join(" ");
}

export function identifierHubStableKey(hubKind: IdentifierHubKind, normalizedValue: string): string {
  return `hub:${hubKind}:${normalizedValue}`;
}

export function identifierHubNodeEntry(hubKind: IdentifierHubKind, normalizedValue: string): ReplayLogEntry {
  const stableKey = identifierHubStableKey(hubKind, normalizedValue);
  return {
    kind: "node",
    label: identifierHubLabel,
    stableKey,
    provenance: {
      sourceId: stableKey,
      authorityId: identifierHubAuthorityId,
      sourceEventId: identifierHubAuthorityId
    },
    properties: {
      hubKind,
      normalizedValue,
      displayValue: canonicalHubDisplayValue(hubKind, normalizedValue),
      derivedAdvisory: true
    }
  };
}

export function linkedToHubEdgeEntry(input: {
  readonly stableKey: string;
  readonly from: { readonly label: string; readonly stableKey: string };
  readonly hubKind: IdentifierHubKind;
  readonly normalizedValue: string;
  readonly provenance: ElementProvenance;
  readonly properties?: Readonly<Record<string, ScalarPropertyValue>> | undefined;
}): ReplayLogEntry {
  const hubKey = identifierHubStableKey(input.hubKind, input.normalizedValue);
  return {
    kind: "edge",
    edgeLabel: linkedToHubEdgeLabel,
    stableKey: input.stableKey,
    from: input.from,
    to: { label: identifierHubLabel, stableKey: hubKey },
    provenance: input.provenance,
    properties: {
      hubKind: input.hubKind,
      normalizedValue: input.normalizedValue,
      hubKey,
      derivedAdvisory: true,
      ...(input.properties ?? {})
    }
  };
}

function appendExtractedHub(
  collected: Map<string, ExtractedIdentifierHub>,
  hubKind: IdentifierHubKind,
  rawValue: string
): void {
  const normalizedValue = normalizeIdentifierHubValue(hubKind, rawValue);
  if (normalizedValue.length === 0) return;
  const stableKey = identifierHubStableKey(hubKind, normalizedValue);
  if (collected.has(stableKey)) return;
  collected.set(stableKey, {
    hubKind,
    normalizedValue,
    displayValue: canonicalHubDisplayValue(hubKind, normalizedValue),
    stableKey,
    rawValue: rawValue.trim()
  });
}

export function extractIdentifierHubsFromText(text: string): readonly ExtractedIdentifierHub[] {
  if (typeof text !== "string" || text.trim().length === 0) return [];
  if (containsCredentialShapedEvidenceText(text)) return [];
  const collected = new Map<string, ExtractedIdentifierHub>();

  for (const match of text.matchAll(TEXT_CONTRACT_PREFIXED_PATTERN)) {
    const token = match[1];
    if (token !== undefined && HAS_DIGIT_PATTERN.test(token)) {
      appendExtractedHub(collected, "contract", token);
    }
  }
  for (const match of text.matchAll(TEXT_CONTRACT_LABELED_PATTERN)) {
    const token = match[1];
    if (
      token !== undefined &&
      HAS_DIGIT_PATTERN.test(token) &&
      !ISO_DATE_STRICT_PATTERN.test(token) &&
      !FOUR_DIGIT_YEAR_PATTERN.test(token)
    ) {
      appendExtractedHub(collected, "contract", token);
    }
  }
  for (const match of text.matchAll(TEXT_EIN_PATTERN)) {
    const token = match[1];
    if (token !== undefined) {
      appendExtractedHub(collected, "vendor", token);
    }
  }
  for (const match of text.matchAll(TEXT_VENDOR_PREFIXED_PATTERN)) {
    const token = match[1];
    if (token !== undefined && HAS_DIGIT_PATTERN.test(token)) {
      appendExtractedHub(collected, "vendor", token);
    }
  }
  for (const match of text.matchAll(TEXT_VENDOR_LABELED_PATTERN)) {
    const token = match[1];
    if (token !== undefined && HAS_DIGIT_PATTERN.test(token)) {
      appendExtractedHub(collected, "vendor", token);
    }
  }
  for (const match of text.matchAll(TEXT_FACILITY_PREFIXED_PATTERN)) {
    const token = match[1];
    if (token !== undefined && HAS_DIGIT_PATTERN.test(token)) {
      appendExtractedHub(collected, "facility", token);
    }
  }
  for (const match of text.matchAll(TEXT_FACILITY_LABELED_PATTERN)) {
    const token = match[1];
    if (token !== undefined && HAS_DIGIT_PATTERN.test(token)) {
      appendExtractedHub(collected, "facility", token);
    }
  }
  for (const match of text.matchAll(TEXT_PRR_PREFIXED_PATTERN)) {
    const token = match[1];
    if (token !== undefined && HAS_DIGIT_PATTERN.test(token)) {
      appendExtractedHub(collected, "prr", token);
    }
  }
  for (const match of text.matchAll(TEXT_PRR_LABELED_PATTERN)) {
    const token = match[1];
    if (token !== undefined && HAS_DIGIT_PATTERN.test(token) && !ISO_DATE_STRICT_PATTERN.test(token)) {
      appendExtractedHub(collected, "prr", token);
    }
  }

  return [...collected.values()].sort((left, right) => left.stableKey.localeCompare(right.stableKey));
}

export function extractIdentifierHubsFromTableCells(
  cells: readonly { readonly header: string; readonly value: string }[]
): readonly ExtractedIdentifierHub[] {
  const collected = new Map<string, ExtractedIdentifierHub>();
  for (const cell of cells) {
    const header = cell.header.trim();
    const value = cell.value.trim();
    if (header.length === 0 || value.length === 0) continue;
    if (containsCredentialShapedEvidenceText(value) || containsCredentialShapedEvidenceText(header)) continue;
    if (isNonIdentifierHubValue(value)) continue;
    if (
      AMOUNT_HEADER_PATTERN.test(header) ||
      DATE_HEADER_PATTERN.test(header) ||
      RATE_HEADER_PATTERN.test(header) ||
      COUNT_HEADER_PATTERN.test(header) ||
      NON_IDENTIFIER_HEADER_PATTERN.test(header) ||
      ATTRIBUTE_GEO_HEADER_PATTERN.test(header)
    ) {
      continue;
    }

    if (PRR_HEADER_PATTERN.test(header)) {
      appendExtractedHub(collected, "prr", value);
    } else if (ADDRESS_HEADER_PATTERN.test(header)) {
      appendExtractedHub(collected, "address", value);
    } else if (EXPLICIT_CONTRACT_ID_HEADER_PATTERN.test(header)) {
      if (isValidContractTableCellValue(value)) {
        appendExtractedHub(collected, "contract", value);
      }
    } else if (
      CONTRACT_HEADER_PATTERN.test(header) &&
      !FACILITY_HEADER_PATTERN.test(header) &&
      !VENDOR_HEADER_PATTERN.test(header) &&
      !AGENCY_HEADER_PATTERN.test(header)
    ) {
      if (isValidContractTableCellValue(value)) {
        appendExtractedHub(collected, "contract", value);
      }
    } else if (FACILITY_HEADER_PATTERN.test(header)) {
      appendExtractedHub(collected, "facility", value);
    } else if (VENDOR_HEADER_PATTERN.test(header)) {
      appendExtractedHub(collected, "vendor", value);
    } else if (AGENCY_HEADER_PATTERN.test(header)) {
      appendExtractedHub(collected, "agency", value);
    }
  }
  return [...collected.values()].sort((left, right) => left.stableKey.localeCompare(right.stableKey));
}

export function quoteMentionsIdentifierHub(
  hubKind: IdentifierHubKind,
  normalizedValue: string,
  quote: string
): boolean {
  if (normalizedValue.length === 0 || typeof quote !== "string" || quote.trim().length === 0) {
    return false;
  }
  const stableKey = identifierHubStableKey(hubKind, normalizedValue);
  if (extractIdentifierHubsFromText(quote).some((item) => item.stableKey === stableKey)) {
    return true;
  }
  const foldedQuote = quote.normalize("NFKC").toLowerCase().replace(/[‐‑‒–—−]/gu, "-");
  if (hubKind === "vendor" && normalizedValue.startsWith("ein:")) {
    const digits = normalizedValue.slice(4).replace(/\D/gu, "");
    if (digits.length === 9) {
      const einPattern = new RegExp(`(?<!\\d)${digits.slice(0, 2)}[-\\s]?${digits.slice(2)}(?!\\d)`);
      if (einPattern.test(foldedQuote)) return true;
    }
    return false;
  }
  if (hubKind === "contract" || hubKind === "prr") {
    const escapedTokens = normalizedValue
      .split("-")
      .filter((token) => token.length > 0)
      .map((token) => token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
    if (escapedTokens.length === 0) return false;
    const pattern = new RegExp(
      `(?<![a-z0-9])(?<![a-z0-9][/_-])${escapedTokens.join("[\\s/_-]+")}(?![a-z0-9])(?![/_-][a-z0-9])`,
      "u"
    );
    return pattern.test(foldedQuote);
  }
  if (hubKind === "address") {
    const quoteTokens = foldedQuote
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
      .split(/\s+/gu)
      .filter((token) => token.length > 0)
      .map((token) => (Object.hasOwn(ADDRESS_WORD_MAP, token) ? ADDRESS_WORD_MAP[token]! : token))
      .join(" ");
    return ` ${quoteTokens} `.includes(` ${normalizedValue} `);
  }
  if (normalizedValue.includes("-") && HAS_DIGIT_PATTERN.test(normalizedValue)) {
    const escapedTokens = normalizedValue
      .split("-")
      .filter((token) => token.length > 0)
      .map((token) => token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
    if (escapedTokens.length === 0) return false;
    const pattern = new RegExp(
      `(?<![a-z0-9])(?<![a-z0-9][/_-])${escapedTokens.join("[\\s_-]+")}(?![a-z0-9])(?![/_-][a-z0-9])`,
      "u"
    );
    return pattern.test(foldedQuote);
  }
  const normalizedQuote = foldedQuote
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
  return ` ${normalizedQuote} `.includes(` ${normalizedValue} `);
}

function normalizeCurrencyToken(token: string | undefined): string | undefined {
  if (token === undefined) return undefined;
  const cleaned = token.trim().toLowerCase();
  if (cleaned === "$" || cleaned === "us$" || cleaned === "usd" || cleaned === "dollar" || cleaned === "dollars") {
    return "usd";
  }
  if (cleaned === "€" || cleaned === "eur" || cleaned === "euro" || cleaned === "euros") {
    return "eur";
  }
  if (cleaned === "£" || cleaned === "gbp" || cleaned === "pound" || cleaned === "pounds") {
    return "gbp";
  }
  if (/^(?:cad|aud|nzd|chf|jpy|mxn|cny|inr|sek|nok|dkk|pln|brl|zar|hkd|sgd|krw)$/.test(cleaned)) {
    return cleaned;
  }
  return undefined;
}

function extractCurrencyFromPhrase(phrase: string): string | undefined {
  if (/(?:\$|us\$|\busd\b|dollars?)/i.test(phrase)) return "usd";
  if (/(?:€|\beur\b|euros?)/i.test(phrase)) return "eur";
  if (/(?:£|\bgbp\b|pounds?)/i.test(phrase)) return "gbp";
  const isoMatch = /\b(cad|aud|nzd|chf|jpy|mxn|cny|inr|sek|nok|dkk|pln|brl|zar|hkd|sgd|krw)\b/i.exec(phrase);
  return isoMatch?.[1]?.toLowerCase();
}

export function normalizeMetricUnit(
  rawUnit?: string,
  fieldLabel?: string,
  rawCurrency?: string
): string | undefined {
  const formatComposedRate = (
    currency: string | undefined,
    denomUnit: string | undefined,
    timePeriod: string | undefined
  ): string | undefined => {
    if (denomUnit !== undefined && timePeriod !== undefined) {
      return currency === undefined ? `per_${denomUnit}/${timePeriod}` : `${currency}/${denomUnit}/${timePeriod}`;
    }
    if (timePeriod !== undefined) {
      if (currency !== undefined) return `${currency}/${timePeriod}`;
      return timePeriod === "day" ? "per_diem" : `per_${timePeriod}`;
    }
    if (denomUnit !== undefined) {
      return currency === undefined ? `per_${denomUnit}` : `${currency}/${denomUnit}`;
    }
    return undefined;
  };

  if (typeof rawUnit === "string") {
    const trimmed = rawUnit.normalize("NFKC").trim().toLowerCase();
    if (trimmed.length > 0 && !PLACEHOLDER_VALUE_PATTERN.test(trimmed)) {
      const timePeriod =
        /(?:per[\s_-]*diem|\/\s*day\b|per[\s_-]*day\b|\bdaily\b)/i.test(trimmed)
          ? "day"
          : /(?:\/\s*hr\b|\/\s*hour\b|per[\s_-]*hour\b|\bhourly\b)/i.test(trimmed)
            ? "hour"
            : /(?:\/\s*wk\b|\/\s*week\b|per[\s_-]*week\b|\bweekly\b)/i.test(trimmed)
              ? "week"
              : /(?:\/\s*mo\b|\/\s*month\b|per[\s_-]*month\b|\bmonthly\b)/i.test(trimmed)
                ? "month"
                : /(?:\/\s*yr\b|\/\s*year\b|per[\s_-]*year\b|\bannual(?:ly)?\b|\byearly\b)/i.test(trimmed)
                  ? "year"
                  : undefined;
      const denomUnit =
        /(?:\/\s*bed\b|per[\s_-]*bed\b)/i.test(trimmed)
          ? "bed"
          : /(?:\/\s*(?:detainee|inmate|person)\b|per[\s_-]*(?:detainee|inmate|person)\b)/i.test(trimmed)
            ? "person"
            : /(?:\/\s*unit\b|per[\s_-]*unit\b)/i.test(trimmed)
              ? "unit"
              : undefined;
      const currency = extractCurrencyFromPhrase(trimmed);
      const composed = formatComposedRate(currency, denomUnit, timePeriod);
      if (composed !== undefined) return composed;
      const exactCurrency = normalizeCurrencyToken(trimmed);
      if (exactCurrency !== undefined) return exactCurrency;
      if (/^(?:%|pct|percent|percentage)$/i.test(trimmed)) return "percent";
      const normalized = trimmed.replace(/[^a-z0-9/%]+/gu, "_").replace(/^_+|_+$/gu, "");
      if (normalized.length > 0) return normalized;
    }
  }

  const label = (fieldLabel ?? "").trim().toLowerCase();
  const cellCurrency = normalizeCurrencyToken(rawCurrency);
  const labelCurrency =
    /\busd\b|\(\$\)/i.test(label)
      ? "usd"
      : /\beur\b|\(€\)/i.test(label)
        ? "eur"
        : /\bgbp\b|\(£\)/i.test(label)
          ? "gbp"
          : extractCurrencyFromPhrase(label);
  const currency = cellCurrency ?? labelCurrency;

  const labelTimePeriod =
    /\b(?:daily|per[\s_-]*diem|per[\s_-]*day)\b|\/\s*day\b/i.test(label)
      ? "day"
      : /\b(?:hourly|per[\s_-]*hour)\b|\/\s*(?:hr|hour)\b/i.test(label)
        ? "hour"
        : /\b(?:weekly|per[\s_-]*week)\b|\/\s*(?:wk|week)\b/i.test(label)
          ? "week"
          : /\b(?:monthly|per[\s_-]*month)\b|\/\s*(?:mo|month)\b/i.test(label)
            ? "month"
            : /\b(?:annual|annually|yearly|per[\s_-]*year)\b|\/\s*(?:yr|year)\b/i.test(label)
              ? "year"
              : undefined;
  const labelDenomUnit =
    /\bper[\s_-]*bed\b|\/\s*bed\b/i.test(label)
      ? "bed"
      : /\bper[\s_-]*(?:detainee|inmate|person)\b|\/\s*(?:detainee|inmate|person)\b/i.test(label)
        ? "person"
        : /\bper[\s_-]*unit\b|\/\s*unit\b/i.test(label)
          ? "unit"
          : undefined;
  const hasExplicitTimeDenominator =
    /\bper[\s_-]*(?:diem|day|hour|hr|week|wk|month|mo|year|yr)\b|\/\s*(?:day|hr|hour|wk|week|mo|month|yr|year)\b/i.test(
      label
    );
  const isPeriodicCountSnapshot =
    COUNT_HEADER_PATTERN.test(label) &&
    currency === undefined &&
    !RATE_HEADER_PATTERN.test(label) &&
    labelDenomUnit === undefined &&
    !hasExplicitTimeDenominator;
  if (!isPeriodicCountSnapshot) {
    const labelComposed = formatComposedRate(currency, labelDenomUnit, labelTimePeriod);
    if (labelComposed !== undefined) return labelComposed;
  }
  if (currency !== undefined) {
    return currency;
  }
  if (/\bbeds?\b/i.test(label)) return "beds";
  if (/\bunits?\b/i.test(label)) return "units";
  if (/\b(?:detainees?|inmates?|population|headcount)\b/i.test(label)) return "people";
  return undefined;
}

export function quantitativeFieldGroupForLabel(label: string, normalizedUnit?: string): string {
  const isRateUnit =
    normalizedUnit !== undefined &&
    /(?:per_diem|per_hour|per_week|per_month|per_year|per_bed|per_person|per_unit|\/day|\/hour|\/week|\/month|\/year|\/bed|\/person|\/unit)/i.test(
      normalizedUnit
    );
  const isCountUnit =
    normalizedUnit !== undefined &&
    /^(?:beds?|units?|people|inmates?|detainees?|days?|hours?|months?|years?)$/i.test(normalizedUnit);
  if (RATE_HEADER_PATTERN.test(label) || isRateUnit) {
    return "rate";
  }
  if (COUNT_HEADER_PATTERN.test(label) || isCountUnit) {
    return "count";
  }
  if (PERIODIC_OR_UNIT_RATE_LABEL_PATTERN.test(label)) {
    return "rate";
  }
  return "amount";
}

export function dateFieldGroupForLabel(label: string): string {
  const lowered = label.toLowerCase();
  if (/(?:start|effective|begin|commence)/.test(lowered)) return "start-date";
  if (/(?:end|expir|terminat)/.test(lowered)) return "end-date";
  return "date";
}

function parseTableNumericCell(value: string): { readonly numericAmount: number; readonly rawCurrency?: string } | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;
  const match = NUMERIC_CELL_PATTERN.exec(trimmed);
  if (match?.groups === undefined) return undefined;
  const { sign1, sign2, digits, currency, suffix } = match.groups;
  if (sign1 !== undefined && sign2 !== undefined) return undefined;
  if (digits === undefined) return undefined;
  const normalized = digits.replaceAll(",", "");
  const whole = normalized.split(".")[0] ?? "";
  if (whole.length > 1 && whole.startsWith("0")) return undefined;
  const sign = sign1 !== undefined || sign2 !== undefined ? -1 : 1;
  const parsed = sign * Number(normalized);
  if (!Number.isFinite(parsed)) return undefined;
  if (
    currency !== undefined &&
    suffix !== undefined &&
    normalizeCurrencyToken(currency) !== normalizeCurrencyToken(suffix)
  ) {
    return undefined;
  }
  const rawCurrency = currency ?? suffix;
  return {
    numericAmount: Object.is(parsed, -0) ? 0 : parsed,
    ...(rawCurrency === undefined ? {} : { rawCurrency })
  };
}

function parseTableIsoDateCell(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length !== 10 || !ISO_DATE_STRICT_PATTERN.test(trimmed)) return undefined;
  return partialDateSchema.safeParse(trimmed).success ? trimmed : undefined;
}

export function extractStructuredMetricsFromTableCells(
  cells: readonly { readonly header: string; readonly value: string }[]
): readonly TabularRowMetric[] {
  const metrics: TabularRowMetric[] = [];
  for (const cell of cells) {
    const header = cell.header.trim();
    const value = cell.value.trim();
    if (header.length === 0 || value.length === 0) continue;
    if (containsCredentialShapedEvidenceText(value) || containsCredentialShapedEvidenceText(header)) continue;
    if (PLACEHOLDER_VALUE_PATTERN.test(value)) continue;

    if (DATE_HEADER_PATTERN.test(header)) {
      const isoDate = parseTableIsoDateCell(value);
      if (isoDate !== undefined) {
        metrics.push({
          kind: "date",
          fieldGroup: dateFieldGroupForLabel(header),
          fieldLabel: header,
          isoDate
        });
      }
      continue;
    }

    if (RATE_HEADER_PATTERN.test(header) || COUNT_HEADER_PATTERN.test(header) || AMOUNT_HEADER_PATTERN.test(header)) {
      const parsed = parseTableNumericCell(value);
      if (parsed !== undefined) {
        const unit = normalizeMetricUnit(undefined, header, parsed.rawCurrency);
        metrics.push({
          kind: "numeric",
          fieldGroup: quantitativeFieldGroupForLabel(header, unit),
          fieldLabel: header,
          numericAmount: parsed.numericAmount,
          ...(unit === undefined ? {} : { unit })
        });
      }
    }
  }
  return metrics;
}

export function buildConflictSeedQueries(
  seeds: readonly AdvisoryConflictSeed[],
  options: BuildConflictSeedQueriesOptions = {}
): readonly ConflictSeedRetrievalQuery[] {
  const maxQueries = options.maxQueries ?? 12;
  const maxQueryLength = options.maxQueryLength ?? 160;
  if (!Number.isSafeInteger(maxQueries) || maxQueries < 0) {
    throw new Error("maxQueries must be a non-negative safe integer.");
  }
  if (!Number.isSafeInteger(maxQueryLength) || maxQueryLength < 16 || maxQueryLength > 500) {
    throw new Error("maxQueryLength must be a safe integer between 16 and 500.");
  }
  const kindFilter = options.conflictKinds === undefined ? undefined : new Set(options.conflictKinds);
  const queries: ConflictSeedRetrievalQuery[] = [];
  const seen = new Set<string>();

  for (const seed of seeds) {
    if (queries.length >= maxQueries) break;
    if (kindFilter !== undefined && !kindFilter.has(seed.conflictKind)) continue;
    const targetSpecialist =
      seed.conflictKind === "date-divergence" ? "timeline-builder" : "contradiction-finder";
    const valueTokens = seed.values
      .slice(0, 4)
      .map((value) => (typeof value === "number" ? String(value) : value.trim()))
      .filter((token) => token.length > 0);
    const fieldCue = seed.fieldGroup.replace(/-/gu, " ");
    const parts = [seed.hubDisplayValue.trim(), fieldCue, ...valueTokens].filter((part) => part.length > 0);
    let queryText = parts.join(" ").replace(/\s+/gu, " ").trim();
    if (queryText.length > maxQueryLength) {
      queryText = queryText.slice(0, maxQueryLength).trim();
    }
    if (queryText.length === 0 || containsCredentialShapedEvidenceText(queryText)) continue;
    const dedupeKey = `${targetSpecialist}\0${queryText.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const evidenceIds = [...new Set(seed.evidenceRefs.map((ref) => ref.evidenceId))].sort((a, b) => a.localeCompare(b));
    queries.push(
      Object.freeze({
        seedId: seed.seedId,
        conflictKind: seed.conflictKind,
        targetSpecialist,
        hubKey: seed.hubKey,
        hubKind: seed.hubKind,
        queryText,
        evidenceIds: Object.freeze(evidenceIds),
        distinctDocumentCount: seed.distinctDocumentCount
      })
    );
  }
  return Object.freeze(queries);
}

export function mentionBridgeKind(entityType: string | undefined): Exclude<BridgeKind, "date"> | undefined {
  switch (entityType) {
    case "person": case "facility": case "organization": case "contract": case "address": return entityType;
    case "agency": return "organization";
    case "agreement": return "contract";
    default: return undefined;
  }
}

export function normalizeBridgeValue(kind: BridgeKind, value: string): string {
  const folded = value.normalize("NFKC").toLowerCase();
  return (kind === "contract" || kind === "date"
    ? folded.replace(/[‐‑‒–—−]/gu, "-")
    : folded.replace(/[^\p{L}\p{N}]+/gu, " ")).trim().replace(/\s+/gu, " ");
}

export function quoteNamesBridge(kind: Exclude<BridgeKind, "date">, value: string, quote: string): boolean {
  const normalized = normalizeBridgeValue(kind, value);
  const surface = normalizeBridgeValue(kind, quote);
  if (!normalized) return false;
  if (kind !== "contract") return ` ${surface} `.includes(` ${normalized} `);
  for (let i = surface.indexOf(normalized); i >= 0; i = surface.indexOf(normalized, i + 1)) {
    if (!/[\p{L}\p{N}-]$/u.test(surface.slice(0, i)) &&
        !/^[\p{L}\p{N}-]/u.test(surface.slice(i + normalized.length))) return true;
  }
  return false;
}

export function bridgeEntry(input: {
  kind: BridgeKind; value: string; assertionId: string; authorityId: string;
  citation: KnowledgeCitation; citationIndex: number; role: string;
}): ReplayLogEntry {
  const { kind, value, assertionId, authorityId, citation, citationIndex, role } = input;
  const { sourceContentHash } = citation;
  if (!isValidContentHash(sourceContentHash)) throw new Error("Invalid bridge citation hash.");
  return {
    kind: "node",
    label: investigativeBridgeLabel,
    stableKey: `bridge:${authorityId}:${role}:${citationIndex}`,
    provenance: {
      sourceId: citation.evidenceId, contentHash: sourceContentHash,
      authorityId, locator: JSON.stringify(citation.locator)
    },
    properties: {
      kind, role, normalizedValue: normalizeBridgeValue(kind, value), assertionId, citationIndex,
      evidenceId: citation.evidenceId, quoteHash: sha256ContentHash(citation.quote)
    }
  };
}
