import {
  validateKnowledgeEvent,
  type AppendableKnowledgeEvent,
  type KnowledgeEvent
} from "../../../ontology/src/contracts.js";
import {
  buildDraftRequestEvents,
  buildDraftRequestCreatedEvent,
  resolveJurisdictionPack,
  type ActorRef,
  type CreateDraftRequestInput
} from "../../../prr/src/draft-events.js";
import { buildPrrProjection } from "../../../prr/src/projection.js";
import {
  buildPrrWorkspaceDto,
  prrWorkspaceDtoLegalEscalationGateCheckIds,
  prrWorkspaceDtoLaneOrder,
  prrWorkspaceDtoSendGateCheckIds,
  type PrrWorkspaceDto
} from "../../../prr/src/read-api.js";
import {
  approveElectedOfficialEscalation,
  approveFeeChallenge,
  draftElectedOfficialEscalation,
  draftFeeChallenge,
  importSubmittedRequests,
  linkRequestEvidence,
  recordAgencyResponse,
  recordFeeEstimate,
  recordStatusTransition,
  type PrrLifecycleActionResult
} from "../../../prr/src/recorded-lifecycle.js";
import { prrWorkspaceSeedEvents } from "../../../prr/src/workspace-seed.js";

export type RequestsAdapterNow = string | (() => string);

export type RequestsCreateDraftInput = CreateDraftRequestInput;

export type RequestsCreateDraftFailedStep =
  | "validate-input"
  | "append-request"
  | "estimate-deadline"
  | "append-deadline";

export interface RequestsDraftDiagnostic {
  readonly message: string;
  readonly allowedRepairActions: readonly string[];
}

export type RequestsCreateDraftResult =
  | {
      readonly ok: true;
      readonly prrRequestId: string;
      readonly committedEventIds: readonly string[];
      readonly workspace: PrrWorkspaceDto;
    }
  | {
      readonly ok: false;
      readonly failedStep: RequestsCreateDraftFailedStep;
      readonly committedEventIds: readonly string[];
      readonly diagnostic: RequestsDraftDiagnostic;
      readonly workspace: PrrWorkspaceDto;
      readonly workspaceStale?: true;
    };

export interface RequestsWorkspaceAdapter {
  loadRequestsWorkspace(): Promise<PrrWorkspaceDto>;
  createDraftRequest(input: RequestsCreateDraftInput): Promise<RequestsCreateDraftResult>;
}

export interface RequestsLifecycleAdapter {
  importSubmittedRequests(input: unknown): Promise<PrrLifecycleActionResult>;
  recordAgencyResponse(input: unknown): Promise<PrrLifecycleActionResult>;
  recordFeeEstimate(input: unknown): Promise<PrrLifecycleActionResult>;
  linkRequestEvidence(input: unknown): Promise<PrrLifecycleActionResult>;
  recordStatusTransition(input: unknown): Promise<PrrLifecycleActionResult>;
  draftFeeChallenge(input: unknown): Promise<PrrLifecycleActionResult>;
  draftElectedOfficialEscalation(input: unknown): Promise<PrrLifecycleActionResult>;
  approveFeeChallenge(input: unknown): Promise<PrrLifecycleActionResult>;
  approveElectedOfficialEscalation(input: unknown): Promise<PrrLifecycleActionResult>;
}

export interface LocalReplayRequestsAdapter extends RequestsWorkspaceAdapter, RequestsLifecycleAdapter {
  readEventsForTest(): readonly KnowledgeEvent[];
}

export interface LocalReplayRequestsAdapterOptions {
  readonly actor?: ActorRef;
  readonly now?: RequestsAdapterNow;
  readonly requestIdFactory?: () => string;
  readonly idFactory?: () => string;
}

export interface StaticRequestsAdapterOptions {
  readonly createDraftResult?:
    | RequestsCreateDraftResult
    | ((input: RequestsCreateDraftInput) => RequestsCreateDraftResult | Promise<RequestsCreateDraftResult>);
}

export interface HttpRequestsAdapterOptions {
  readonly baseUrl?: string;
  readonly authToken?: string;
  readonly credentials?: RequestCredentials;
  readonly fetcher?: typeof fetch;
}

const defaultActor: ActorRef = Object.freeze({
  id: "actor_ui_local",
  kind: "human",
  label: "Local UI user"
});

const draftDiagnostics: Record<RequestsCreateDraftFailedStep, RequestsDraftDiagnostic> = Object.freeze({
  "validate-input": Object.freeze({
    message: "Draft creation input did not match the request event contract. Review the required fields and try again.",
    allowedRepairActions: Object.freeze(["review draft request input"])
  }),
  "append-request": Object.freeze({
    message: "Draft creation could not start because the request stream already exists. Reload Requests and try again.",
    allowedRepairActions: Object.freeze(["reload Requests", "create a new draft"])
  }),
  "estimate-deadline": Object.freeze({
    message: "Draft creation could not estimate a deadline for the selected jurisdiction pack.",
    allowedRepairActions: Object.freeze(["select a supported jurisdiction pack", "retry deadline estimate"])
  }),
  "append-deadline": Object.freeze({
    message: "Draft was created, but the deadline estimate could not be committed. Reload Requests to inspect the draft.",
    allowedRepairActions: Object.freeze(["reload Requests", "retry deadline estimate"])
  })
});
const validLaneIds = new Set<string>(prrWorkspaceDtoLaneOrder);
const validSeverities = new Set(["low", "medium", "high", "critical"]);
const validDueStates = new Set(["none", "upcoming", "overdue"]);
const validPrrStatuses = new Set([
  "draft",
  "sent",
  "acknowledged",
  "inNegotiation",
  "awaitingProduction",
  "partiallyProduced",
  "produced",
  "denied",
  "appealed",
  "closed"
]);
const validActionPacketKinds = new Set([
  "review-draft",
  "wait",
  "follow-up",
  "review-fee-scope",
  "intake-production",
  "legal-review"
]);
const validEvidencePacketKinds = new Set([
  "outbound-correspondence",
  "inbound-correspondence",
  "fee",
  "scope",
  "production",
  "denial",
  "legal-escalation"
]);
const validCorrespondenceProviders = new Set(["gmail", "imap-smtp", "himalaya"]);
const validDeadlineConfidences = new Set(["statutory", "workflow"]);
const validStallingSignalKinds = new Set([
  "deadline-breached",
  "repeated-vague-delays",
  "high-fee-estimate",
  "unitemized-fee-estimate",
  "silence-after-followup",
  "narrowing-pressure",
  "exemption-review-needed"
]);

