import type { ApiProviderConfiguration, MistralReasoningEffort } from "../../ontology/src/document-processing-contracts.js";

const pricingUrl = "https://docs.mistral.ai/inference/pricing";
const mistralDocumentModels = {
  "mistral-small-2603": { input: 0.15, output: 0.60, pricingUrl, efforts: ["none", "high"], ids: ["mistral-small-2603"] },
  "mistral-medium-3-5": { input: 1.50, output: 7.50, pricingUrl: "https://mistral.ai/news/vibe-remote-agents-mistral-medium-3-5/", efforts: ["none", "high"],
    ids: ["mistral-medium-3-5", "mistral-medium-2604"], retirement: "2027-04-30" },
  "mistral-large-4-0": { input: 0.70, output: 2.10, pricingUrl, efforts: ["low", "medium", "high"], ids: ["mistral-large-4-0", "mistral-large-4"] },
  "mistral-5-nano": { input: 0.105, output: 0.30, pricingUrl, efforts: ["low", "high", "max"], ids: ["mistral-5-nano", "mistral-5-0-nano"] },
  "mistral-5-flash": { input: 0.21, output: 0.60, pricingUrl, efforts: ["low", "high", "max"], ids: ["mistral-5-flash", "mistral-5-0-flash"] }
} as const;

function modelPolicy(model: string | undefined) {
  if (model === undefined || !Object.hasOwn(mistralDocumentModels, model)) {
    throw new Error("Mistral requires an explicitly selected supported extraction model. No fallback is permitted.");
  }
  return { model, policy: mistralDocumentModels[model as keyof typeof mistralDocumentModels] };
}

export function mistralDocumentReasoningEfforts(model: string): readonly MistralReasoningEffort[] {
  return modelPolicy(model).policy.efforts;
}

export function mistralDocumentConfiguration(model: string | undefined, requestedEffort?: MistralReasoningEffort): ApiProviderConfiguration {
  const { model: modelId, policy } = modelPolicy(model);
  const efforts: readonly MistralReasoningEffort[] = policy.efforts;
  if (requestedEffort !== undefined && !efforts.includes(requestedEffort)) {
    throw new Error("The selected Mistral model does not support this reasoning effort.");
  }
  if ("retirement" in policy && Date.now() >= Date.parse(policy.retirement)) {
    throw new Error("The selected Mistral model has reached its published retirement date. No fallback is permitted.");
  }
  return {
    endpoint: "https://api.mistral.ai/v1/chat/completions", model: modelId,
    inputUsdPerMillion: policy.input, outputUsdPerMillion: policy.output,
    mistral: {
      processingLocation: "Mistral global inference: no processing-location commitment.",
      retention: "Mistral default API retention: 30 rolling days for abuse monitoring unless zero data retention is enabled. Account-specific terms are not verified.",
      pricingUrl: policy.pricingUrl, reasoningEffort: requestedEffort ?? policy.efforts[0], responseModelIds: policy.ids
    }
  };
}
