import {
  EndpointAllowlist,
  WATERMARK_NODE_LABEL,
  assertNodeVectorIndexSpec,
  type EndpointAllowlistRule,
  type NodeVectorIndexSpec,
  type RangeIndexSpec,
  type StableKeyEqualityIndexSpec
} from "../../helix-contrib/src/index.js";
import {
  identifierHubLabel,
  investigativeBridgeLabel,
  investigativeProjectionLabel,
  linkedToHubEdgeLabel
} from "./helix-bridge.js";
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
allow(linkedToHubEdgeLabel, ["Document", "Passage", "Assertion", "Occurrence", ...helixEntityLabels], [identifierHubLabel]);

export const CESTUS_HELIX_ALLOWLIST = new EndpointAllowlist(rules);

const stableKeyNodeLabels = [
  ...helixEntityLabels,
  "EvidenceProducer",
  "Production",
  "Document",
  "ExtractionRecord",
  "Passage",
  "Assertion",
  "Mention",
  "Date",
  "Occurrence",
  "Matter",
  "Hypothesis",
  investigativeBridgeLabel,
  investigativeProjectionLabel,
  identifierHubLabel,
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
  "HAS_DATE",
  linkedToHubEdgeLabel
] as const;

export const CESTUS_STABLE_KEY_EQUALITY_INDEXES: readonly StableKeyEqualityIndexSpec[] = Object.freeze([
  ...stableKeyNodeLabels.map((label) => Object.freeze({ kind: "node" as const, label })),
  ...stableKeyEdgeLabels.map((label) => Object.freeze({ kind: "edge" as const, label }))
]);

export const CESTUS_PROPERTY_EQUALITY_INDEXES: readonly StableKeyEqualityIndexSpec[] = Object.freeze([
  Object.freeze({ kind: "node" as const, label: "Passage", property: "extractionId" }),
  Object.freeze({ kind: "node" as const, label: "Passage", property: "evidenceId" }),
  Object.freeze({ kind: "node" as const, label: "Passage", property: "blindspotKind" }),
  Object.freeze({ kind: "node" as const, label: identifierHubLabel, property: "hubKind" }),
  Object.freeze({ kind: "node" as const, label: identifierHubLabel, property: "normalizedValue" }),
  Object.freeze({ kind: "node" as const, label: investigativeProjectionLabel, property: "_db" }),
  Object.freeze({ kind: "node" as const, label: WATERMARK_NODE_LABEL, property: "_db" })
]);

export const CESTUS_EQUALITY_INDEXES: readonly StableKeyEqualityIndexSpec[] = Object.freeze([
  ...CESTUS_STABLE_KEY_EQUALITY_INDEXES,
  ...CESTUS_PROPERTY_EQUALITY_INDEXES
]);

export const CESTUS_WATERMARK_REVISION_RANGE_INDEX: RangeIndexSpec = Object.freeze({
  kind: "node",
  label: WATERMARK_NODE_LABEL,
  property: "revision",
  direction: "desc"
});

export const CESTUS_DATE_ISO_DATE_RANGE_INDEX: RangeIndexSpec = Object.freeze({
  kind: "node",
  label: "Date",
  property: "isoDate",
  direction: "asc"
});

export const CESTUS_ASSERTION_ISO_DATE_RANGE_INDEX: RangeIndexSpec = Object.freeze({
  kind: "node",
  label: "Assertion",
  property: "isoDate",
  direction: "asc"
});

export const CESTUS_OCCURRENCE_ISO_DATE_RANGE_INDEX: RangeIndexSpec = Object.freeze({
  kind: "node",
  label: "Occurrence",
  property: "isoDate",
  direction: "asc"
});

export const CESTUS_ASSERTION_NUMERIC_AMOUNT_RANGE_INDEX: RangeIndexSpec = Object.freeze({
  kind: "node",
  label: "Assertion",
  property: "numericAmount",
  direction: "desc"
});

export const CESTUS_RANGE_INDEXES: readonly RangeIndexSpec[] = Object.freeze([
  CESTUS_WATERMARK_REVISION_RANGE_INDEX,
  CESTUS_DATE_ISO_DATE_RANGE_INDEX,
  CESTUS_ASSERTION_ISO_DATE_RANGE_INDEX,
  CESTUS_OCCURRENCE_ISO_DATE_RANGE_INDEX,
  CESTUS_ASSERTION_NUMERIC_AMOUNT_RANGE_INDEX
]);

export const CESTUS_PASSAGE_VECTOR_PROPERTY = "embedding";

export function cestusPassageVectorIndexSpec(dimensions: number): NodeVectorIndexSpec {
  return assertNodeVectorIndexSpec({
    label: "Passage",
    property: CESTUS_PASSAGE_VECTOR_PROPERTY,
    dimension: dimensions,
    metric: "cosine",
    tenantProperty: "_db"
  });
}