export function createLocalReplayRequestsAdapter(
  seedEvents: readonly KnowledgeEvent[],
  options: LocalReplayRequestsAdapterOptions = {}
): LocalReplayRequestsAdapter {
  const events = seedEvents.map((event) => structuredClone(event));
  const usedEventIds = new Set(events.map((event) => event.id));
  const now = options.now ?? (() => new Date().toISOString());
  const actor = options.actor ?? defaultActor;
  let nextGeneratedRequestId = 1;
  const requestIdFactory =
    options.requestIdFactory ??
    (() => {
      const requestNumber = nextGeneratedRequestId;
      nextGeneratedRequestId += 1;
      return `prr_draft_${normalizeIdentifierPart(currentTimestamp(now))}_${requestNumber}`;
    });

  function buildWorkspace(generatedAt: string): PrrWorkspaceDto {
    return buildPrrWorkspaceDto(buildPrrProjection(events), { now: generatedAt });
  }

  async function createDraftRequest(input: RequestsCreateDraftInput): Promise<RequestsCreateDraftResult> {
    const occurredAt = currentTimestamp(now);
    const receivedAt = normalizeOptionalInput(input.receivedAt);
    const prrRequestId = requestIdFactory();
    if (nextStreamSequence(events, prrRequestId) !== 1) {
      return createFailure("append-request", [], diagnosticForStep("append-request"), occurredAt);
    }

    let appendableEvents: {
      readonly requestCreated: AppendableKnowledgeEvent<"prr.request.created">;
      readonly deadlineEstimated?: AppendableKnowledgeEvent<"prr.deadline.estimated">;
    };

    try {
      const eventInput = { ...input, prrRequestId, actor, occurredAt };
      if (receivedAt === undefined) {
        resolveJurisdictionPack(input.jurisdictionPack);
        appendableEvents = { requestCreated: buildDraftRequestCreatedEvent(eventInput) };
      } else {
        appendableEvents = buildDraftRequestEvents({ ...eventInput, receivedAt });
      }
    } catch (error) {
      return createFailure(
        "estimate-deadline",
        [],
        diagnosticForStep("estimate-deadline"),
        occurredAt
      );
    }

    let committedCreated: KnowledgeEvent;
    try {
      committedCreated = commitAppendableEvent(
        appendableEvents.requestCreated,
        reserveEventId(options.idFactory, usedEventIds),
        1
      );
    } catch (error) {
      return createFailure("validate-input", [], diagnosticForStep("validate-input"), occurredAt);
    }

    if (appendableEvents.deadlineEstimated === undefined) {
      return Object.freeze({
        ok: true,
        prrRequestId,
        committedEventIds: Object.freeze([committedCreated.id]),
        workspace: buildWorkspace(occurredAt)
      });
    }

    try {
      const committedDeadline = commitAppendableEvent(
        {
          ...appendableEvents.deadlineEstimated,
          context: {
            ...appendableEvents.deadlineEstimated.context,
            causationId: committedCreated.id
          }
        },
        reserveEventId(options.idFactory, usedEventIds),
        2
      );

      return Object.freeze({
        ok: true,
        prrRequestId,
        committedEventIds: Object.freeze([committedCreated.id, committedDeadline.id]),
        workspace: buildWorkspace(occurredAt)
      });
    } catch (error) {
      return createFailure(
        "append-deadline",
        [committedCreated.id],
        diagnosticForStep("append-deadline"),
        occurredAt
      );
    }
  }

  function commitAppendableEvent(
    appendable: AppendableKnowledgeEvent,
    id: string,
    sequence: number
  ): KnowledgeEvent {
    const nextSequence = nextStreamSequence(events, appendable.streamId);
    if (nextSequence !== sequence) {
      throw new Error(
        `Concurrency conflict for ${appendable.streamId}: expected sequence ${sequence}, next sequence ${nextSequence}`
      );
    }

    const committed = {
      ...appendable,
      id,
      sequence
    } as KnowledgeEvent;
    const validation = validateKnowledgeEvent(committed);
    if (!validation.success) {
      throw new Error(validation.error.message);
    }

    events.push(structuredClone(committed));
    return committed;
  }

  function createFailure(
    failedStep: RequestsCreateDraftFailedStep,
    committedEventIds: readonly string[],
    diagnostic: RequestsDraftDiagnostic,
    generatedAt: string
  ): RequestsCreateDraftResult {
    return Object.freeze({
      ok: false,
      failedStep,
      committedEventIds: Object.freeze([...committedEventIds]),
      diagnostic,
      workspace: buildWorkspace(generatedAt)
    });
  }

  const ledger = replayLedger(events, () => reserveEventId(options.idFactory, usedEventIds));
  function lifecycleDependencies() {
    return { ledger, actor, now: currentTimestamp(now) };
  }

  return Object.freeze({
    async loadRequestsWorkspace() {
      return buildWorkspace(currentTimestamp(now));
    },
    createDraftRequest,
    importSubmittedRequests(input: unknown) {
      return importSubmittedRequests(lifecycleDependencies(), input);
    },
    recordAgencyResponse(input: unknown) {
      return recordAgencyResponse(lifecycleDependencies(), input);
    },
    recordFeeEstimate(input: unknown) {
      return recordFeeEstimate(lifecycleDependencies(), input);
    },
    linkRequestEvidence(input: unknown) {
      return linkRequestEvidence(lifecycleDependencies(), input);
    },
    recordStatusTransition(input: unknown) {
      return recordStatusTransition(lifecycleDependencies(), input);
    },
    draftFeeChallenge(input: unknown) {
      return draftFeeChallenge(lifecycleDependencies(), input);
    },
    draftElectedOfficialEscalation(input: unknown) {
      return draftElectedOfficialEscalation(lifecycleDependencies(), input);
    },
    approveFeeChallenge(input: unknown) {
      return approveFeeChallenge(lifecycleDependencies(), input);
    },
    approveElectedOfficialEscalation(input: unknown) {
      return approveElectedOfficialEscalation(lifecycleDependencies(), input);
    },
    readEventsForTest() {
      return Object.freeze(events.map((event) => structuredClone(event)));
    }
  });
}

