import type { ExtractionArtifact, EvidenceLocator } from "../../../ontology/src/extraction-contracts.js";
import type { IdentifierHubKind } from "../../../ontology/src/helix-bridge.js";
import type { InvestigativeConnectionPathsResult } from "../../../ontology/src/helix-connection-paths.js";
import type { KnowledgeWorkspaceDto } from "../../../ontology/src/knowledge-projection.js";
import type { GovernanceTag } from "../../../ontology/src/governance-policy.js";
import type { InvestigativeMultiTurnTelemetry } from "../../../agent/src/investigative-multiturn-contracts.js";
import type { SpecialistWorkflowHandoffDto } from "../../../agent/src/specialist-handoffs.js";
import type { PrrWorkspaceDto } from "../../../prr/src/read-api.js";
import type { PrrLifecycleActionResult } from "../../../prr/src/recorded-lifecycle.js";
import type {
  AgentApprovalCockpitDto,
  AgentCockpitDto,
  AgentStatusDto,
  CreateAgentTaskInput
} from "../agent/agent-types.js";
import type {
  EvidenceItemDto,
  EvidenceWorkspaceDto,
  PrepareEvidenceAssertionCandidateInput,
  PrepareEvidenceAssertionCandidateResult
} from "../evidence/evidence-types.js";
import type { AppendGovernanceReviewInput } from "../governance/governance-types.js";
import type {
  ApproveRawImportInput,
  DryRunScanInput,
  ImportApprovedInput,
  IngestionActionResult,
  IngestionJobActionResult,
  IngestionJobDto,
  IngestionSourceDto,
  IngestionWorkspaceDto,
  RegisterSourceInput,
  RetryIngestionJobInput
} from "../ingestion/ingestion-types.js";
import type { OntologyWorkspaceDto } from "../ontology/ontology-types.js";
import type { OperatorStatusDto } from "../operator-status/operator-status-types.js";
import type { RequestsCreateDraftInput, RequestsCreateDraftResult } from "../requests/request-adapter.js";

export type MagiViewId = "corpus" | "reader" | "specialists" | "prr";

export type RealSpecialistRunType =
  | "investigation-planner"
  | "contradiction-finder"
  | "timeline-builder"
  | "prr-negotiation"
  | "report-builder";

export interface WorkspaceConnectionStatus {
  readonly state: "checking" | "ready" | "unmounted" | "unavailable" | "unreachable" | "unauthenticated";
  readonly workspaceId?: string;
  readonly label?: string;
  readonly storageLocation?: string;
  readonly operatorLabel?: string;
  readonly authRequired?: boolean;
}

export interface HelixLagState {
  readonly lagging: boolean;
  readonly code?: "HELIX_PROJECTION_LAG" | "HELIX_UNAVAILABLE";
  readonly message?: string;
  readonly ledgerHighWaterMark?: number;
  readonly helixHighWaterMark?: number;
}

export interface HelixRebuildStatusDto {
  readonly status: "idle" | "running" | "succeeded" | "failed";
  readonly jobId?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly revision?: number;
  readonly message?: string;
  readonly errorCode?: string;
}

export interface EvidenceSearchHit {
  readonly evidenceId: string;
  readonly extractionId: string;
  readonly passageIndex: number;
  readonly locator: EvidenceLocator;
  readonly snippet: string;
  readonly label: string;
  readonly pdfCoverage?: { readonly status: "complete" | "partial" | "unknown"; readonly extractedPages?: number; readonly totalPages?: number };
}

export interface EvidenceSearchResponse {
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly results: readonly EvidenceSearchHit[];
}

export interface EvidenceDocumentContent {
  readonly item: EvidenceItemDto;
  readonly extraction?: ExtractionArtifact;
  readonly extractionHash?: string;
  readonly provenanceEventIds: readonly string[];
  readonly extractions: readonly {
    readonly extractionId: string;
    readonly contentHash: string;
    readonly completedAt: string;
    readonly parser: { readonly name: string; readonly version: string };
  }[];
  readonly failures: readonly {
    readonly jobId: string;
    readonly message: string;
    readonly retryable: boolean;
    readonly failedAt: string;
  }[];
}

export interface EvidenceOriginalResponse {
  readonly evidenceId: string;
  readonly contentHash?: string;
  readonly mediaType?: string;
  readonly base64: string;
}

export interface OcrRecoveryResult {
  readonly ok: boolean;
  readonly recomposedEvidenceIds?: readonly string[];
  readonly upgradedEvidenceIds?: readonly string[];
  readonly skippedEvidenceIds?: readonly string[];
  readonly failedEvidenceIds?: readonly string[];
  readonly eventIds?: readonly string[];
  readonly message?: string;
}

