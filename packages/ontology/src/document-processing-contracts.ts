import { z } from "zod";
import { knowledgeProposalSchema, vocabularySchema } from "./knowledge-contracts.js";
import type { PdfCoverage } from "./extraction-contracts.js";
import { groundingNormalizationNames, type GroundingNormalization } from "./knowledge-grounding.js";

const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const invocationId = z.string().regex(/^inv_[a-zA-Z0-9_-]+$/);
export const documentSelectionSchema = z.object({
  evidenceId: z.string().regex(/^ev_[a-zA-Z0-9_-]+$/),
  extractionId: z.string().min(1).max(200),
  passageIndexes: z.array(z.number().int().nonnegative()).min(1).max(24)
    .refine((values) => new Set(values).size === values.length, "Passage indexes must be unique")
}).strict();
export type DocumentSelection = z.infer<typeof documentSelectionSchema>;
export const documentProcessingStateSchema = z.enum([
  "awaiting_approval", "queued", "running", "completed", "failed", "canceled", "uncertain"
]);
export type DocumentProcessingState = z.infer<typeof documentProcessingStateSchema>;
export const extractionPromptVersionSchema = z.enum(["knowledge-extraction-prompt.v2", "knowledge-extraction-prompt.v3", "knowledge-extraction-prompt.v4"]);
export type ExtractionPromptVersion = z.infer<typeof extractionPromptVersionSchema>;
export const mistralReasoningEffortSchema = z.enum(["none", "low", "medium", "high", "max"]);
export type MistralReasoningEffort = z.infer<typeof mistralReasoningEffortSchema>;
export const documentProcessingDefaultMaxOutputTokens = 2048;
export const mistralMaxOutputTokens = 32768;
const mistralBinding = {
  reasoningEffort: mistralReasoningEffortSchema.optional(),
  retainRejectedOutput: z.literal(true).optional(),
  maxOutputTokens: z.number().int().min(documentProcessingDefaultMaxOutputTokens + 1).max(mistralMaxOutputTokens).optional()
};
const promptBinding = {
  promptVersion: extractionPromptVersionSchema.optional(),
  promptHash: hash.optional()
};
const completePromptBinding = (value: { promptVersion?: ExtractionPromptVersion | undefined; promptHash?: string | undefined }) =>
  (value.promptVersion === undefined) === (value.promptHash === undefined);