export function createStaticRequestsAdapter(
  workspace: PrrWorkspaceDto,
  options: StaticRequestsAdapterOptions = {}
): RequestsWorkspaceAdapter & RequestsLifecycleAdapter {
  let currentWorkspace = workspace;

  return Object.freeze({
    async loadRequestsWorkspace() {
      return currentWorkspace;
    },
    async importSubmittedRequests() {
      return unsupportedLifecycle("import", currentWorkspace);
    },
    async recordAgencyResponse() {
      return unsupportedLifecycle("response", currentWorkspace);
    },
    async recordFeeEstimate() {
      return unsupportedLifecycle("fee", currentWorkspace);
    },
    async linkRequestEvidence() {
      return unsupportedLifecycle("link-evidence", currentWorkspace);
    },
    async recordStatusTransition() {
      return unsupportedLifecycle("transition", currentWorkspace);
    },
    async draftFeeChallenge() {
      return unsupportedLifecycle("draft-fee-challenge", currentWorkspace);
    },
    async draftElectedOfficialEscalation() {
      return unsupportedLifecycle("draft-escalation", currentWorkspace);
    },
    async approveFeeChallenge() {
      return unsupportedLifecycle("approve-fee-challenge", currentWorkspace);
    },
    async approveElectedOfficialEscalation() {
      return unsupportedLifecycle("approve-escalation", currentWorkspace);
    },
    async createDraftRequest(input: RequestsCreateDraftInput) {
      const result =
        typeof options.createDraftResult === "function"
          ? await options.createDraftResult(input)
          : options.createDraftResult ??
            Object.freeze({
              ok: false,
              failedStep: "append-request",
              committedEventIds: Object.freeze([]),
              diagnostic: Object.freeze({
                message: "This Requests adapter cannot create draft requests.",
                allowedRepairActions: Object.freeze(["use a replay-capable Requests adapter"])
              }),
              workspace: currentWorkspace
            });

      currentWorkspace = result.workspace;
      return result;
    }
  });
}

export function createHttpRequestsAdapter(
  options: HttpRequestsAdapterOptions = {}
): RequestsWorkspaceAdapter & RequestsLifecycleAdapter {
  const baseUrl = options.baseUrl ?? "";
  const credentials = options.credentials ?? "same-origin";
  const fetcher = options.fetcher ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));

  return Object.freeze({
    async loadRequestsWorkspace() {
      let response: Response;
      try {
        response = await fetcher(`${baseUrl}/api/requests/workspace`, {
          credentials,
          headers: authHeaders(options.authToken),
          method: "GET"
        });
      } catch (error) {
        throw new Error("Requests runtime request failed.");
      }
      if (!response.ok) {
        throw new Error(`Requests runtime returned HTTP ${response.status}.`);
      }

      try {
        const workspace = workspaceDtoFromJson(await response.json());
        if (workspace === undefined) {
          throw new Error("invalid workspace payload");
        }
        return workspace;
      } catch (error) {
        throw new Error(
          error instanceof SyntaxError
            ? "Requests runtime returned invalid workspace JSON."
            : "Requests runtime returned invalid workspace payload."
        );
      }
    },
    async createDraftRequest(input: RequestsCreateDraftInput) {
      let response: Response;
      try {
        response = await fetcher(`${baseUrl}/api/requests/drafts`, {
          body: JSON.stringify(input),
          credentials,
          headers: {
            ...authHeaders(options.authToken),
            "content-type": "application/json"
          },
          method: "POST"
        });
      } catch (error) {
        return httpFailure("request failed", await safeWorkspaceFallback());
      }

      if (!response.ok) {
        return httpFailure(`HTTP ${response.status}`, await safeWorkspaceFallback());
      }

      try {
        const result = createDraftResultFromJson(await response.json());
        if (result === undefined) {
          return httpFailure("invalid draft result", await safeWorkspaceFallback());
        }
        return sanitizeCreateDraftResult(result);
      } catch (error) {
        return httpFailure("invalid JSON", await safeWorkspaceFallback());
      }
    },
    importSubmittedRequests(input: unknown) {
      return postLifecycle("/api/requests/lifecycle/import", input);
    },
    recordAgencyResponse(input: unknown) {
      return postLifecycle("/api/requests/lifecycle/responses", input);
    },
    recordFeeEstimate(input: unknown) {
      return postLifecycle("/api/requests/lifecycle/fees", input);
    },
    linkRequestEvidence(input: unknown) {
      return postLifecycle("/api/requests/lifecycle/evidence-links", input);
    },
    recordStatusTransition(input: unknown) {
      return postLifecycle("/api/requests/lifecycle/transitions", input);
    },
    draftFeeChallenge(input: unknown) {
      return postLifecycle("/api/requests/lifecycle/fee-challenge-drafts", input);
    },
    draftElectedOfficialEscalation(input: unknown) {
      return postLifecycle("/api/requests/lifecycle/escalation-drafts", input);
    },
    approveFeeChallenge(input: unknown) {
      return postLifecycle("/api/requests/lifecycle/fee-challenge-approvals", input);
    },
    approveElectedOfficialEscalation(input: unknown) {
      return postLifecycle("/api/requests/lifecycle/escalation-approvals", input);
    }
  });

  async function postLifecycle(path: string, input: unknown): Promise<PrrLifecycleActionResult> {
    try {
      const response = await fetcher(`${baseUrl}${path}`, {
        body: JSON.stringify(input),
        credentials,
        headers: {
          ...authHeaders(options.authToken),
          "content-type": "application/json"
        },
        method: "POST"
      });
      if (!response.ok) {
        return lifecycleFailure(`HTTP ${response.status}`, await safeWorkspaceFallback());
      }
      const parsed = lifecycleResultFromJson(await response.json());
      if (parsed === undefined) {
        return lifecycleFailure("invalid lifecycle result", await safeWorkspaceFallback());
      }
      return parsed;
    } catch {
      return lifecycleFailure("request failed", await safeWorkspaceFallback());
    }
  }
}

