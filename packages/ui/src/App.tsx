import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IdentifierHubKind } from "../../ontology/src/helix-bridge.js";
import type { KnowledgeWorkspaceDto } from "../../ontology/src/knowledge-projection.js";
import type { PrrWorkspaceDto } from "../../prr/src/read-api.js";
import type {
  AgentApprovalCockpitDto,
  AgentCockpitDto,
  AgentStatusDto
} from "./agent/agent-types.js";
import type { EvidenceWorkspaceDto } from "./evidence/evidence-types.js";
import type {
  IngestionJobDto,
  IngestionSourceDto,
  IngestionWorkspaceDto
} from "./ingestion/ingestion-types.js";
import type { OntologyWorkspaceDto } from "./ontology/ontology-types.js";
import { CorpusView } from "./magi/CorpusView.js";
import { createMagiApiClient } from "./magi/magi-api.js";
import { MagiShell, type TriCoreSummary } from "./magi/MagiShell.js";
import type {
  HelixLagState,
  HelixRebuildStatusDto,
  MagiApiClient,
  MagiViewId,
  WorkspaceConnectionStatus
} from "./magi/magi-types.js";
import { PrrGraphView } from "./magi/PrrGraphView.js";
import { ReaderView } from "./magi/ReaderView.js";
import { SpecialistsView } from "./magi/SpecialistsView.js";

export interface AppProps {
  readonly api?: MagiApiClient;
  readonly initialView?: MagiViewId;
  readonly rebuildPollIntervalMs?: number;
}

interface ParsedHash {
  readonly view: MagiViewId;
  readonly evidenceId?: string | undefined;
  readonly extractionId?: string | undefined;
  readonly passageIndex?: number | undefined;
}

