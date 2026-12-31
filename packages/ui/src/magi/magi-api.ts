import type { KnowledgeWorkspaceDto } from "../../../ontology/src/knowledge-projection.js";
import { createHttpAgentAdapter } from "../agent/agent-adapter.js";
import { evidenceWorkspaceDtoFromJson } from "../evidence/evidence-adapter.js";
import { createHttpIngestionWorkspaceAdapter } from "../ingestion/ingestion-adapter.js";
import { ontologyWorkspaceDtoFromJson } from "../ontology/ontology-adapter.js";
import { createHttpOperatorStatusAdapter } from "../operator-status/operator-status-adapter.js";
import { createHttpRequestsAdapter } from "../requests/request-adapter.js";
import type {
  ConnectionPathQueryInput,
  ConnectionPathsApiResponse,
  EvidenceDocumentContent,
  EvidenceOriginalResponse,
  EvidenceSearchResponse,
  HelixLagState,
  HelixRebuildStatusDto,
  LocalSessionExchangeResult,
  MagiApiClient,
  OcrRecoveryResult,
  QueryExplainApiResponse,
  ReportExportResult,
  SourcedInvestigationCommand,
  SourcedInvestigationResponse,
  WorkspaceConnectionStatus
} from "./magi-types.js";

export interface CreateMagiApiClientOptions {
  readonly baseUrl?: string;
  readonly getAuthToken?: () => string | undefined;
  readonly fetcher?: typeof fetch;
}