export const httpRequestsAdapter = createHttpRequestsAdapter();

export const localReplayRequestsAdapter = createLocalReplayRequestsAdapter(prrWorkspaceSeedEvents);

export function loadRequestsWorkspace(): Promise<PrrWorkspaceDto> {
  return localReplayRequestsAdapter.loadRequestsWorkspace();
}

function authHeaders(authToken: string | undefined): Record<string, string> {
  return authToken === undefined ? {} : { authorization: `Bearer ${authToken}` };
}

async function safeWorkspaceFallback(): Promise<PrrWorkspaceDto> {
  return buildPrrWorkspaceDto(buildPrrProjection([]), { now: new Date().toISOString() });
}

function unsupportedLifecycle(action: string, workspace: PrrWorkspaceDto): PrrLifecycleActionResult {
  return {
    ok: false,
    action,
    externalEffect: "none",
    autonomousSend: false,
    approvalRequired: false,
    committedEventIds: [],
    workspace,
    diagnostic: {
      message: "This Requests adapter cannot record PRR lifecycle actions.",
      allowedRepairActions: ["use the local runtime Requests adapter"]
    }
  };
}

function lifecycleFailure(reason: string, workspace: PrrWorkspaceDto): PrrLifecycleActionResult {
  return {
    ok: false,
    action: "import",
    externalEffect: "none",
    autonomousSend: false,
    approvalRequired: false,
    committedEventIds: [],
    workspace,
    diagnostic: {
      message: `Requests runtime returned ${reason}.`,
      allowedRepairActions: ["reload Requests", "check the local runtime"]
    }
  };
}

function lifecycleResultFromJson(value: unknown): PrrLifecycleActionResult | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const body = value as Record<string, unknown>;
  if (
    typeof body.ok !== "boolean" ||
    typeof body.action !== "string" ||
    body.externalEffect !== "none" ||
    body.autonomousSend !== false ||
    typeof body.approvalRequired !== "boolean" ||
    !Array.isArray(body.committedEventIds) ||
    body.committedEventIds.some((id) => typeof id !== "string")
  ) {
    return undefined;
  }
  const workspace = workspaceDtoFromJson(body.workspace);
  if (workspace === undefined) {
    return undefined;
  }
  const packet = body.packet === undefined ? undefined : reviewPacketFromJson(body.packet);
  if (body.packet !== undefined && packet === undefined) {
    return undefined;
  }
  const diagnostic = lifecycleDiagnosticFromJson(body.diagnostic);
  if (body.diagnostic !== undefined && diagnostic === undefined) {
    return undefined;
  }
  return {
    ok: body.ok,
    action: body.action,
    externalEffect: "none",
    autonomousSend: false,
    approvalRequired: body.approvalRequired,
    committedEventIds: body.committedEventIds.filter((id): id is string => typeof id === "string"),
    workspace,
    ...(typeof body.projectedStatus === "string" ? { projectedStatus: body.projectedStatus } : {}),
    ...(packet === undefined ? {} : { packet }),
    ...(diagnostic === undefined ? {} : { diagnostic })
  };
}

function reviewPacketFromJson(value: unknown) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const body = value as Record<string, unknown>;
  if (
    (body.packetKind !== "fee-challenge" && body.packetKind !== "elected-official-escalation") ||
    typeof body.draftId !== "string" ||
    typeof body.prrRequestId !== "string" ||
    typeof body.title !== "string" ||
    typeof body.addressee !== "string" ||
    typeof body.body !== "string" ||
    body.status !== "draft-for-human-review" ||
    body.externalEffect !== "none" ||
    body.approvalRequired !== true ||
    body.sent !== false ||
    !Array.isArray(body.evidenceIds) ||
    !Array.isArray(body.citations)
  ) {
    return undefined;
  }
  return body as unknown as PrrLifecycleActionResult["packet"];
}

function lifecycleDiagnosticFromJson(value: unknown): PrrLifecycleActionResult["diagnostic"] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const body = value as Record<string, unknown>;
  if (typeof body.message !== "string" || !Array.isArray(body.allowedRepairActions)) {
    return undefined;
  }
  return {
    message: body.message,
    allowedRepairActions: body.allowedRepairActions.filter((item): item is string => typeof item === "string")
  };
}