export type SourcedInvestigationCommand =
  | {
      readonly taskId: string;
      readonly runId: string;
      readonly runType: "timeline-builder" | "contradiction-finder" | "report-builder";
      readonly investigationId?: string;
      readonly evidenceIds: readonly string[];
      readonly maxFollowUpTurns?: 0 | 1 | 2 | 3;
    }
  | {
      readonly taskId: string;
      readonly runId: string;
      readonly runType: "investigation-planner";
      readonly investigationId: string;
      readonly maxFollowUpTurns?: 0 | 1 | 2 | 3;
    }
  | {
      readonly taskId: string;
      readonly runId: string;
      readonly runType: "prr-negotiation";
      readonly prrRequestId: string;
      readonly correspondenceId: string;
      readonly jurisdictionRuleRefs: readonly string[];
    };

export interface SourcedInvestigationResponse {
  readonly recorded?: { readonly handoff?: SpecialistWorkflowHandoffDto };
  readonly cockpit?: AgentCockpitDto;
  readonly multiTurn?: InvestigativeMultiTurnTelemetry;
}

export interface LockedCitation {
  readonly evidenceId: string;
  readonly extractionId?: string | undefined;
  readonly passageIndex?: number | undefined;
  readonly locatorLabel: string;
  readonly byteSpan?: string | undefined;
  readonly contentHash?: string | undefined;
  readonly quote: string;
  readonly sourceLabel?: string | undefined;
}

export interface ConnectionPathQueryInput {
  readonly source:
    | { readonly kind: "hub"; readonly hubKind: IdentifierHubKind; readonly value: string }
    | { readonly kind: "entity"; readonly entityId: string }
    | { readonly kind: "agency"; readonly producerAgencyId: string };
  readonly targetHubs?: readonly { readonly hubKind: IdentifierHubKind; readonly value?: string }[];
  readonly target?:
    | { readonly kind: "hub"; readonly hubKind: IdentifierHubKind; readonly value: string }
    | { readonly kind: "entity"; readonly entityId: string }
    | { readonly kind: "agency"; readonly producerAgencyId: string };
  readonly minHops?: number;
  readonly maxHops?: number;
  readonly limit?: number;
}

export interface ConnectionPathsApiResponse extends InvestigativeConnectionPathsResult {
  readonly ok: true;
  readonly databaseName: string;
}

export interface QueryExplainApiResponse {
  readonly ok: true;
  readonly databaseName: string;
  readonly mode: "connection_paths" | "hybrid_search" | "watermark";
  readonly ledgerRevision: number;
  readonly helixRevision: number;
  readonly synced: boolean;
  readonly explainSupported: boolean;
  readonly explainStatus?: number;
  readonly plan?: unknown;
  readonly diagnostics: readonly string[];
}

export interface ReportExportResult {
  readonly ok: boolean;
  readonly status: string;
  readonly publishable: boolean;
  readonly packetHash?: string;
  readonly reasons: readonly string[];
  readonly checklistEventId?: string;
  readonly reportEventId?: string;
  readonly markdown?: string;
}

export interface LocalSessionExchangeResult {
  readonly authenticated: boolean;
  readonly status?: number;
  readonly message?: string;
}