export const documentProcessingPreviewedSchema = z.object({
  invocationId,
  selection: documentSelectionSchema,
  manifestHash: hash,
  retryOf: invocationId.optional(),
  ...promptBinding,
  ...mistralBinding
}).strict().refine(completePromptBinding, "Prompt version and hash must be recorded together");
export const documentProcessingApprovedSchema = z.object({
  invocationId,
  manifestHash: hash,
  approvedBy: z.string().min(3),
  ...promptBinding,
  ...mistralBinding
}).strict().refine(completePromptBinding, "Prompt version and hash must be recorded together");
export const documentProcessingFailureDiagnosticSchema = z.object({
  code: z.enum([
    "provider-envelope-json", "provider-envelope", "provider-truncated", "provider-finish-reason", "provider-model",
    "provider-empty-content", "provider-usage", "provider-invalid-response", "provider-sensitive-output", "output-json", "output-schema",
    "proposal-schema", "comparison-validation", "citation-not-selected", "citation-quote-mismatch",
    "extraction-context-missing", "entity-mention-invalid", "entity-mention-duplicate", "predicate-kind-or-value-type",
    "predicate-entity-type", "mention-unresolved", "endpoint-not-grounded", "value-not-grounded",
    "subject-missing", "subject-not-grounded", "predicate-subject-type", "predicate-endpoint-type",
    "occurrence-invalid", "occurrence-duplicate", "participant-not-grounded", "predicate-participant-type",
    "attribute-constraint", "response-byte-limit", "output-usage", "approved-token-limit", "approved-budget-limit",
    "output-reauthorization", "output-publication", "processing-failure"
  ]),
  proposalIndex: z.number().int().min(0).max(39).optional(),
  windowIndex: z.number().int().min(0).max(2999).optional(),
  field: z.enum(["proposals", "summary", "citations", "findings", "kind", "predicate", "value", "mentionId", "entityType",
    "subjectMentionId", "occurrenceId", "participants", "attributes", "occurredTime", "publicationTime"]).optional(),
  schemaIssue: z.enum(["invalid_type", "too_big", "too_small", "invalid_format", "not_multiple_of",
    "unrecognized_keys", "invalid_union", "invalid_key", "invalid_element", "invalid_value", "custom"]).optional(),
  grounding: z.object({
    reason: z.enum(["number-absent", "unit-absent", "line-breaks", "curly-quotes", "dashes", "case", "literal-not-found"]),
    passageIndexes: z.array(z.number().int().nonnegative()).min(1).max(24)
  }).strict().optional()
}).strict().refine(value => !value.grounding || value.code === "value-not-grounded", "Grounding details require a value grounding failure");
export type DocumentProcessingFailureDiagnostic = z.infer<typeof documentProcessingFailureDiagnosticSchema>;
export const documentProcessingStateChangedSchema = z.object({
  invocationId,
  state: documentProcessingStateSchema.exclude(["awaiting_approval", "queued"]),
  reason: z.enum([
    "submission-started", "validated-output", "selection-or-authority-changed", "timeout-before-submission", "provider-rejected",
    "invalid-output", "limit-exceeded", "submission-uncertain", "interrupted", "human-canceled"
  ]),
  outputHash: hash.optional(),
  rejectedOutputHash: hash.optional(),
  failureDiagnostic: documentProcessingFailureDiagnosticSchema.optional(),
  appliedGroundingNormalizations: z.array(z.enum(groundingNormalizationNames)).min(1).max(groundingNormalizationNames.length).optional(),
  usage: z.object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative() }).strict().optional()
}).strict().superRefine((value, ctx) => {
  if ((value.state === "completed") !== (value.outputHash !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Only completed invocations carry validated output" });
  }
  if (value.failureDiagnostic && (value.state !== "failed" || value.reason !== "invalid-output")) {
    ctx.addIssue({ code: "custom", message: "Only rejected outputs carry failure diagnostics" });
  }
  if (value.rejectedOutputHash && !value.failureDiagnostic) {
    ctx.addIssue({ code: "custom", message: "Only diagnosed rejected outputs can reference retained text" });
  }
  if (value.appliedGroundingNormalizations && value.state !== "completed" && !value.failureDiagnostic) {
    ctx.addIssue({ code: "custom", message: "Grounding diagnostics require a validated or diagnosed output" });
  }
});

export const documentSummaryOutputSchema = z.object({
  summary: z.string().min(1).max(12000),
  citations: z.array(z.object({ passageIndex: z.number().int().nonnegative(), quote: z.string().min(1).max(3000) }).strict()).min(1).max(24)
}).strict();

/** Provider-local fields only; authority, IDs and evidence references are resolved by the server. */
export const providerKnowledgeProposalSchema = knowledgeProposalSchema.omit({
  assertionId: true, workspaceId: true, evidence: true, schemaId: true, provenance: true, derivedFrom: true
}).extend({ citations: z.array(documentSummaryOutputSchema.shape.citations.element.extend({ startUtf16: z.number().int().nonnegative().optional() })).min(1).max(24) }).strict();
export const knowledgeExtractionOutputSchema = z.object({
  proposals: z.array(providerKnowledgeProposalSchema).max(40)
}).strict();
export type KnowledgeExtractionOutput = z.infer<typeof knowledgeExtractionOutputSchema>;
export type DocumentProcessingOperation = "document-summary.v1" | "knowledge-extraction.v1" | "case-comparison.v1";

export interface ResolvedDocumentSelection {
  provenanceEventIds?: string[];
  pdfCoverage?: PdfCoverage | { status: "unknown" };
  evidenceId: string;
  extractionId: string;
  sourceHash: string;
  extractionHash: string;
  policyRevision: string;
  classification: "public_safe";
  classificationEventId: string;
  reviewEventId: string;
  passages: { index: number; text: string; locator: unknown }[];
}
export interface ApiProviderConfiguration {
  endpoint: string;
  model: string;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  mistral?: {
    processingLocation: string;
    retention: string;
    pricingUrl: string;
    reasoningEffort: MistralReasoningEffort;
    responseModelIds: readonly string[];
  };
}
export interface CodexSubscriptionSnapshot {
  transport: "codex-chatgpt.v1";
  model: "gpt-6-astra";
  cliVersion: string;
  binaryHash: string;
  modelCatalogHash: string;
  mandatoryTools: unknown[];
  authentication: "chatgpt";
  usageBasis: string;
  maxInvocations: 1;
}
export type ProviderConfiguration = ApiProviderConfiguration | CodexSubscriptionSnapshot;
export interface ExportableEntityContext {
  label: string;
  entityType: string;
  authorityHash: string;
}
interface DocumentProcessingManifestBase {
  invocationId: string;
  actorId: string;
  selection: DocumentSelection;
  resolved: ResolvedDocumentSelection;
  operation: DocumentProcessingOperation;
  workspaceId?: string;
  promptVersion?: "knowledge-extraction-prompt.v1" | ExtractionPromptVersion;
  promptHash?: string;
  reasoningEffort?: MistralReasoningEffort;
  retainRejectedOutput?: true;
  schemaSnapshot?: z.infer<typeof vocabularySchema>;
  responseSchemaHash?: string;
  usNumericDateOrder?: true;
  comparison?: import("./cross-case-output.js").ApprovedComparison;
  inputText: string;
  systemPrompt: string;
  windows?: { inputText: string; selection: DocumentSelection; resolved: ResolvedDocumentSelection }[];
  acceptedEntities?: ExportableEntityContext[];
  inputBytes: number;
  maxResponseBytes: number;
  timeoutMs: number;
  retryOf?: string;
}
export type DocumentProcessingManifest = DocumentProcessingManifestBase & ({
  schemaVersion: "document-processing-manifest.v1";
  provider: "openai-compatible-chat.v1" | "mistral-chat.v1";
  destination: ApiProviderConfiguration;
  inputTokenUpperBound: number;
  maxOutputTokens: number;
  maximumEstimatedUsd: number;
  budgetUsd: number;
} | {
  schemaVersion: "document-processing-manifest.v2";
  provider: "codex-chatgpt.v1";
  destination: CodexSubscriptionSnapshot;
  subscriptionInvocations: 1;
});

export function documentProcessingTransferWindows(manifest: DocumentProcessingManifest) {
  return manifest.provider !== "codex-chatgpt.v1" && manifest.windows && manifest.windows.length > 1
    ? manifest.windows
    : [{ inputText: manifest.inputText, selection: manifest.selection, resolved: manifest.resolved }];
}

export interface DocumentProcessingJob {
  invocationId: string;
  manifestHash: string;
  promptVersion?: ExtractionPromptVersion;
  promptHash?: string;
  reasoningEffort?: MistralReasoningEffort;
  retainRejectedOutput?: true;
  maxOutputTokens?: number;
  selection: DocumentSelection;
  state: DocumentProcessingState;
  reason?: string;
  failureDiagnostic?: DocumentProcessingFailureDiagnostic;
  appliedGroundingNormalizations?: GroundingNormalization[];
  outputHash?: string;
  rejectedOutputHash?: string;
  retryOf?: string;
  createdAt: string;
}
