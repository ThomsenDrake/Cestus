import {
  EndpointAllowlist,
  WATERMARK_NODE_LABEL,
  type EndpointAllowlistRule,
  type RangeIndexSpec,
  type StableKeyEqualityIndexSpec
} from "../../helix-contrib/src/index.js";
import { investigativeProjectionLabel } from "./helix-bridge.js";
import { investigationVocabulary } from "./knowledge-contracts.js";

const labels: Readonly<Record<string, string>> = Object.freeze({
  person: "Person",
  organization: "Organization",
  agency: "Agency",
  contract: "Contract",
  address: "Address",
  facility: "Facility",
  agreement: "Agreement"
});

export const helixEntityLabel = (type: string): string =>
  Object.hasOwn(labels, type.toLowerCase()) ? labels[type.toLowerCase()]! : "Entity";
export const helixEntityLabels = Object.freeze([...Object.values(labels), "Entity"]);

const rules: EndpointAllowlistRule[] = [];
function allow(edgeLabel: string, from: readonly string[], to: readonly string[]): void {
  for (const fromLabel of from) for (const toLabel of to) rules.push({ fromLabel, edgeLabel, toLabel });
}

allow("PRODUCED", ["Agency"], ["Production"]);
allow("INCLUDES", ["Production"], ["Document"]);
allow("HAS_PASSAGE", ["Document"], ["Passage"]);
allow("HAS_EXTRACTION", ["Document"], ["ExtractionRecord"]);
allow("BOUND_TO", ["Mention"], helixEntityLabels);
allow("CITES", [...helixEntityLabels, "Mention", "Assertion", "Date", "Occurrence"], ["Passage"]);
allow("RELATES_TO", helixEntityLabels, helixEntityLabels);
for (const predicate of investigationVocabulary.predicates) {
  if (predicate.kind === "relationship") {
    allow(predicate.name, predicate.fromTypes.map(helixEntityLabel), predicate.toTypes.map(helixEntityLabel));
  }
}
allow("HAS_DATE", [...helixEntityLabels, "Assertion", "Occurrence"], ["Date"]);
allow("PARTICIPATED_IN", helixEntityLabels, ["Occurrence"]);
allow("SUPPORTS_OCCURRENCE", ["Assertion"], ["Occurrence"]);
allow("MATTER_INCLUDES", ["Matter"], [...helixEntityLabels, "Document", "Assertion"]);

export const CESTUS_HELIX_ALLOWLIST = new EndpointAllowlist(rules);

/**
 * Non-unique `stableKey` equality indexes installed by the default projection.
 * Seventeen node labels and eight edge labels. Unique edge indexes are omitted:
 * the first one upgrades Helix storage. Lookups on any other label still scan
 * and return the same rows.
 */
const stableKeyNodeLabels = [
  ...helixEntityLabels,
  "EvidenceProducer",
  "Production",
  "Document",
  "ExtractionRecord",
  "Passage",
  "Assertion",
  "Mention",
  investigativeProjectionLabel,
  WATERMARK_NODE_LABEL
] as const;

const stableKeyEdgeLabels = [
  "PRODUCED",
  "INCLUDES",
  "HAS_EXTRACTION",
  "HAS_PASSAGE",
  "RELATES_TO",
  "BOUND_TO",
  "CITES",
  "HAS_DATE"
] as const;

export const CESTUS_STABLE_KEY_EQUALITY_INDEXES: readonly StableKeyEqualityIndexSpec[] = Object.freeze([
  ...stableKeyNodeLabels.map((label) => Object.freeze({ kind: "node" as const, label })),
  ...stableKeyEdgeLabels.map((label) => Object.freeze({ kind: "edge" as const, label }))
]);

export const CESTUS_WATERMARK_REVISION_RANGE_INDEX: RangeIndexSpec = Object.freeze({
  kind: "node",
  label: WATERMARK_NODE_LABEL,
  property: "revision",
  direction: "desc"
});

export const CESTUS_RANGE_INDEXES: readonly RangeIndexSpec[] = Object.freeze([
  CESTUS_WATERMARK_REVISION_RANGE_INDEX
]);