function replayLedger(events: KnowledgeEvent[], idFactory: () => string) {
  return {
    async readAll() {
      return events.map((event) => structuredClone(event));
    },
    async readStream(streamId: string) {
      return events.filter((event) => event.streamId === streamId).map((event) => structuredClone(event));
    },
    async append(event: AppendableKnowledgeEvent, options?: { readonly expectedNextSequence?: number }) {
      const sequence = nextStreamSequence(events, event.streamId);
      if (options?.expectedNextSequence !== undefined && options.expectedNextSequence !== sequence) {
        throw new Error(
          `Concurrency conflict for ${event.streamId}: expected sequence ${options.expectedNextSequence}, next sequence ${sequence}`
        );
      }
      const committed = {
        ...structuredClone(event),
        id: idFactory(),
        sequence
      } as KnowledgeEvent;
      const validation = validateKnowledgeEvent(committed);
      if (!validation.success) {
        throw new Error(validation.error.message);
      }
      events.push(structuredClone(validation.data));
      return structuredClone(validation.data);
    }
  };
}

async function httpFailure(reason: string, workspace: PrrWorkspaceDto): Promise<RequestsCreateDraftResult> {
  return Object.freeze({
    ok: false,
    failedStep: "append-request",
    committedEventIds: Object.freeze([]),
    diagnostic: Object.freeze({
      message: `Requests runtime returned ${reason}.`,
      allowedRepairActions: Object.freeze(["reload Requests", "check the local runtime"])
    }),
    workspace,
    workspaceStale: true
  });
}

function sanitizeCreateDraftResult(result: RequestsCreateDraftResult): RequestsCreateDraftResult {
  if (result.ok) {
    return result;
  }

  return Object.freeze({
    ...result,
    diagnostic: Object.freeze({
      message: "Requests runtime returned a failure result.",
      allowedRepairActions: Object.freeze(["retry request creation"])
    })
  });
}

function createDraftResultFromJson(value: unknown): RequestsCreateDraftResult | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }

  const workspace = workspaceDtoFromJson(value.workspace);
  const committedEventIds = stringArrayFromJson(value.committedEventIds);
  if (workspace === undefined || committedEventIds === undefined) {
    return undefined;
  }

  if (value.ok === true) {
    if (!isNonEmptyString(value.prrRequestId)) {
      return undefined;
    }
    return Object.freeze({
      ok: true,
      prrRequestId: value.prrRequestId,
      committedEventIds: Object.freeze(committedEventIds),
      workspace
    });
  }

  if (value.ok !== false || !isFailedStep(value.failedStep)) {
    return undefined;
  }

  const diagnostic = diagnosticFromJson(value.diagnostic);
  if (diagnostic === undefined) {
    return undefined;
  }

  return Object.freeze({
    ok: false,
    failedStep: value.failedStep,
    committedEventIds: Object.freeze(committedEventIds),
    diagnostic,
    workspace
  });
}

function workspaceDtoFromJson(value: unknown): PrrWorkspaceDto | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }

  if (
    !isNonEmptyString(value.generatedAt) ||
    !arrayOf(value.savedViews, isSavedView) ||
    !arrayOf(value.laneOrder, isLaneId) ||
    !arrayOf(value.lanes, isLane) ||
    !arrayOf(value.cards, isCard) ||
    !arrayOf(value.requestDetails, isRequestDetail) ||
    !arrayOf(value.gates, isGateSummary) ||
    !hasConsistentWorkspaceGates(value.requestDetails, value.gates) ||
    !arrayOf(value.actionPackets, isActionPacket) ||
    !arrayOf(value.evidencePackets, isEvidencePacket) ||
    !arrayOf(value.diagnostics, isWorkspaceDiagnostic) ||
    !arrayOf(value.timeline, isTimelineEntry) ||
    !isSignalMap(value.signalMap) ||
    !isBuilderModel(value.builder) ||
    !arrayOf(value.queueRows, isQueueRow)
  ) {
    return undefined;
  }

  return value as unknown as PrrWorkspaceDto;
}

function isSavedView(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.label) &&
    isNonEmptyString(value.description) &&
    isStringArray(value.cardIds)
  );
}

function isLane(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isLaneId(value.id) &&
    isNonEmptyString(value.label) &&
    isStringArray(value.cardIds) &&
    arrayOf(value.agencyGroups, isAgencyGroup)
  );
}

function isAgencyGroup(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.agencyName) &&
    isSeverity(value.tone) &&
    isStringArray(value.cardIds)
  );
}

function isCard(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.prrRequestId) &&
    isNonEmptyString(value.agencyName) &&
    isNonEmptyString(value.jurisdictionPackName) &&
    isNonEmptyString(value.title) &&
    isPrrStatus(value.status) &&
    isLaneId(value.laneId) &&
    isSeverity(value.severity) &&
    isDueState(value.dueState) &&
    typeof value.productionCount === "number" &&
    isNonEmptyString(value.actionLabel) &&
    isStringArray(value.flags) &&
    isOptionalString(value.deadlineDate) &&
    (value.deadlineSource === undefined || value.deadlineSource === "estimated" || value.deadlineSource === "confirmed") &&
    isOptionalString(value.deadlineLabel) &&
    isOptionalString(value.feeSignal)
  );
}

