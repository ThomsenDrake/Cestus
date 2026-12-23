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
export const HELIX_IDENTIFIER_HUBS_VERSION = 1;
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

const PLACEHOLDER_VALUE_PATTERN = /^(?:n\s*\/\s*a|na|none|null|unknown|tbd|unspecified|pending|-+)$/i;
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
  /\b((?:CTR|CNT|CON|PO|RFP|RFQ|SOL|IGSA|MOA|MOU|AMD|AGR)[-_][A-Z0-9][A-Z0-9_-]{1,28})\b/g;
const TEXT_EIN_PATTERN =
  /\b(?:EIN|FEIN|Tax\s*ID)\b\s*[:#-]?\s*(\d{2}[-\s]?\d{7})\b/gi;
const TEXT_VENDOR_LABELED_PATTERN =
  /\b(?:vendor|payee)\b\s*(?:(?:number|num|no|id)\b(?:\.\s*|\s*[:#=-]\s*|\s+)|#\s*[:=-]?\s*)([A-Z0-9][A-Z0-9_-]{2,28})\b/gi;
const TEXT_VENDOR_PREFIXED_PATTERN =
  /\b((?:VND|VEN|VID|VDR)[-_][A-Z0-9][A-Z0-9_-]{1,24})\b/g;
const TEXT_FACILITY_LABELED_PATTERN =
  /\bfacility\b\s*(?:(?:number|num|no|id|code)\b(?:\.\s*|\s*[:#=-]\s*|\s+)|#\s*[:=-]?\s*)([A-Z0-9][A-Z0-9_-]{2,28})\b/gi;
const TEXT_FACILITY_PREFIXED_PATTERN =
  /\b((?:FAC|DET|SITE)[-_][A-Z0-9][A-Z0-9_-]{1,24})\b/g;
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

const RATE_HEADER_PATTERN = /\b(?:rate|per[\s_-]*diem|hourly|daily[\s_-]*rate|unit[\s_-]*price|unit[\s_-]*cost)\b/i;
const COUNT_HEADER_PATTERN = /\b(?:beds?|bed[\s_-]*count|units?|unit[\s_-]*count|capacity|headcount|count|detainees?|inmates?|population|quantity|qty)\b/i;
const AMOUNT_HEADER_PATTERN =
  /\b(?:amount|cost|fee|fees|price|payment|paid|salary|budget|total|value|spend|funding|dollar|usd|contract[\s_-]*value|expenditure)\b/i;
const DATE_HEADER_PATTERN =
  /\b(?:date|effective|expiration|expires|start[\s_-]*date|end[\s_-]*date|signed|executed|awarded[\s_-]*on|paid[\s_-]*on|invoice[\s_-]*date|service[\s_-]*date)\b/i;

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

export function normalizeIdentifierHubValue(hubKind: IdentifierHubKind, raw: string): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.normalize("NFKC").trim();
  if (trimmed.length === 0 || trimmed.length > 200) return "";
  if (PLACEHOLDER_VALUE_PATTERN.test(trimmed)) return "";
  if (containsCredentialShapedEvidenceText(trimmed)) return "";

  const dashFolded = trimmed.replace(/[‐‑‒–—−]/gu, "-");
  switch (hubKind) {
    case "contract": {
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
    if (token !== undefined && HAS_DIGIT_PATTERN.test(token) && !ISO_DATE_STRICT_PATTERN.test(token)) {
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
    if (PLACEHOLDER_VALUE_PATTERN.test(value)) continue;
    if (
      AMOUNT_HEADER_PATTERN.test(header) ||
      DATE_HEADER_PATTERN.test(header) ||
      RATE_HEADER_PATTERN.test(header) ||
      COUNT_HEADER_PATTERN.test(header)
    ) {
      continue;
    }

    if (PRR_HEADER_PATTERN.test(header)) {
      appendExtractedHub(collected, "prr", value);
    } else if (CONTRACT_HEADER_PATTERN.test(header)) {
      appendExtractedHub(collected, "contract", value);
    } else if (ADDRESS_HEADER_PATTERN.test(header)) {
      appendExtractedHub(collected, "address", value);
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

export function normalizeMetricUnit(
  rawUnit?: string,
  fieldLabel?: string,
  rawCurrency?: string
): string | undefined {
  const currencyFromToken = (token: string | undefined): string | undefined => {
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
    return undefined;
  };

  if (typeof rawUnit === "string") {
    const trimmed = rawUnit.normalize("NFKC").trim().toLowerCase();
    if (trimmed.length > 0 && !PLACEHOLDER_VALUE_PATTERN.test(trimmed)) {
      const hasDaily = /(?:per[\s_-]*diem|\/\s*day|per[\s_-]*day|daily)/i.test(trimmed);
      const hasHourly = /(?:\/\s*hr\b|\/\s*hour|per[\s_-]*hour|hourly)/i.test(trimmed);
      const hasMonthly = /(?:\/\s*mo\b|\/\s*month|per[\s_-]*month|monthly)/i.test(trimmed);
      const currency =
        /(?:\$|us\$|\busd\b|dollars?)/i.test(trimmed)
          ? "usd"
          : /(?:€|\beur\b|euros?)/i.test(trimmed)
            ? "eur"
            : /(?:£|\bgbp\b|pounds?)/i.test(trimmed)
              ? "gbp"
              : undefined;
      if (hasDaily) return currency === undefined ? "per_diem" : `${currency}/day`;
      if (hasHourly) return currency === undefined ? "per_hour" : `${currency}/hour`;
      if (hasMonthly) return currency === undefined ? "per_month" : `${currency}/month`;
      const exactCurrency = currencyFromToken(trimmed);
      if (exactCurrency !== undefined) return exactCurrency;
      if (/^(?:%|pct|percent|percentage)$/i.test(trimmed)) return "percent";
      const normalized = trimmed.replace(/[^a-z0-9/%]+/gu, "_").replace(/^_+|_+$/gu, "");
      if (normalized.length > 0) return normalized;
    }
  }

  const label = (fieldLabel ?? "").trim().toLowerCase();
  const cellCurrency = currencyFromToken(rawCurrency);
  const labelCurrency =
    /\busd\b|\(\$\)/i.test(label)
      ? "usd"
      : /\beur\b|\(€\)/i.test(label)
        ? "eur"
        : /\bgbp\b|\(£\)/i.test(label)
          ? "gbp"
          : undefined;
  const currency = cellCurrency ?? labelCurrency;

  if (/\b(?:daily|per[\s_-]*diem)\b/i.test(label)) {
    return currency === undefined ? "per_diem" : `${currency}/day`;
  }
  if (/\bhourly\b/i.test(label)) {
    return currency === undefined ? "per_hour" : `${currency}/hour`;
  }
  if (/\bmonthly\b/i.test(label)) {
    return currency === undefined ? "per_month" : `${currency}/month`;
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
  if (
    RATE_HEADER_PATTERN.test(label) ||
    (normalizedUnit !== undefined &&
      /(?:per_diem|per_hour|per_month|\/day|\/hour|\/month)/i.test(normalizedUnit))
  ) {
    return "rate";
  }
  if (
    COUNT_HEADER_PATTERN.test(label) ||
    (normalizedUnit !== undefined &&
      /^(?:beds?|units?|people|inmates?|detainees?|days?|hours?|months?|years?)$/i.test(normalizedUnit))
  ) {
    return "count";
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
