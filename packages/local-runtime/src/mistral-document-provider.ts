import type { ApiProviderConfiguration } from "../../ontology/src/document-processing-contracts.js";

const pricingUrl = "https://docs.mistral.ai/inference/pricing";
const mistralDocumentModels = {
  "mistral-small-2603": { input: 0.15, output: 0.60, pricingUrl, effort: "none", ids: ["mistral-small-2603"] },
  "mistral-medium-3-5": { input: 1.50, output: 7.50, pricingUrl: "https://mistral.ai/news/vibe-remote-agents-mistral-medium-3-5/", effort: "none",
    ids: ["mistral-medium-3-5", "mistral-medium-2604"], retirement: "2027-04-30" },
  "mistral-large-4-0": { input: 0.70, output: 2.10, pricingUrl, effort: "low", ids: ["mistral-large-4-0", "mistral-large-4"] }
} as const;

export function mistralDocumentConfiguration(model: string | undefined): ApiProviderConfiguration {
  if (model === undefined || !Object.hasOwn(mistralDocumentModels, model)) {
    throw new Error("Mistral requires an explicitly selected supported extraction model. No fallback is permitted.");
  }
  const policy = mistralDocumentModels[model as keyof typeof mistralDocumentModels];
  if ("retirement" in policy && Date.now() >= Date.parse(policy.retirement)) {
    throw new Error("The selected Mistral model has reached its published retirement date. No fallback is permitted.");
  }
  return {
    endpoint: "https://api.mistral.ai/v1/chat/completions", model,
    inputUsdPerMillion: policy.input, outputUsdPerMillion: policy.output,
    mistral: {
      processingLocation: "Mistral global inference: no processing-location commitment.",
      retention: "Mistral default API retention: 30 rolling days for abuse monitoring unless zero data retention is enabled. Account-specific terms are not verified.",
      pricingUrl: policy.pricingUrl, reasoningEffort: policy.effort, responseModelIds: policy.ids
    }
  };
}