function isRequestDetail(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.prrRequestId) &&
    isNonEmptyString(value.agencyName) &&
    isJurisdictionPackRef(value.jurisdictionPack) &&
    isContactRef(value.agency) &&
    isContactRef(value.requester) &&
    isNonEmptyString(value.requestText) &&
    isPrrStatus(value.status) &&
    isLaneId(value.laneId) &&
    isSeverity(value.severity) &&
    arrayOf(value.actionPackets, isActionPacket) &&
    arrayOf(value.evidencePackets, isEvidencePacket) &&
    isExactGateCheckArray(value.sendGate, prrWorkspaceDtoSendGateCheckIds) &&
    isExactGateCheckArray(value.escalationGate, prrWorkspaceDtoLegalEscalationGateCheckIds) &&
    arrayOf(value.diagnostics, isWorkspaceDiagnostic) &&
    arrayOf(value.timeline, isTimelineEntry) &&
    arrayOf(value.stallingSignals, isStallingSignal) &&
    arrayOf(value.productionBatches, isProductionBatch) &&
    isOptional(value.followUpDraft, isFollowUpDraft) &&
    isOptional(value.latestOutboundCorrespondence, isCorrespondenceSummary) &&
    isOptional(value.latestInboundCorrespondence, isCorrespondenceSummary) &&
    isOptional(value.activeDeadline, isDeadline) &&
    isOptional(value.feeEstimate, isFeeEstimate) &&
    isOptional(value.scopeNarrowing, isScopeNarrowing) &&
    isOptional(value.denial, isDenial) &&
    isOptional(value.appeal, isAppeal)
  );
}

function isFollowUpDraft(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    value.kind === "routine-follow-up" &&
    isJsonObject(value.deadlineBasis) &&
    (value.deadlineBasis.source === "estimated" || value.deadlineBasis.source === "confirmed") &&
    isNonEmptyString(value.deadlineBasis.deadlineDate) &&
    isNonEmptyString(value.deadlineBasis.explanation) &&
    isStringArray(value.recipients) &&
    isNonEmptyString(value.subject) &&
    isNonEmptyString(value.body) &&
    arrayOf(value.citations, isCitedRule) &&
    isStringArray(value.attachmentEvidenceIds) &&
    isStringArray(value.evidenceIds) &&
    isJsonObject(value.providerState) &&
    (value.providerState.provider === "none" ||
      isStringInSet(value.providerState.provider, validCorrespondenceProviders)) &&
    value.providerState.reviewState === "requires-review" &&
    isNonEmptyString(value.providerState.detail)
  );
}

function isGateSummary(value: unknown): boolean {
  if (
    !isJsonObject(value) ||
    !isNonEmptyString(value.prrRequestId) ||
    (value.kind !== "send" && value.kind !== "legal-escalation") ||
    typeof value.ready !== "boolean" ||
    typeof value.locked !== "boolean"
  ) {
    return false;
  }

  const expectedIds =
    value.kind === "send"
      ? prrWorkspaceDtoSendGateCheckIds
      : prrWorkspaceDtoLegalEscalationGateCheckIds;
  if (!isExactGateCheckArray(value.checks, expectedIds)) {
    return false;
  }

  if (!Array.isArray(value.checks)) {
    return false;
  }
  const checksReady = value.checks.every(
    (check) => isJsonObject(check) && check.ready === true && check.locked === false
  );
  return value.ready === checksReady && value.locked === !checksReady;
}

function isGateCheck(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.label) &&
    typeof value.ready === "boolean" &&
    typeof value.locked === "boolean" &&
    value.locked === !value.ready &&
    isNonEmptyString(value.detail) &&
    (value.evidenceIds === undefined || isStringArray(value.evidenceIds))
  );
}

function isExactGateCheckArray(value: unknown, expectedIds: readonly string[]): boolean {
  if (!Array.isArray(value) || value.length !== expectedIds.length) {
    return false;
  }

  const expected = new Set(expectedIds);
  const seen = new Set<string>();
  for (const check of value) {
    if (!isGateCheck(check) || !isJsonObject(check) || !isNonEmptyString(check.id)) {
      return false;
    }
    if (!expected.has(check.id) || seen.has(check.id)) {
      return false;
    }
    seen.add(check.id);
  }

  return seen.size === expectedIds.length;
}

function hasConsistentWorkspaceGates(requestDetails: unknown, gates: unknown): boolean {
  if (!Array.isArray(requestDetails) || !Array.isArray(gates)) {
    return false;
  }

  const detailsById = new Map<string, Record<string, unknown>>();
  for (const detail of requestDetails) {
    if (!isJsonObject(detail) || !isNonEmptyString(detail.prrRequestId) || detailsById.has(detail.prrRequestId)) {
      return false;
    }
    detailsById.set(detail.prrRequestId, detail);
  }

  if (gates.length !== detailsById.size * 2) {
    return false;
  }

  const seenSummaries = new Set<string>();
  for (const gate of gates) {
    if (
      !isJsonObject(gate) ||
      !isNonEmptyString(gate.prrRequestId) ||
      (gate.kind !== "send" && gate.kind !== "legal-escalation")
    ) {
      return false;
    }

    const detail = detailsById.get(gate.prrRequestId);
    const summaryKey = `${gate.prrRequestId}:${gate.kind}`;
    if (detail === undefined || seenSummaries.has(summaryKey)) {
      return false;
    }

    const expectedIds =
      gate.kind === "send"
        ? prrWorkspaceDtoSendGateCheckIds
        : prrWorkspaceDtoLegalEscalationGateCheckIds;
    const detailChecks = gate.kind === "send" ? detail.sendGate : detail.escalationGate;
    if (!gateChecksMatch(gate.checks, detailChecks, expectedIds)) {
      return false;
    }
    seenSummaries.add(summaryKey);
  }

  return seenSummaries.size === detailsById.size * 2;
}

