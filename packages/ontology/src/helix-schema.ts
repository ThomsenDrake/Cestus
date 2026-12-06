import { EndpointAllowlist, type EndpointAllowlistRule } from "../../helix-contrib/src/index.js";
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