export function createMagiApiClient(options: CreateMagiApiClientOptions = {}): MagiApiClient {
  const baseUrl = options.baseUrl ?? "";
  const rawFetcher = options.fetcher ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));

  function authHeaders(contentType?: string): Record<string, string> {
    const token = options.getAuthToken?.()?.trim();
    return {
      accept: "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(contentType ? { "content-type": contentType } : {})
    };
  }

  const authorizedFetcher: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    const token = options.getAuthToken?.()?.trim();
    if (token && !headers.has("authorization")) {
      headers.set("authorization", `Bearer ${token}`);
    }
    return rawFetcher(input, {
      credentials: "same-origin",
      ...init,
      headers
    });
  };

  async function requestJson<T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown }): Promise<{
    readonly status: number;
    readonly ok: boolean;
    readonly body: T;
  }> {
    const method = init?.method ?? (init?.body === undefined ? "GET" : "POST");
    const response = await rawFetcher(`${baseUrl}${path}`, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: authHeaders(init?.body === undefined ? undefined : "application/json"),
      ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) })
    });
    const parsed = await response.json().catch(() => ({}));
    return { status: response.status, ok: response.ok, body: parsed as T };
  }

  function extractLag(status: number, body: unknown): HelixLagState | undefined {
    if (status !== 503 || typeof body !== "object" || body === null) {
      return undefined;
    }
    const record = body as Record<string, unknown>;
    if (record.code === "HELIX_PROJECTION_LAG") {
      return {
        lagging: true,
        code: "HELIX_PROJECTION_LAG",
        message: typeof record.message === "string"
          ? record.message
          : "503 HELIX_PROJECTION_LAG — Ontology projection lags authoritative ledger.",
        ...(typeof record.ledgerHighWaterMark === "number" ? { ledgerHighWaterMark: record.ledgerHighWaterMark } : {}),
        ...(typeof record.helixHighWaterMark === "number" ? { helixHighWaterMark: record.helixHighWaterMark } : {})
      };
    }
    if (Array.isArray(record.diagnostics)) {
      const lagDiag = record.diagnostics.find(
        (item): item is Record<string, unknown> =>
          typeof item === "object" && item !== null && (item as Record<string, unknown>).code === "projection-lag"
      );
      if (lagDiag) {
        return {
          lagging: true,
          code: "HELIX_PROJECTION_LAG",
          message: typeof lagDiag.message === "string"
            ? lagDiag.message
            : "503 HELIX_PROJECTION_LAG — Ontology projection lags authoritative ledger.",
          ...(typeof record.sourceHighWaterMark === "number" ? { helixHighWaterMark: record.sourceHighWaterMark } : {})
        };
      }
    }
    if (record.code === "HELIX_UNAVAILABLE") {
      return {
        lagging: true,
        code: "HELIX_UNAVAILABLE",
        message: typeof record.message === "string" ? record.message : "Helix projection is unavailable."
      };
    }
    return undefined;
  }

  function errorMessage(body: unknown, fallback: string): string {
    if (typeof body !== "object" || body === null) return fallback;
    const record = body as Record<string, unknown>;
    if (typeof record.message === "string" && record.message.trim()) return record.message;
    if (typeof record.diagnostic === "object" && record.diagnostic !== null) {
      const msg = (record.diagnostic as Record<string, unknown>).message;
      if (typeof msg === "string" && msg.trim()) return msg;
    }
    if (typeof record.helixSync === "object" && record.helixSync !== null) {
      const msg = (record.helixSync as Record<string, unknown>).message;
      if (typeof msg === "string" && msg.trim()) return msg;
    }
    if (typeof record.error === "object" && record.error !== null) {
      const msg = (record.error as Record<string, unknown>).message;
      if (typeof msg === "string" && msg.trim()) return msg;
    }
    return fallback;
  }

  function agentAdapter() {
    return createHttpAgentAdapter({ baseUrl, fetcher: authorizedFetcher, credentials: "same-origin" });
  }

  function requestsAdapter() {
    return createHttpRequestsAdapter({ baseUrl, fetcher: authorizedFetcher, credentials: "same-origin" });
  }

  function ingestionAdapter() {
    return createHttpIngestionWorkspaceAdapter({ baseUrl, fetcher: authorizedFetcher, credentials: "same-origin" });
  }

  function operatorAdapter() {
    return createHttpOperatorStatusAdapter({ baseUrl, fetcher: authorizedFetcher, credentials: "same-origin" });
  }

  const client: MagiApiClient = {
    async establishLocalSession(token: string): Promise<LocalSessionExchangeResult> {
      const cleaned = token.trim();
      if (cleaned.length === 0) {
        return { authenticated: false, message: "Bearer token is required." };
      }
      try {
        const response = await rawFetcher(`${baseUrl}/api/local-session`, {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${cleaned}`
          }
        });
        const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (response.ok && parsed.authenticated === true) {
          return { authenticated: true, status: response.status };
        }
        return {
          authenticated: false,
          status: response.status,
          message: errorMessage(parsed, `Local session exchange failed (HTTP ${response.status}).`)
        };
      } catch {
        return { authenticated: false, message: "Local runtime is unreachable." };
      }
    },

    async clearLocalSession(): Promise<void> {
      try {
        await rawFetcher(`${baseUrl}/api/local-session`, {
          method: "DELETE",
          credentials: "same-origin",
          cache: "no-store",
          headers: authHeaders()
        });
      } catch {
        return;
      }
    },

    async loadWorkspaceStatus(): Promise<WorkspaceConnectionStatus> {
      try {
        const res = await requestJson<Record<string, unknown>>("/api/workspace-status");
        if (res.status === 401) {
          return { state: "unauthenticated", authRequired: true };
        }
        if (res.body.backend !== "running") {
          return { state: "unreachable" };
        }
        const state = !res.ok
          ? "unavailable"
          : res.body.workspaceState === "ready"
            ? "ready"
            : "unmounted";
        const op = typeof res.body.operator === "object" && res.body.operator !== null
          ? (res.body.operator as Record<string, unknown>)
          : undefined;
        return {
          state,
          ...(typeof res.body.workspaceId === "string" ? { workspaceId: res.body.workspaceId } : {}),
          ...(typeof res.body.label === "string" ? { label: res.body.label } : {}),
          ...(typeof res.body.storageLocation === "string" ? { storageLocation: res.body.storageLocation } : {}),
          ...(typeof op?.label === "string" ? { operatorLabel: op.label } : {}),
          authRequired: res.body.authRequired === true
        };
      } catch {
        return { state: "unreachable" };
      }
    },

    async loadOperatorStatus() {
      return operatorAdapter().loadStatus();
    },

    async loadEvidenceWorkspace() {
      const res = await requestJson<unknown>("/api/evidence/workspace");
      if (!res.ok) {
        throw new Error(errorMessage(res.body, `Evidence workspace returned HTTP ${res.status}.`));
      }
      return evidenceWorkspaceDtoFromJson(res.body);
    },

    async searchEvidence(input) {
      const params = new URLSearchParams({
        q: input.q,
        limit: String(input.limit ?? 20),
        offset: String(input.offset ?? 0),
        ...(input.sourceCollectionId ? { sourceCollectionId: input.sourceCollectionId } : {}),
        ...(input.format ? { format: input.format } : {})
      });
      const res = await requestJson<EvidenceSearchResponse>(`/api/evidence/search?${params}`);
      if (!res.ok) {
        throw new Error(errorMessage(res.body, `Evidence search returned HTTP ${res.status}.`));
      }
      return res.body;
    },

    async readEvidenceContent(evidenceId, extractionId) {
      const qs = extractionId ? `?extractionId=${encodeURIComponent(extractionId)}` : "";
      const res = await requestJson<EvidenceDocumentContent>(
        `/api/evidence/${encodeURIComponent(evidenceId)}/content${qs}`
      );
      if (!res.ok) {
        throw new Error(errorMessage(res.body, `Document content unavailable (HTTP ${res.status}).`));
      }
      return res.body;
    },

    async readEvidenceOriginal(evidenceId) {
      const res = await requestJson<EvidenceOriginalResponse>(
        `/api/evidence/${encodeURIComponent(evidenceId)}/original`
      );
      if (!res.ok) {
        throw new Error(errorMessage(res.body, `Original bytes unavailable (HTTP ${res.status}).`));
      }
      return res.body;
    },

    async appendGovernanceReview(input) {
      const res = await requestJson<{ readonly ok?: boolean; readonly workspace?: unknown }>(
        "/api/evidence/governance-reviews",
        { method: "POST", body: input }
      );
      if (!res.ok || !res.body.workspace) {
        throw new Error(errorMessage(res.body, `Governance review blocked (HTTP ${res.status}).`));
      }
      return { workspace: evidenceWorkspaceDtoFromJson(res.body.workspace) };
    },

    async recordInitialClassification(input) {
      const res = await requestJson<{ readonly ok?: boolean }>(
        "/api/evidence/initial-classification",
        { method: "POST", body: input }
      );
      if (!res.ok) {
        throw new Error(errorMessage(res.body, `Initial classification blocked (HTTP ${res.status}).`));
      }
      return { ok: true as const };
    },

    async prepareAssertionCandidate(input) {
      const res = await requestJson<{ readonly ok?: boolean; readonly candidate?: unknown; readonly workspace?: unknown }>(
        "/api/evidence/assertion-candidates",
        { method: "POST", body: input }
      );
      if (!res.ok || !res.body.candidate || !res.body.workspace) {
        throw new Error(errorMessage(res.body, `Assertion preparation blocked (HTTP ${res.status}).`));
      }
      return {
        candidate: res.body.candidate as never,
        workspace: evidenceWorkspaceDtoFromJson(res.body.workspace)
      };
    },

    async loadIngestionState() {
      const adapter = ingestionAdapter();
      const workspace = await adapter.loadWorkspace();
      if (!workspace.mounted) {
        return { workspace, sources: [], jobs: [] };
      }
      const [sources, jobs] = await Promise.all([
        adapter.listSources(),
        adapter.listJobs({})
      ]);
      return { workspace, sources: sources.sources, jobs: jobs.jobs };
    },

    registerSource(input) {
      return ingestionAdapter().registerSource(input);
    },

    dryRunScan(input) {
      return ingestionAdapter().dryRunScan(input);
    },

    approveRawImport(input) {
      return ingestionAdapter().approveRawImport(input);
    },

    importApproved(input) {
      return ingestionAdapter().importApproved(input);
    },

    async runLocalParsing(sourceCollectionId) {
      const res = await ingestionAdapter().runLocalParsing(
        sourceCollectionId ? { sourceCollectionId } : {}
      );
      return { jobs: res.jobs };
    },

    retryIngestionJob(input) {
      return ingestionAdapter().retryJob(input);
    },

    async recomposeMistralOcr(input): Promise<OcrRecoveryResult> {
      const res = await requestJson<OcrRecoveryResult>("/api/ingestion/ocr/recompose", {
        method: "POST",
        body: {
          ...(input.evidenceId ? { evidenceId: input.evidenceId } : {}),
          ...(input.sourceCollectionId ? { sourceCollectionId: input.sourceCollectionId } : {})
        }
      });
      if (!res.ok || res.body.ok === false) {
        return {
          ok: false,
          message: errorMessage(res.body, `Zero-cost OCR recomposition failed (HTTP ${res.status}).`)
        };
      }
      return res.body;
    },

    async reparseWorkbooks(input): Promise<OcrRecoveryResult> {
      const res = await requestJson<OcrRecoveryResult>("/api/ingestion/parse/reparse", {
        method: "POST",
        body: {
          ...(input.evidenceId ? { evidenceId: input.evidenceId } : {}),
          ...(input.sourceCollectionId ? { sourceCollectionId: input.sourceCollectionId } : {}),
          ...(input.includePdfs === undefined ? {} : { includePdfs: input.includePdfs })
        }
      });
      if (!res.ok || res.body.ok === false) {
        return {
          ok: false,
          message: errorMessage(res.body, `Local reparse failed (HTTP ${res.status}).`)
        };
      }
      return res.body;
    },

    async loadAgentBundle() {
      const adapter = agentAdapter();
      const [status, cockpit, approvals] = await Promise.all([
        adapter.loadStatus(),
        adapter.loadCockpit(),
        adapter.loadApprovalCockpit()
      ]);
      return { status, cockpit, approvals };
    },

    async createAgentTask(input) {
      const res = await requestJson<{ readonly ok?: boolean; readonly taskId?: string }>(
        "/api/agent/tasks",
        {
          method: "POST",
          body: {
            taskId: input.taskId,
            title: input.title,
            priority: input.priority,
            ...(input.description ? { description: input.description } : {}),
            ...(input.evidenceIds && input.evidenceIds.length > 0 ? { evidenceIds: input.evidenceIds } : {})
          }
        }
      );
      if (!res.ok || !res.body.ok || !res.body.taskId) {
        throw new Error(errorMessage(res.body, `Task creation failed (HTTP ${res.status}).`));
      }
      return { ok: true, taskId: res.body.taskId };
    },

    async runSourcedInvestigation(input: SourcedInvestigationCommand): Promise<SourcedInvestigationResponse> {
      const { taskId, ...payload } = input;
      const res = await requestJson<SourcedInvestigationResponse>(
        `/api/agent/tasks/${encodeURIComponent(taskId)}/sourced-investigation`,
        { method: "POST", body: payload }
      );
      if (!res.ok) {
        throw new Error(errorMessage(res.body, `Specialist run failed (HTTP ${res.status}).`));
      }
      return res.body;
    },

    async approveToolRequest(input) {
      await agentAdapter().approveToolRequest(input);
    },

    async denyToolRequest(input) {
      await agentAdapter().denyToolRequest(input);
    },

    async pauseResidentWork() {
      await agentAdapter().pauseResidentWork();
    },

    async resumeResidentWork() {
      await agentAdapter().resumeResidentWork();
    },

    async retryAgentTask(taskId) {
      await agentAdapter().retryTask(taskId);
    },

    async cancelAgentTask(taskId) {
      await agentAdapter().cancelTask(taskId);
    },

    loadRequestsWorkspace() {
      return requestsAdapter().loadRequestsWorkspace();
    },

    createDraftRequest(input) {
      return requestsAdapter().createDraftRequest(input);
    },

    recordAgencyResponse(input) {
      return requestsAdapter().recordAgencyResponse(input);
    },

    recordFeeEstimate(input) {
      return requestsAdapter().recordFeeEstimate(input);
    },

    draftFeeChallenge(prrRequestId) {
      return requestsAdapter().draftFeeChallenge({ prrRequestId });
    },

    draftElectedOfficialEscalation(prrRequestId) {
      return requestsAdapter().draftElectedOfficialEscalation({ prrRequestId });
    },

    approveFeeChallenge(prrRequestId, draftId) {
      return requestsAdapter().approveFeeChallenge({ prrRequestId, draftId, confirmApproval: true });
    },

    approveElectedOfficialEscalation(prrRequestId, draftId) {
      return requestsAdapter().approveElectedOfficialEscalation({ prrRequestId, draftId, confirmApproval: true });
    },

    async loadOntologyWorkspace() {
      const res = await requestJson<unknown>("/api/ontology/workspace");
      if (res.status === 401) {
        return { authRequired: true };
      }
      const lag = extractLag(res.status, res.body);
      if (lag) {
        return { lag };
      }
      if (!res.ok) {
        return {
          lag: {
            lagging: true,
            code: "HELIX_UNAVAILABLE",
            message: errorMessage(res.body, `Ontology workspace returned HTTP ${res.status}.`)
          }
        };
      }
      return { workspace: ontologyWorkspaceDtoFromJson(res.body) };
    },

    async loadOntologyKnowledge() {
      const res = await requestJson<KnowledgeWorkspaceDto>("/api/ontology/knowledge");
      if (res.status === 401) {
        return { authRequired: true };
      }
      const lag = extractLag(res.status, res.body);
      if (lag) {
        return { lag };
      }
      if (!res.ok) {
        return {
          lag: {
            lagging: true,
            code: "HELIX_UNAVAILABLE",
            message: errorMessage(res.body, `Knowledge graph unavailable (HTTP ${res.status}).`)
          }
        };
      }
      return { knowledge: res.body };
    },

    async syncOntologyProjection() {
      const res = await requestJson<{ readonly helixSync?: { readonly ok?: boolean; readonly message?: string } }>("/api/ontology/sync", {
        method: "POST",
        body: {}
      });
      if (!res.ok || res.body.helixSync?.ok === false) {
        return { ok: false, message: errorMessage(res.body, `Helix sync failed (HTTP ${res.status}).`) };
      }
      return { ok: true, message: "Helix projection synchronized." };
    },

    async rebuildOntologyProjection() {
      const res = await requestJson<HelixRebuildStatusDto>("/api/ontology/rebuild", {
        method: "POST",
        body: {}
      });
      if (!res.ok) {
        return { ok: false, message: errorMessage(res.body, `Helix rebuild failed (HTTP ${res.status}).`) };
      }
      return {
        ok: true,
        status: res.body,
        ...(typeof res.body.message === "string" ? { message: res.body.message } : {})
      };
    },

    async getOntologyRebuildStatus() {
      const res = await requestJson<HelixRebuildStatusDto>("/api/ontology/rebuild");
      if (res.status === 401) {
        return { authRequired: true };
      }
      if (!res.ok) {
        return { message: errorMessage(res.body, `Helix rebuild status unavailable (HTTP ${res.status}).`) };
      }
      return { status: res.body };
    },

    async queryConnectionPaths(input: ConnectionPathQueryInput) {
      const res = await requestJson<ConnectionPathsApiResponse>("/api/ontology/connection-paths", {
        method: "POST",
        body: input
      });
      const lag = extractLag(res.status, res.body);
      if (lag) return { lag };
      if (!res.ok) {
        return { error: errorMessage(res.body, `Connection path query failed (HTTP ${res.status}).`) };
      }
      return { data: res.body };
    },

    async explainOntologyQuery(input) {
      const res = await requestJson<QueryExplainApiResponse>("/api/ontology/query-explain", {
        method: "POST",
        body: input
      });
      const lag = extractLag(res.status, res.body);
      if (lag) return { lag };
      if (!res.ok) {
        return { error: errorMessage(res.body, `Query explain failed (HTTP ${res.status}).`) };
      }
      return { data: res.body };
    },

    async executeKnowledgeCommand(body) {
      const res = await requestJson<unknown>("/api/ontology/commands", {
        method: "POST",
        body
      });
      if (!res.ok) {
        return { ok: false, message: errorMessage(res.body, `Knowledge command blocked (HTTP ${res.status}).`) };
      }
      return { ok: true, message: "Human graph review recorded to append-only ledger." };
    },

    async previewReportExport(packet) {
      const res = await requestJson<ReportExportResult>("/api/reports/export/preview", {
        method: "POST",
        body: { packet }
      });
      return res.body;
    },

    async recordReportExportChecklist(input) {
      const res = await requestJson<ReportExportResult>("/api/reports/export/checklist", {
        method: "POST",
        body: input
      });
      return res.body;
    },

    async generateReportExport(input) {
      const res = await requestJson<ReportExportResult>("/api/reports/export", {
        method: "POST",
        body: input
      });
      return res.body;
    }
  };
  return Object.freeze(client);
}