function gateChecksMatch(
  summaryChecks: unknown,
  detailChecks: unknown,
  expectedIds: readonly string[]
): boolean {
  if (
    !isExactGateCheckArray(summaryChecks, expectedIds) ||
    !isExactGateCheckArray(detailChecks, expectedIds) ||
    !Array.isArray(summaryChecks) ||
    !Array.isArray(detailChecks)
  ) {
    return false;
  }

  const detailById = new Map(
    detailChecks
      .filter(isJsonObject)
      .map((check) => [check.id, check] as const)
  );
  return summaryChecks.every((summaryCheck) => {
    if (!isJsonObject(summaryCheck) || !isNonEmptyString(summaryCheck.id)) {
      return false;
    }
    const detailCheck = detailById.get(summaryCheck.id);
    return (
      detailCheck !== undefined &&
      summaryCheck.label === detailCheck.label &&
      summaryCheck.ready === detailCheck.ready &&
      summaryCheck.locked === detailCheck.locked &&
      summaryCheck.detail === detailCheck.detail &&
      optionalStringArraysMatch(summaryCheck.evidenceIds, detailCheck.evidenceIds)
    );
  });
}

function optionalStringArraysMatch(left: unknown, right: unknown): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function isActionPacket(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.prrRequestId) &&
    isStringInSet(value.kind, validActionPacketKinds) &&
    isNonEmptyString(value.label) &&
    isNonEmptyString(value.detail) &&
    isSeverity(value.severity)
  );
}

function isEvidencePacket(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.prrRequestId) &&
    isStringInSet(value.kind, validEvidencePacketKinds) &&
    isNonEmptyString(value.label) &&
    isStringArray(value.evidenceIds)
  );
}

function isWorkspaceDiagnostic(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.diagnosticId) &&
    isNonEmptyString(value.prrRequestId) &&
    isNonEmptyString(value.category) &&
    isNonEmptyString(value.message) &&
    isJsonObject(value.repairHint) &&
    isNonEmptyString(value.repairHint.violatedPath) &&
    isStringArray(value.repairHint.allowedActions) &&
    isOptionalString(value.eventId)
  );
}

function isTimelineEntry(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.prrRequestId) &&
    isNonEmptyString(value.eventId) &&
    isNonEmptyString(value.type) &&
    isNonEmptyString(value.occurredAt) &&
    isJsonObject(value.payload)
  );
}

function isQueueRow(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.prrRequestId) &&
    isNonEmptyString(value.agencyName) &&
    isPrrStatus(value.status) &&
    typeof value.possibleStalling === "boolean" &&
    typeof value.confirmedStalling === "boolean" &&
    typeof value.productionCount === "number" &&
    isOptionalString(value.deadlineDate) &&
    (value.deadlineSource === undefined || value.deadlineSource === "estimated" || value.deadlineSource === "confirmed")
  );
}

function diagnosticFromJson(value: unknown): RequestsDraftDiagnostic | undefined {
  if (!isJsonObject(value) || !isNonEmptyString(value.message)) {
    return undefined;
  }

  const allowedRepairActions = stringArrayFromJson(value.allowedRepairActions);
  if (allowedRepairActions === undefined) {
    return undefined;
  }

  return Object.freeze({
    message: value.message,
    allowedRepairActions: Object.freeze(allowedRepairActions)
  });
}

function isSignalMap(value: unknown): value is PrrWorkspaceDto["signalMap"] {
  return isJsonObject(value) && arrayOf(value.nodes, isSignalMapNode) && arrayOf(value.edges, isSignalMapEdge);
}

function isBuilderModel(value: unknown): value is PrrWorkspaceDto["builder"] {
  return isJsonObject(value) && arrayOf(value.jurisdictionPacks, isBuilderPack) && arrayOf(value.steps, isBuilderStep);
}

function isSignalMapNode(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.agencyName) &&
    isSeverity(value.tone) &&
    typeof value.requestCount === "number" &&
    isNonEmptyString(value.summary) &&
    isStringArray(value.prrRequestIds)
  );
}

function isSignalMapEdge(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.sourceNodeId) &&
    isNonEmptyString(value.targetNodeId) &&
    isNonEmptyString(value.label) &&
    isStringArray(value.evidenceIds)
  );
}

function isBuilderPack(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.name) &&
    isNonEmptyString(value.version) &&
    isNonEmptyString(value.jurisdiction) &&
    isNonEmptyString(value.description) &&
    isNonEmptyString(value.agentGuidance) &&
    arrayOf(value.rules, isBuilderRule)
  );
}

function isBuilderRule(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.label) &&
    isNonEmptyString(value.kind) &&
    isNonEmptyString(value.description) &&
    arrayOf(value.citations, isBuilderCitation) &&
    isNonEmptyString(value.agentWarning)
  );
}

function isBuilderCitation(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.label) &&
    isNonEmptyString(value.citation) &&
    isNonEmptyString(value.url)
  );
}

function isBuilderStep(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.label) &&
    (value.status === "available" || value.status === "locked") &&
    isNonEmptyString(value.detail) &&
    arrayOf(value.suggestedFills, isSuggestedFill)
  );
}

function isSuggestedFill(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.fieldId) &&
    isNonEmptyString(value.label) &&
    typeof value.value === "string" &&
    isStringArray(value.evidenceIds)
  );
}

function isCorrespondenceSummary(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.correspondenceId) &&
    isStringInSet(value.provider, validCorrespondenceProviders) &&
    isNonEmptyString(value.providerMessageId) &&
    isOptionalString(value.providerThreadId) &&
    isNonEmptyString(value.subject) &&
    isNonEmptyString(value.occurredAt) &&
    isOptionalString(value.bodyHash) &&
    isStringArray(value.evidenceIds) &&
    (value.attachmentEvidenceIds === undefined || isStringArray(value.attachmentEvidenceIds)) &&
    isOptionalString(value.approvedBy) &&
    isOptional(value.from, isContactRef) &&
    isOptionalStringRecord(value.rawMetadata)
  );
}