export interface MagiApiClient {
  establishLocalSession(token: string): Promise<LocalSessionExchangeResult>;
  clearLocalSession(): Promise<void>;
  loadWorkspaceStatus(): Promise<WorkspaceConnectionStatus>;
  loadOperatorStatus(): Promise<OperatorStatusDto>;
  loadEvidenceWorkspace(): Promise<EvidenceWorkspaceDto>;
  searchEvidence(input: {
    readonly q: string;
    readonly limit?: number;
    readonly offset?: number;
    readonly sourceCollectionId?: string;
    readonly format?: string;
  }): Promise<EvidenceSearchResponse>;
  readEvidenceContent(evidenceId: string, extractionId?: string): Promise<EvidenceDocumentContent>;
  readEvidenceOriginal(evidenceId: string): Promise<EvidenceOriginalResponse>;
  appendGovernanceReview(input: AppendGovernanceReviewInput): Promise<{ readonly workspace: EvidenceWorkspaceDto }>;
  recordInitialClassification(input: {
    readonly evidenceRef: string;
    readonly tag: GovernanceTag;
    readonly rationale: string;
  }): Promise<{ readonly ok: true }>;
  prepareAssertionCandidate(
    input: PrepareEvidenceAssertionCandidateInput
  ): Promise<PrepareEvidenceAssertionCandidateResult>;
  loadIngestionState(): Promise<{
    readonly workspace: IngestionWorkspaceDto;
    readonly sources: readonly IngestionSourceDto[];
    readonly jobs: readonly IngestionJobDto[];
  }>;
  registerSource(input: RegisterSourceInput): Promise<IngestionActionResult>;
  dryRunScan(input: DryRunScanInput): Promise<IngestionActionResult>;
  approveRawImport(input: ApproveRawImportInput): Promise<IngestionActionResult>;
  importApproved(input: ImportApprovedInput): Promise<IngestionActionResult>;
  runLocalParsing(sourceCollectionId?: string): Promise<{ readonly jobs: readonly IngestionJobDto[] }>;
  retryIngestionJob(input: RetryIngestionJobInput): Promise<IngestionJobActionResult>;
  recomposeMistralOcr(input: { readonly evidenceId?: string; readonly sourceCollectionId?: string }): Promise<OcrRecoveryResult>;
  reparseWorkbooks(input: {
    readonly evidenceId?: string;
    readonly sourceCollectionId?: string;
    readonly includePdfs?: boolean;
  }): Promise<OcrRecoveryResult>;
  loadAgentBundle(): Promise<{
    readonly status: AgentStatusDto;
    readonly cockpit: AgentCockpitDto;
    readonly approvals: AgentApprovalCockpitDto;
  }>;
  createAgentTask(input: CreateAgentTaskInput & { readonly evidenceIds?: readonly string[] }): Promise<{ readonly ok: true; readonly taskId: string }>;
  runSourcedInvestigation(input: SourcedInvestigationCommand): Promise<SourcedInvestigationResponse>;
  approveToolRequest(input: { readonly toolRequestId: string; readonly approvedPreviewHash: string; readonly rationale: string }): Promise<void>;
  denyToolRequest(input: { readonly toolRequestId: string; readonly rationale: string }): Promise<void>;
  pauseResidentWork(): Promise<void>;
  resumeResidentWork(): Promise<void>;
  retryAgentTask(taskId: string): Promise<void>;
  cancelAgentTask(taskId: string): Promise<void>;
  loadRequestsWorkspace(): Promise<PrrWorkspaceDto>;
  createDraftRequest(input: RequestsCreateDraftInput): Promise<RequestsCreateDraftResult>;
  recordAgencyResponse(input: unknown): Promise<PrrLifecycleActionResult>;
  recordFeeEstimate(input: unknown): Promise<PrrLifecycleActionResult>;
  draftFeeChallenge(prrRequestId: string): Promise<PrrLifecycleActionResult>;
  draftElectedOfficialEscalation(prrRequestId: string): Promise<PrrLifecycleActionResult>;
  approveFeeChallenge(prrRequestId: string, draftId: string): Promise<PrrLifecycleActionResult>;
  approveElectedOfficialEscalation(prrRequestId: string, draftId: string): Promise<PrrLifecycleActionResult>;
  loadOntologyWorkspace(): Promise<{
    readonly workspace?: OntologyWorkspaceDto;
    readonly lag?: HelixLagState;
    readonly authRequired?: boolean;
  }>;
  loadOntologyKnowledge(): Promise<{
    readonly knowledge?: KnowledgeWorkspaceDto;
    readonly lag?: HelixLagState;
    readonly authRequired?: boolean;
  }>;
  syncOntologyProjection(): Promise<{ readonly ok: boolean; readonly message?: string }>;
  rebuildOntologyProjection(): Promise<{
    readonly ok: boolean;
    readonly status?: HelixRebuildStatusDto;
    readonly message?: string;
  }>;
  getOntologyRebuildStatus(): Promise<{
    readonly status?: HelixRebuildStatusDto;
    readonly authRequired?: boolean;
    readonly message?: string;
  }>;
  queryConnectionPaths(input: ConnectionPathQueryInput): Promise<{
    readonly data?: ConnectionPathsApiResponse;
    readonly lag?: HelixLagState;
    readonly error?: string;
  }>;
  explainOntologyQuery(input: {
    readonly mode: "connection_paths" | "hybrid_search" | "watermark";
    readonly queryText?: string;
  }): Promise<{
    readonly data?: QueryExplainApiResponse;
    readonly lag?: HelixLagState;
    readonly error?: string;
  }>;
  executeKnowledgeCommand(body: Record<string, unknown>): Promise<{ readonly ok: boolean; readonly message?: string }>;
  previewReportExport(packet: unknown): Promise<ReportExportResult>;
  recordReportExportChecklist(input: {
    readonly checklistId: string;
    readonly packet: unknown;
    readonly statement: string;
    readonly redactionAttested: true;
    readonly publicationApproved: true;
  }): Promise<ReportExportResult>;
  generateReportExport(input: { readonly checklistId: string; readonly packet: unknown }): Promise<ReportExportResult>;
}