function parseHash(hash: string): ParsedHash {
  const cleaned = hash.replace(/^#/, "");
  const readerMatch = /^(?:reader|evidence)\/(ev_[A-Za-z0-9_-]+)(?:\/([^/]+)(?:\/(\d+))?)?$/.exec(cleaned);
  if (readerMatch) {
    return {
      view: "reader",
      ...(readerMatch[1] ? { evidenceId: readerMatch[1] } : {}),
      ...(readerMatch[2] ? { extractionId: readerMatch[2] } : {}),
      ...(readerMatch[3] ? { passageIndex: Number(readerMatch[3]) } : {})
    };
  }
  if (cleaned === "reader" || cleaned === "specialists" || cleaned === "prr" || cleaned === "corpus") {
    return { view: cleaned };
  }
  return { view: "corpus" };
}

export function App({ api: injectedApi, initialView, rebuildPollIntervalMs = 2000 }: AppProps = {}) {
  const authTokenRef = useRef<string | undefined>(undefined);
  const [hasAuthToken, setHasAuthToken] = useState(false);
  const [authError, setAuthError] = useState<string | undefined>();

  const api = useMemo(
    () =>
      injectedApi ??
      createMagiApiClient({
        getAuthToken: () => authTokenRef.current
      }),
    [injectedApi]
  );

  const initialHash = useMemo(
    () => (typeof window === "undefined" ? { view: initialView ?? "corpus" as MagiViewId } : parseHash(window.location.hash)),
    [initialView]
  );

  const [activeView, setActiveView] = useState<MagiViewId>(initialView ?? initialHash.view);
  const [selectedEvidenceId, setSelectedEvidenceId] = useState<string | undefined>(initialHash.evidenceId);
  const [selectedExtractionId, setSelectedExtractionId] = useState<string | undefined>(initialHash.extractionId);
  const [highlightedPassageIndex, setHighlightedPassageIndex] = useState<number | undefined>(initialHash.passageIndex);
  const [initialHubQuery, setInitialHubQuery] = useState<{ readonly hubKind: IdentifierHubKind; readonly value: string } | undefined>();

  const [workspaceStatus, setWorkspaceStatus] = useState<WorkspaceConnectionStatus>({ state: "checking" });
  const [evidenceWorkspace, setEvidenceWorkspace] = useState<EvidenceWorkspaceDto | undefined>();
  const [evidenceLoading, setEvidenceLoading] = useState(false);
  const [evidenceError, setEvidenceError] = useState<string | undefined>();

  const [ingestionWorkspace, setIngestionWorkspace] = useState<IngestionWorkspaceDto | undefined>();
  const [ingestionSources, setIngestionSources] = useState<readonly IngestionSourceDto[]>([]);
  const [ingestionJobs, setIngestionJobs] = useState<readonly IngestionJobDto[]>([]);

  const [agentStatus, setAgentStatus] = useState<AgentStatusDto | undefined>();
  const [agentCockpit, setAgentCockpit] = useState<AgentCockpitDto | undefined>();
  const [agentApprovals, setAgentApprovals] = useState<AgentApprovalCockpitDto | undefined>();

  const [requestsWorkspace, setRequestsWorkspace] = useState<PrrWorkspaceDto | undefined>();
  const [requestsLoading, setRequestsLoading] = useState(false);
  const [requestsError, setRequestsError] = useState<string | undefined>();

  const [ontologyWorkspace, setOntologyWorkspace] = useState<OntologyWorkspaceDto | undefined>();
  const [knowledgeWorkspace, setKnowledgeWorkspace] = useState<KnowledgeWorkspaceDto | undefined>();
  const [helixLag, setHelixLag] = useState<HelixLagState | undefined>();
  const [rebuildStarting, setRebuildStarting] = useState(false);
  const [rebuildStatus, setRebuildStatus] = useState<HelixRebuildStatusDto | undefined>();
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const rebuildingHelix = rebuildStarting || rebuildStatus?.status === "running";

  useEffect(() => {
    function onHashChange() {
      const parsed = parseHash(window.location.hash);
      setActiveView(parsed.view);
      if (parsed.evidenceId) {
        setSelectedEvidenceId(parsed.evidenceId);
        setSelectedExtractionId(parsed.extractionId);
        setHighlightedPassageIndex(parsed.passageIndex);
      }
    }
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const loadWorkspaceAndCorpus = useCallback(async () => {
    setEvidenceLoading(true);
    setEvidenceError(undefined);
    const [statusResult, evidenceResult, ingestionResult] = await Promise.allSettled([
      api.loadWorkspaceStatus(),
      api.loadEvidenceWorkspace(),
      api.loadIngestionState()
    ]);

    if (statusResult.status === "fulfilled") {
      setWorkspaceStatus(statusResult.value);
    }
    if (evidenceResult.status === "fulfilled") {
      setEvidenceWorkspace(evidenceResult.value);
    } else {
      setEvidenceError(
        evidenceResult.reason instanceof Error
          ? evidenceResult.reason.message
          : "Evidence workspace unavailable."
      );
    }
    if (ingestionResult.status === "fulfilled") {
      setIngestionWorkspace(ingestionResult.value.workspace);
      setIngestionSources(ingestionResult.value.sources);
      setIngestionJobs(ingestionResult.value.jobs);
    }
    setEvidenceLoading(false);
  }, [api]);

  const loadAgentState = useCallback(async () => {
    try {
      const bundle = await api.loadAgentBundle();
      setAgentStatus(bundle.status);
      setAgentCockpit(bundle.cockpit);
      setAgentApprovals(bundle.approvals);
    } catch {
      setAgentStatus(undefined);
    }
  }, [api]);

  const loadPrrAndGraphState = useCallback(async () => {
    setRequestsLoading(true);
    setRequestsError(undefined);
    const [prrResult, ontoResult, knowResult, rebuildResult] = await Promise.allSettled([
      api.loadRequestsWorkspace(),
      api.loadOntologyWorkspace(),
      api.loadOntologyKnowledge(),
      api.getOntologyRebuildStatus()
    ]);

    if (prrResult.status === "fulfilled") {
      setRequestsWorkspace(prrResult.value);
    } else {
      setRequestsError(
        prrResult.reason instanceof Error ? prrResult.reason.message : "PRR workspace unavailable."
      );
    }

    let nextLag: HelixLagState | undefined;
    if (ontoResult.status === "fulfilled") {
      if (ontoResult.value.authRequired) {
        setOntologyWorkspace(undefined);
      } else if (ontoResult.value.lag) {
        nextLag = ontoResult.value.lag;
        setOntologyWorkspace(undefined);
      } else {
        setOntologyWorkspace(ontoResult.value.workspace);
      }
    }

    if (knowResult.status === "fulfilled") {
      if (knowResult.value.authRequired) {
        setKnowledgeWorkspace(undefined);
      } else if (knowResult.value.lag) {
        nextLag = nextLag ?? knowResult.value.lag;
        setKnowledgeWorkspace(undefined);
      } else {
        setKnowledgeWorkspace(knowResult.value.knowledge);
      }
    }
    setHelixLag(nextLag);

    if (rebuildResult.status === "fulfilled") {
      if (rebuildResult.value.authRequired) {
        setRebuildStatus(undefined);
      } else if (rebuildResult.value.status) {
        setRebuildStatus(rebuildResult.value.status);
      }
    }
    setRequestsLoading(false);
  }, [api]);

  useEffect(() => {
    void loadWorkspaceAndCorpus();
    void loadAgentState();
    void loadPrrAndGraphState();
  }, [loadWorkspaceAndCorpus, loadAgentState, loadPrrAndGraphState, reloadEpoch]);

  const rebuildRunning = rebuildStatus?.status === "running" && workspaceStatus.state !== "unauthenticated";

  useEffect(() => {
    if (!rebuildRunning) {
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      try {
        const res = await api.getOntologyRebuildStatus();
        if (cancelled) return;
        if (res.authRequired) {
          setRebuildStatus(undefined);
          return;
        }
        const job = res.status;
        if (!job) {
          setRebuildStatus(undefined);
          const failureMessage = res.message;
          if (failureMessage) {
            setHelixLag((current) => ({
              ...(current ?? {}),
              lagging: true,
              code: current?.code ?? "HELIX_UNAVAILABLE",
              message: failureMessage
            }));
          }
          return;
        }
        setRebuildStatus(job);
        if (job.status === "running") {
          timer = setTimeout(() => void poll(), rebuildPollIntervalMs);
          return;
        }
        if (job.status === "succeeded") {
          setHelixLag(undefined);
          setReloadEpoch((epoch) => epoch + 1);
        } else if (job.status === "failed") {
          setHelixLag((current) => ({
            ...(current ?? {}),
            lagging: true,
            code: job.errorCode === "HELIX_UNAVAILABLE" ? "HELIX_UNAVAILABLE" : (current?.code ?? "HELIX_PROJECTION_LAG"),
            message: job.message ?? "Helix projection rebuild failed."
          }));
        }
      } catch (error) {
        if (cancelled) return;
        setRebuildStatus(undefined);
        setHelixLag((current) => ({
          ...(current ?? {}),
          lagging: true,
          code: current?.code ?? "HELIX_UNAVAILABLE",
          message: error instanceof Error ? error.message : "Helix projection rebuild failed."
        }));
      }
    }

    timer = setTimeout(() => void poll(), rebuildPollIntervalMs);
    return () => {
      cancelled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    };
  }, [rebuildRunning, api, rebuildPollIntervalMs]);

  function handleSelectView(view: MagiViewId) {
    setActiveView(view);
    if (typeof window !== "undefined") {
      const targetHash = `#${view}`;
      if (window.location.hash !== targetHash) {
        window.history.pushState(null, "", targetHash);
      }
    }
  }

  function handleOpenInReader(evidenceId: string, extractionId?: string, passageIndex?: number) {
    setSelectedEvidenceId(evidenceId);
    setSelectedExtractionId(extractionId);
    setHighlightedPassageIndex(passageIndex);
    setActiveView("reader");
    if (typeof window !== "undefined") {
      const nextHash = extractionId
        ? `#reader/${evidenceId}/${extractionId}/${passageIndex ?? 0}`
        : `#reader/${evidenceId}`;
      window.history.pushState(null, "", nextHash);
    }
  }

  function handleJumpToGraphHub(hubKind: "contract" | "vendor" | "agency" | "prr", value: string) {
    setInitialHubQuery({ hubKind, value });
    handleSelectView("prr");
  }

  async function handleApplyAuthToken(token: string | undefined): Promise<boolean> {
    if (!token) {
      await api.clearLocalSession();
      authTokenRef.current = undefined;
      setHasAuthToken(false);
      setAuthError(undefined);
      setHelixLag(undefined);
      setRebuildStarting(false);
      setRebuildStatus(undefined);
      setReloadEpoch((epoch) => epoch + 1);
      return true;
    }

    const session = await api.establishLocalSession(token);
    if (!session.authenticated && (session.status === 401 || session.status === 403)) {
      authTokenRef.current = undefined;
      setHasAuthToken(false);
      setAuthError(session.message ?? "Authentication failed.");
      return false;
    }

    authTokenRef.current = token;
    setHasAuthToken(true);
    setAuthError(undefined);
    setReloadEpoch((epoch) => epoch + 1);
    return true;
  }

  async function handleRebuildHelix() {
    if (rebuildingHelix) {
      return;
    }
    setRebuildStarting(true);
    try {
      const res = await api.rebuildOntologyProjection();
      if (!res.ok) {
        setHelixLag((current) => ({
          ...(current ?? {}),
          lagging: true,
          code: current?.code ?? "HELIX_PROJECTION_LAG",
          message: res.message ?? "Helix projection rebuild failed."
        }));
        return;
      }
      const job = res.status;
      setRebuildStatus(job);
      if (job?.status === "succeeded") {
        setHelixLag(undefined);
        setReloadEpoch((epoch) => epoch + 1);
      } else if (job?.status === "failed") {
        setHelixLag((current) => ({
          ...(current ?? {}),
          lagging: true,
          code: job.errorCode === "HELIX_UNAVAILABLE" ? "HELIX_UNAVAILABLE" : (current?.code ?? "HELIX_PROJECTION_LAG"),
          message: job.message ?? res.message ?? "Helix projection rebuild failed."
        }));
      }
    } catch (error) {
      setHelixLag((current) => ({
        ...(current ?? {}),
        lagging: true,
        code: current?.code ?? "HELIX_PROJECTION_LAG",
        message: error instanceof Error ? error.message : "Helix projection rebuild failed."
      }));
    } finally {
      setRebuildStarting(false);
    }
  }

  const triCore = useMemo<TriCoreSummary>(() => {
    const unauthenticated = workspaceStatus.state === "unauthenticated";
    const helixState: TriCoreSummary["helixState"] = unauthenticated
      ? "amber"
      : rebuildingHelix
        ? "amber"
        : helixLag?.lagging
          ? "red"
          : ontologyWorkspace?.status === "ready"
            ? "green"
            : "amber";
    const helixValue = unauthenticated
      ? "AUTH REQ"
      : rebuildingHelix
        ? "REBUILDING..."
        : helixLag?.lagging
          ? `503 ${helixLag.code === "HELIX_PROJECTION_LAG" ? "LAG" : "OFFLINE"}`
          : ontologyWorkspace
            ? `SYNCED · HWM ${ontologyWorkspace.sourceHighWaterMark}`
            : "STANDBY";

    const pendingApprovals = agentApprovals?.summary.pendingCount ?? agentStatus?.pendingApprovalCount ?? 0;
    const specialistsState: TriCoreSummary["specialistsState"] =
      pendingApprovals > 0
        ? "red"
        : agentStatus?.identityLifecycle.state === "ready"
          ? "green"
          : "amber";
    const specialistsValue =
      pendingApprovals > 0
        ? `${pendingApprovals} APPROVAL REQ`
        : agentStatus
          ? `READY · ${agentStatus.runs.length} RUNS`
          : "STANDBY";

    const items = evidenceWorkspace?.items ?? [];
    const quarantined = items.filter((item) => item.quarantined || item.tombstoned).length;
    const overdue = (requestsWorkspace?.cards ?? []).filter((card) => card.dueState === "overdue").length;
    const unreviewed = items.filter((item) => item.governanceTags.length === 0).length;
    const governanceState: TriCoreSummary["governanceState"] =
      quarantined > 0 || overdue > 0 ? "red" : unreviewed > 0 ? "amber" : "green";
    const governanceValue = `${quarantined} QUAR · ${overdue} OVERDUE`;

    return {
      helixState,
      helixValue,
      specialistsState,
      specialistsValue,
      governanceState,
      governanceValue
    };
  }, [workspaceStatus.state, rebuildingHelix, helixLag, ontologyWorkspace, agentApprovals, agentStatus, evidenceWorkspace, requestsWorkspace]);

  return (
    <MagiShell
      activeView={activeView}
      onSelectView={handleSelectView}
      workspaceStatus={workspaceStatus}
      triCore={triCore}
      helixLag={helixLag}
      rebuildingHelix={rebuildingHelix}
      onRebuildHelix={() => void handleRebuildHelix()}
      hasAuthToken={hasAuthToken}
      authError={authError}
      onApplyAuthToken={handleApplyAuthToken}
      onRefreshAll={() => setReloadEpoch((epoch) => epoch + 1)}
    >
      {activeView === "corpus" ? (
        <CorpusView
          api={api}
          evidenceWorkspace={evidenceWorkspace}
          evidenceLoading={evidenceLoading}
          evidenceError={evidenceError}
          ingestionWorkspace={ingestionWorkspace}
          ingestionSources={ingestionSources}
          ingestionJobs={ingestionJobs}
          onOpenInReader={handleOpenInReader}
          onWorkspaceUpdated={setEvidenceWorkspace}
          onReloadCorpus={() => void loadWorkspaceAndCorpus()}
        />
      ) : null}

      {activeView === "reader" ? (
        <ReaderView
          api={api}
          evidenceWorkspace={evidenceWorkspace}
          selectedEvidenceId={selectedEvidenceId}
          selectedExtractionId={selectedExtractionId}
          highlightedPassageIndex={highlightedPassageIndex}
          onSelectEvidence={(id, extId, pIdx) => {
            setSelectedEvidenceId(id);
            setSelectedExtractionId(extId);
            setHighlightedPassageIndex(pIdx);
          }}
          onWorkspaceUpdated={setEvidenceWorkspace}
          onJumpToGraphHub={handleJumpToGraphHub}
        />
      ) : null}

      {activeView === "specialists" ? (
        <SpecialistsView
          api={api}
          agentStatus={agentStatus}
          agentCockpit={agentCockpit}
          agentApprovals={agentApprovals}
          evidenceWorkspace={evidenceWorkspace}
          requestsWorkspace={requestsWorkspace}
          onOpenInReader={handleOpenInReader}
          onReloadAgent={() => void loadAgentState()}
        />
      ) : null}

      {activeView === "prr" ? (
        <PrrGraphView
          api={api}
          requestsWorkspace={requestsWorkspace}
          requestsLoading={requestsLoading}
          requestsError={requestsError}
          ontologyWorkspace={ontologyWorkspace}
          knowledgeWorkspace={knowledgeWorkspace}
          evidenceWorkspace={evidenceWorkspace}
          initialHubQuery={initialHubQuery}
          onOpenInReader={(id) => handleOpenInReader(id)}
          onRequestsUpdated={setRequestsWorkspace}
          onHelixLag={setHelixLag}
          onReloadAll={() => setReloadEpoch((epoch) => epoch + 1)}
        />
      ) : null}
    </MagiShell>
  );
}