function isDeadline(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.deadlineDate) &&
    (value.source === "estimated" || value.source === "confirmed") &&
    (value.confidence === undefined || isStringInSet(value.confidence, validDeadlineConfidences)) &&
    isOptionalString(value.explanation) &&
    isOptionalString(value.confirmedBy) &&
    isOptionalString(value.rationale) &&
    arrayOf(value.citedRules, isCitedRule)
  );
}

function isFeeEstimate(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isFiniteNonNegativeInteger(value.amountCents) &&
    isCurrencyCode(value.currency) &&
    isOptionalString(value.sourceEvidenceId) &&
    typeof value.challenged === "boolean" &&
    isOptionalString(value.challengeId) &&
    (value.challengeAmountCents === undefined || isFiniteNonNegativeInteger(value.challengeAmountCents)) &&
    isOptionalString(value.rationale) &&
    isOptionalString(value.approvedBy) &&
    arrayOf(value.citedRules, isCitedRule)
  );
}

function isFiniteNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function isCurrencyCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z]{3}$/.test(value);
}

function isScopeNarrowing(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.narrowingId) &&
    isNonEmptyString(value.proposedScope) &&
    isNonEmptyString(value.proposedBy) &&
    isOptionalString(value.sourceEvidenceId) &&
    isOptionalString(value.acceptedScope) &&
    isOptionalString(value.acceptedBy) &&
    isOptionalString(value.rationale)
  );
}

function isProductionBatch(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.productionId) &&
    isNonEmptyString(value.label) &&
    isNonEmptyString(value.receivedAt) &&
    isStringArray(value.evidenceIds)
  );
}

function isDenial(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.denialId) &&
    isNonEmptyString(value.receivedAt) &&
    isNonEmptyString(value.reason) &&
    isOptionalString(value.sourceEvidenceId)
  );
}

function isAppeal(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.appealId) &&
    isNonEmptyString(value.correspondenceId) &&
    isNonEmptyString(value.filedAt) &&
    isNonEmptyString(value.approvedBy) &&
    arrayOf(value.citedRules, isCitedRule)
  );
}

function isStallingSignal(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isStringInSet(value.kind, validStallingSignalKinds) &&
    isNonEmptyString(value.explanation)
  );
}

function isCitedRule(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isJurisdictionPackRef(value.jurisdictionPack) &&
    isNonEmptyString(value.label) &&
    isNonEmptyString(value.citation) &&
    isOptionalString(value.url)
  );
}

function isJurisdictionPackRef(value: unknown): boolean {
  return isJsonObject(value) && isNonEmptyString(value.name) && isNonEmptyString(value.version);
}

function isContactRef(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    isNonEmptyString(value.name) &&
    isOptionalString(value.email) &&
    isOptionalString(value.phone)
  );
}

function arrayOf(value: unknown, guard: (item: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(guard);
}

function isStringArray(value: unknown): value is readonly string[] {
  return arrayOf(value, (item) => typeof item === "string");
}

function isOptional(value: unknown, guard: (item: unknown) => boolean): boolean {
  return value === undefined || guard(value);
}

function isOptionalStringRecord(value: unknown): boolean {
  return value === undefined || (isJsonObject(value) && Object.values(value).every((item) => typeof item === "string"));
}

function stringArrayFromJson(value: unknown): readonly string[] | undefined {
  return isStringArray(value) ? value : undefined;
}

function isFailedStep(value: unknown): value is RequestsCreateDraftFailedStep {
  return (
    value === "validate-input" ||
    value === "append-request" ||
    value === "estimate-deadline" ||
    value === "append-deadline"
  );
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isLaneId(value: unknown): boolean {
  return isStringInSet(value, validLaneIds);
}

function isSeverity(value: unknown): boolean {
  return isStringInSet(value, validSeverities);
}

function isDueState(value: unknown): boolean {
  return isStringInSet(value, validDueStates);
}

function isPrrStatus(value: unknown): boolean {
  return isStringInSet(value, validPrrStatuses);
}

function isStringInSet(value: unknown, allowed: ReadonlySet<string>): value is string {
  return typeof value === "string" && allowed.has(value);
}

function nextStreamSequence(events: readonly KnowledgeEvent[], streamId: string): number {
  return events.filter((event) => event.streamId === streamId).length + 1;
}

function reserveEventId(idFactory: (() => string) | undefined, usedEventIds: Set<string>): string {
  const baseId = normalizeEventId(idFactory?.() ?? randomEventId());
  let candidate = baseId;
  let suffix = 2;

  while (usedEventIds.has(candidate)) {
    candidate = `${baseId}_${suffix}`;
    suffix += 1;
  }

  usedEventIds.add(candidate);
  return candidate;
}

function randomEventId(): string {
  const randomUUID = globalThis.crypto?.randomUUID;
  if (randomUUID !== undefined) {
    return `evt_${randomUUID.call(globalThis.crypto)}`;
  }

  return `evt_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

function normalizeEventId(id: string): string {
  return id.startsWith("evt_") ? id : `evt_${id}`;
}

function normalizeIdentifierPart(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9_-]/g, "_");
}

function normalizeOptionalInput(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function currentTimestamp(now: RequestsAdapterNow): string {
  return typeof now === "function" ? now() : now;
}

function diagnosticForStep(failedStep: RequestsCreateDraftFailedStep): RequestsDraftDiagnostic {
  const diagnostic = draftDiagnostics[failedStep];

  return Object.freeze({
    message: diagnostic.message,
    allowedRepairActions: Object.freeze([...diagnostic.allowedRepairActions])
  });
}
