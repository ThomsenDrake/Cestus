import { describe, expect, it } from "vitest";
import { eventContracts, knowledgeEventSchema, validateKnowledgeEvent, validateResidentLoopEventSequence, type AppendableKnowledgeEvent } from "../src/contracts.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";

const hash = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const context = {
  actor: { id: "actor_resident_agent", kind: "agent" as const, label: "Resident Agent" },
  occurredAt: "2026-07-13T18:00:00.000Z",
  causationId: "evt_admission_001",
  correlationId: "corr_resident_loop_001",
  coreVersion: "0.1.0",
  packVersions: { core: "0.1.0", agent: "0.1.0" }
};

function event(id: string, type: string, payload: Record<string, unknown>, sequence: number) {
  const causationId = typeof payload.causationId === "string"
    ? payload.causationId
    : context.causationId;
  return {
    id,
    type,
    version: 1,
    streamId: "agent_resident_loop_task_001_attempt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_run_001",
    sequence,
    context: { ...context, causationId },
    payload
  };
}

const identity = {
  residentAgentId: "agent_default",
  taskId: "task_001",
  attemptId: "attempt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  runId: "run_001",
  policyId: "agent_policy_default",
  policyVersion: "v1",
  policyHash: hash,
  authorityHash: hash,
  sourceEventIds: ["evt_source_001"],
  contextArtifactHashes: [hash],
  budget: { maxSteps: 3, remainingSteps: 2, contextBytes: 1024 },
  causationEventId: "evt_admission_001",
  correlationId: "corr_resident_loop_001"
};

const planEventId = "evt_resident_plan_task_001_attempt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_run_001";
const resultEventId = "evt_resident_result_task_001_attempt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_run_001";

const plan = {
  ...identity,
  planRevision: 1,
  descriptorHash: hash
};

const planReadback = {
  planRecordEventId: planEventId,
  taskId: identity.taskId,
  attemptId: identity.attemptId,
  runId: identity.runId
};

function fixtureEvents() {
  return [
    event(planEventId, "agent.resident-plan.recorded.v1", plan, 1),
    event("evt_resident_observation_001", "agent.resident-observation.recorded.v1", {
      ...identity,
      planReadback,
      observationOrdinal: 1,
      category: "context-ready",
      observationHash: hash
    }, 2),
    event("evt_resident_step_001", "agent.resident-tool-step.recorded.v1", {
      ...identity,
      planReadback,
      stepOrdinal: 1,
      toolRequestId: "toolreq_001",
      toolId: "tool_read_workspace",
      toolVersion: "1.0.0",
      previewHash: hash,
      toolEventId: "evt_tool_requested_001"
    }, 3),
    event("evt_resident_suspended_001", "agent.resident-loop.suspended.v1", {
      ...identity,
      planReadback,
      finalObservationReadback: {
        observationEventId: "evt_resident_observation_001",
        taskId: identity.taskId,
        attemptId: identity.attemptId,
        runId: identity.runId
      },
      suspensionCategory: "budget-exhausted",
      resumeIdempotencyKey: "resident-loop:run_001:resume"
    }, 4),
    event(resultEventId, "agent.resident-loop.result.recorded.v1", {
      ...identity,
      planReadback,
      finalObservationReadback: {
        observationEventId: "evt_resident_observation_001",
        taskId: identity.taskId,
        attemptId: identity.attemptId,
        runId: identity.runId
      },
      outcome: "completed",
      resultHash: hash,
      terminalReadback: {
        finalObservationEventId: "evt_resident_observation_001",
        taskId: identity.taskId,
        attemptId: identity.attemptId,
        runId: identity.runId
      }
    }, 5)
  ] as const;
}

const v2BudgetCeilings = {
  planRevisions: 3,
  observationRecords: 16,
  toolSteps: 12,
  providerInvocations: 3,
  providerRequestBytes: 1048576,
  providerResponseBytes: 1048576,
  contextBytes: 1048576,
  derivativeArtifactBytes: 16777216,
  activeExecutionMs: 900000,
  approvalSuspensionMs: 86400000
};

const v2HardMaximums = {
  planRevisions: 3,
  observationRecords: 16,
  toolSteps: 12,
  providerInvocations: 3,
  providerRequestBytes: 1048576,
  providerResponseBytes: 1048576,
  contextBytes: 1048576,
  derivativeArtifactBytes: 16777216,
  activeExecutionMs: 900000,
  approvalSuspensionMs: 86400000
};

const v2BudgetFields = [
  "planRevisions",
  "observationRecords",
  "toolSteps",
  "providerInvocations",
  "providerRequestBytes",
  "providerResponseBytes",
  "contextBytes",
  "derivativeArtifactBytes",
  "activeExecutionMs",
  "approvalSuspensionMs"
] as const;

type V2BudgetField = typeof v2BudgetFields[number];
type V2BudgetUsage = Record<V2BudgetField, number>;

function v2BudgetUsage(values: Partial<V2BudgetUsage> = {}): V2BudgetUsage {
  return Object.fromEntries(v2BudgetFields.map((field) => [field, values[field] ?? 0])) as V2BudgetUsage;
}

function v2BudgetSnapshot(consumed: V2BudgetUsage, actionConsumption: V2BudgetUsage) {
  return {
    ceilings: v2BudgetCeilings,
    consumed,
    remaining: Object.fromEntries(v2BudgetFields.map((field) => [field, v2BudgetCeilings[field] - consumed[field]])) as V2BudgetUsage,
    actionConsumption
  };
}

function advanceV2Budget(consumed: V2BudgetUsage, actionConsumption: V2BudgetUsage): V2BudgetUsage {
  return Object.fromEntries(v2BudgetFields.map((field) => [field, consumed[field] + actionConsumption[field]])) as V2BudgetUsage;
}

const v2Binding = {
  residentAgentId: "agent_default",
  workspaceId: "ws_001",
  taskId: "task_001",
  attemptId: "attempt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  runId: "run_001",
  runMode: "evidence-triage",
  workflowDescriptor: {
    workflowDescriptorId: "workflow_evidence_triage",
    workflowDescriptorVersion: "v1",
    workflowDescriptorHash: hash
  },
  policy: {
    policyId: "agent_policy_default",
    policyVersion: "v1",
    policyHash: hash
  },
  authority: {
    workspaceIdentityHash: hash,
    mountGeneration: "mount_001",
    ledgerStoreIdentity: "ledger_001",
    artifactStoreIdentity: "artifact_001",
    ledgerHighWaterEventId: "evt_source_002",
    policyHash: hash,
    activeLocksHash: hash
  },
  sourceEventIds: ["evt_source_001", "evt_source_002"],
  contextPackRefs: [
    { contextPackId: "context_pack_001", contentHash: hash },
    { contextPackId: "context_pack_002", contentHash: hash }
  ],
  causationId: "evt_admission_001",
  correlationId: "corr_resident_loop_001"
};

const v2PlanEventId = "evt_resident_v2_plan_task_001_attempt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_run_001";
const v2ObservationEventId = "evt_resident_v2_observation_001";
const v2ToolStepEventId = "evt_resident_v2_step_001";
const v2FinalObservationEventId = "evt_resident_v2_observation_final_001";
const v2SuspensionEventId = "evt_resident_v2_suspension_001";
const v2OrchestrationCheckpointEventId = "evt_orchestration_resident_suspension_001";
const v2AutomaticRequestEventId = "evt_resident_domain_requested_001";
const v2HumanRequestEventId = "evt_resident_domain_requested_002";

const v2PlanReadback = {
  planRecordEventId: v2PlanEventId,
  workspaceId: v2Binding.workspaceId,
  residentAgentId: v2Binding.residentAgentId,
  taskId: v2Binding.taskId,
  attemptId: v2Binding.attemptId,
  runId: v2Binding.runId,
  planId: "plan_001",
  planRevision: 0
};

function terminalV2Replay() {
  let consumed = v2BudgetUsage();
  const nextBudget = (actionConsumption: V2BudgetUsage) => {
    consumed = advanceV2Budget(consumed, actionConsumption);
    return v2BudgetSnapshot(consumed, actionConsumption);
  };
  const planBudget = nextBudget(v2BudgetUsage({ contextBytes: 512 }));
  const observationBudget = nextBudget(v2BudgetUsage({
    observationRecords: 1,
    providerInvocations: 1,
    providerRequestBytes: 128,
    providerResponseBytes: 256
  }));
  const toolStepBudget = nextBudget(v2BudgetUsage({ toolSteps: 1, derivativeArtifactBytes: 1024 }));
  const finalObservationBudget = nextBudget(v2BudgetUsage({ observationRecords: 1 }));
  const resultBudget = nextBudget(v2BudgetUsage({ activeExecutionMs: 10 }));
  return [
    event(v2PlanEventId, "agent.resident-plan.recorded.v2", {
      ...v2Binding,
      budget: planBudget,
      schemaVersion: "resident-plan-record.v2",
      planId: "plan_001",
      planRevision: 0,
      priorPlanReadback: null,
      replanObservationReadback: null,
      steps: [{
        ordinal: 1,
        purpose: "inspect evidence",
        toolId: "tool_read_workspace",
        toolVersion: "1.0.0",
        allowlistEntryHash: hash,
        expectedSafeOutputClass: "observation",
        prerequisiteStepOrdinals: [],
        toolRequestId: "toolreq_001",
        executionCapabilityHash: hash
      }, {
        ordinal: 2,
        purpose: "record the bounded observation",
        toolId: "tool_read_workspace",
        toolVersion: "1.0.0",
        allowlistEntryHash: hash,
        expectedSafeOutputClass: "observation",
        prerequisiteStepOrdinals: [1],
        toolRequestId: "toolreq_002",
        executionCapabilityHash: hash
      }]
    }, 1),
    event(v2ObservationEventId, "agent.resident-observation.recorded.v2", {
      ...v2Binding,
      causationId: v2PlanEventId,
      budget: observationBudget,
      schemaVersion: "resident-observation-record.v2",
      observationId: "observation_001",
      planId: "plan_001",
      planRevision: 0,
      planReadback: v2PlanReadback,
      stepOrdinal: 1,
      kind: "tool-result",
      safeSummary: "Evidence inspection completed.",
      artifactHashes: [hash],
      toolRequestId: "toolreq_001",
      modelInvocationEventId: "evt_invocation_001"
    }, 2),
    event(v2ToolStepEventId, "agent.resident-tool-step.recorded.v2", {
      ...v2Binding,
      causationId: "evt_resident_domain_completed_001",
      budget: toolStepBudget,
      schemaVersion: "resident-tool-step-record.v2",
      planId: "plan_001",
      planRevision: 0,
      planReadback: v2PlanReadback,
      stepOrdinal: 1,
      toolRequestId: "toolreq_001",
      toolId: "tool_read_workspace",
      toolVersion: "1.0.0",
      allowlistEntryHash: hash,
      sideEffectClass: "read-only",
      requiredApprovalClass: "none",
      state: "executed",
      previewHash: hash,
      gatewayReadbacks: {
        authorizationKind: "automatic-policy",
        stage: "completed",
        requestEventId: v2AutomaticRequestEventId,
        executionClaimEventId: "evt_resident_domain_claimed_001",
        outcomeReceiptEventId: "evt_resident_domain_receipt_001",
        resultEventId: "evt_resident_domain_completed_001"
      },
      inputArtifactHashes: [hash],
      resultArtifactHashes: [hash]
    }, 3),
    event(v2FinalObservationEventId, "agent.resident-observation.recorded.v2", {
      ...v2Binding,
      causationId: v2ToolStepEventId,
      budget: finalObservationBudget,
      schemaVersion: "resident-observation-record.v2",
      observationId: "observation_final_001",
      planId: "plan_001",
      planRevision: 0,
      planReadback: v2PlanReadback,
      stepOrdinal: 1,
      kind: "tool-result",
      safeSummary: "Durable tool result observed.",
      artifactHashes: [hash],
      toolRequestId: "toolreq_001",
      modelInvocationEventId: "evt_invocation_001"
    }, 4),
    event("evt_resident_v2_result_001", "agent.resident-loop.result.recorded.v2", {
      ...v2Binding,
      causationId: v2FinalObservationEventId,
      budget: resultBudget,
      schemaVersion: "resident-loop-result.v2",
      planId: "plan_001",
      planRevision: 0,
      planReadback: v2PlanReadback,
      finalObservationReadback: {
        observationEventId: v2FinalObservationEventId,
        workspaceId: v2Binding.workspaceId,
        residentAgentId: v2Binding.residentAgentId,
        taskId: v2Binding.taskId,
        attemptId: v2Binding.attemptId,
        runId: v2Binding.runId,
        planId: "plan_001",
        planRevision: 0
      },
      outcome: "completed",
      category: "handoff-recorded",
      resultHash: hash,
      handoffReadback: {
        outcome: "verified",
        handoffId: "handoff_001_1111111111111111",
        taskId: v2Binding.taskId,
        runId: v2Binding.runId,
        manifestSchemaVersion: "agent-specialist-handoff-manifest.v2",
        manifestHash: hash,
        finalOutputStepId: "step_run_001_final_output",
        finalOutputEventId: "evt_final_output_001",
        preparedEventId: "evt_handoff_prepared_001",
        recordedEventId: "evt_handoff_recorded_001",
        terminalRunEventId: "evt_run_completed_001",
        taskStatusEventId: "evt_task_completed_001",
        authorityBinding: v2Binding.authority,
        diagnostics: [{
          category: "terminal-status-conflict",
          retry: "after-review",
          safeMessage: "Review the verified handoff state.",
          eventIds: ["evt_handoff_recorded_001"],
          artifactHashes: [hash]
        }]
      }
    }, 5)
  ] as const;
}

function approvalResumableV2Replay() {
  const [plan, observation, automaticToolStep, finalObservation, terminalResult] = terminalV2Replay();
  const finalObservationBudget = finalObservation.payload.budget as {
    consumed: V2BudgetUsage;
  };
  const suspensionAction = v2BudgetUsage({ approvalSuspensionMs: 5 });
  const suspensionConsumed = advanceV2Budget(finalObservationBudget.consumed, suspensionAction);
  const suspensionBudget = v2BudgetSnapshot(suspensionConsumed, suspensionAction);
  const resultAction = v2BudgetUsage({ activeExecutionMs: 10 });
  const resultBudget = v2BudgetSnapshot(
    advanceV2Budget(suspensionConsumed, resultAction),
    resultAction
  );
  const toolStep = {
    ...automaticToolStep,
    context: {
      ...automaticToolStep.context,
      causationId: v2HumanRequestEventId
    },
    payload: {
      ...automaticToolStep.payload,
      causationId: v2HumanRequestEventId,
      sideEffectClass: "ledger-review",
      requiredApprovalClass: "ledger-review",
      state: "suspended",
      gatewayReadbacks: {
        authorizationKind: "human-approval",
        stage: "requested",
        requestEventId: v2HumanRequestEventId
      },
      resultArtifactHashes: []
    }
  };
  const suspension = event(v2SuspensionEventId, "agent.resident-loop.suspended.v2", {
    ...v2Binding,
    causationId: v2OrchestrationCheckpointEventId,
    budget: suspensionBudget,
    schemaVersion: "resident-loop-suspension.v2",
    planId: "plan_001",
    planRevision: 0,
    planReadback: v2PlanReadback,
    finalObservationReadback: {
      observationEventId: v2FinalObservationEventId,
      workspaceId: v2Binding.workspaceId,
      residentAgentId: v2Binding.residentAgentId,
      taskId: v2Binding.taskId,
      attemptId: v2Binding.attemptId,
      runId: v2Binding.runId,
      planId: "plan_001",
      planRevision: 0
    },
    suspensionCategory: "approval-required",
    checkpoint: {
      authorizationKind: "awaiting-human-approval",
      orchestrationCheckpointEventId: v2OrchestrationCheckpointEventId,
      logicalLocator: {
        workspaceId: v2Binding.workspaceId,
        residentAgentId: v2Binding.residentAgentId,
        taskId: v2Binding.taskId,
        attemptId: v2Binding.attemptId,
        runId: v2Binding.runId,
        planId: "plan_001",
        planRevision: 0,
        stepOrdinal: 1,
        toolRequestId: "toolreq_001",
        toolId: "tool_read_workspace",
        toolVersion: "1.0.0",
        executionCapabilityHash: hash
      },
      requestEventId: v2HumanRequestEventId,
      resumptionDeadlineAt: "2026-07-14T18:00:00.000Z",
      nextSafeAction: "await-human-review"
    }
  }, 5);
  const { handoffReadback: _handoffReadback, ...resultWithoutHandoff } = terminalResult.payload;
  const result = event("evt_resident_v2_result_001", "agent.resident-loop.result.recorded.v2", {
    ...resultWithoutHandoff,
    causationId: v2SuspensionEventId,
    budget: resultBudget,
    outcome: "resumable",
    category: "approval-required",
    resumeAnchor: {
      checkpointEventId: v2SuspensionEventId,
      resumptionDeadlineAt: "2026-07-14T18:00:00.000Z",
      nextSafeAction: "await-human-review"
    }
  }, 6);
  return [plan, observation, toolStep, finalObservation, suspension, result] as const;
}

function v2ReplayWithPlanRecords(planRecordCount: number) {
  const [basePlan, baseObservation, baseToolStep, baseFinalObservation, baseResult] = terminalV2Replay();
  const replay: ReturnType<typeof terminalV2Replay>[number][] = [];
  let consumed = v2BudgetUsage();
  const nextBudget = (actionConsumption: V2BudgetUsage) => {
    consumed = advanceV2Budget(consumed, actionConsumption);
    return v2BudgetSnapshot(consumed, actionConsumption);
  };
  let priorPlanReadback: Record<string, unknown> | undefined;
  let priorObservationReadback: Record<string, unknown> | undefined;
  let finalPlanReadback: Record<string, unknown> | undefined;
  let finalObservationReadback: Record<string, unknown> | undefined;

  for (let planRevision = 0; planRevision < planRecordCount; planRevision += 1) {
    const planEventId = planRevision === 0 ? v2PlanEventId : `evt_resident_v2_plan_${planRevision + 1}`;
    const planId = `plan_${String(planRevision + 1).padStart(3, "0")}`;
    const planReadback = {
      ...v2PlanReadback,
      planRecordEventId: planEventId,
      planId,
      planRevision
    };
    const stableToolRequestIds = [
      `toolreq_plan_${planRevision + 1}_step_1`,
      `toolreq_plan_${planRevision + 1}_step_2`
    ] as const;
    replay.push(event(planEventId, "agent.resident-plan.recorded.v2", {
      ...basePlan.payload,
      causationId: priorObservationReadback?.observationEventId ?? v2Binding.causationId,
      budget: nextBudget(v2BudgetUsage({
        ...(planRevision === 0 ? {} : { planRevisions: 1 }),
        ...(planRevision === 0 ? { contextBytes: 512 } : {})
      })),
      planId,
      planRevision,
      priorPlanReadback: priorPlanReadback === undefined ? null : {
        ...priorPlanReadback,
        priorPlanRecordEventId: priorPlanReadback.planRecordEventId
      },
      replanObservationReadback: priorObservationReadback ?? null,
      steps: (basePlan.payload.steps as Record<string, unknown>[]).map((step, index) => ({
        ...step,
        toolRequestId: stableToolRequestIds[index]
      }))
    }, replay.length + 1));
    replay.push(event(`evt_resident_v2_observation_${planRevision + 1}`, "agent.resident-observation.recorded.v2", {
      ...baseObservation.payload,
      causationId: planEventId,
      budget: nextBudget(v2BudgetUsage({
        observationRecords: 1,
        ...(planRevision === 0 ? {
          providerInvocations: 1,
          providerRequestBytes: 128,
          providerResponseBytes: 256
        } : {})
      })),
      observationId: `observation_${planRevision + 1}`,
      planId,
      planRevision,
      planReadback,
      toolRequestId: stableToolRequestIds[0]
    }, replay.length + 1));
    replay.push(event(`evt_resident_v2_step_${planRevision + 1}`, "agent.resident-tool-step.recorded.v2", {
      ...baseToolStep.payload,
      causationId: `evt_resident_domain_completed_${planRevision + 1}`,
      budget: nextBudget(v2BudgetUsage({
        toolSteps: 1,
        ...(planRevision === 0 ? { derivativeArtifactBytes: 1024 } : {})
      })),
      planId,
      planRevision,
      planReadback,
      toolRequestId: stableToolRequestIds[0],
      gatewayReadbacks: {
        authorizationKind: "automatic-policy",
        stage: "completed",
        requestEventId: `evt_resident_domain_requested_${planRevision + 1}`,
        executionClaimEventId: `evt_resident_domain_claimed_${planRevision + 1}`,
        outcomeReceiptEventId: `evt_resident_domain_receipt_${planRevision + 1}`,
        resultEventId: `evt_resident_domain_completed_${planRevision + 1}`
      }
    }, replay.length + 1));
    const toolStepEvent = replay[replay.length - 1]!;
    replay.push(event(`evt_resident_v2_observation_final_${planRevision + 1}`, "agent.resident-observation.recorded.v2", {
      ...baseFinalObservation.payload,
      causationId: toolStepEvent.id,
      budget: nextBudget(v2BudgetUsage({ observationRecords: 1 })),
      observationId: `observation_final_${planRevision + 1}`,
      planId,
      planRevision,
      planReadback,
      toolRequestId: stableToolRequestIds[0]
    }, replay.length + 1));
    const finalObservationEvent = replay[replay.length - 1]!;
    priorPlanReadback = planReadback;
    priorObservationReadback = {
      observationEventId: finalObservationEvent.id,
      workspaceId: v2Binding.workspaceId,
      residentAgentId: v2Binding.residentAgentId,
      taskId: v2Binding.taskId,
      attemptId: v2Binding.attemptId,
      runId: v2Binding.runId,
      planId,
      planRevision
    };
    finalPlanReadback = planReadback;
    finalObservationReadback = priorObservationReadback;
  }

  replay.push(event(`evt_resident_v2_result_${planRecordCount}`, "agent.resident-loop.result.recorded.v2", {
    ...baseResult.payload,
    causationId: finalObservationReadback?.observationEventId,
    budget: nextBudget(v2BudgetUsage({ activeExecutionMs: 10 })),
    planId: finalPlanReadback?.planId,
    planRevision: planRecordCount - 1,
    planReadback: finalPlanReadback,
    finalObservationReadback
  }, replay.length + 1));
  return replay;
}

function expectValid(candidate: ReturnType<typeof fixtureEvents>[number]) {
  const parsed = validateKnowledgeEvent(candidate);
  expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
}

describe("resident loop ontology contracts", () => {
  it("registers exactly the five frozen resident-loop event contracts", () => {
    expect(Object.keys(eventContracts)).toEqual(expect.arrayContaining([
      "agent.resident-plan.recorded.v1",
      "agent.resident-observation.recorded.v1",
      "agent.resident-tool-step.recorded.v1",
      "agent.resident-loop.suspended.v1",
      "agent.resident-loop.result.recorded.v1"
    ]));

    for (const candidate of fixtureEvents()) {
      expectValid(candidate);
    }
  });

  it.each([
    ["unknown field", (candidate: ReturnType<typeof fixtureEvents>[number]) => ({ ...candidate, payload: { ...candidate.payload, extra: true } })],
    ["missing identity", (candidate: ReturnType<typeof fixtureEvents>[number]) => {
      const { residentAgentId: _residentAgentId, ...payload } = candidate.payload;
      return { ...candidate, payload };
    }],
    ["missing policy", (candidate: ReturnType<typeof fixtureEvents>[number]) => {
      const { policyHash: _policyHash, ...payload } = candidate.payload;
      return { ...candidate, payload };
    }],
    ["missing authority", (candidate: ReturnType<typeof fixtureEvents>[number]) => {
      const { authorityHash: _authorityHash, ...payload } = candidate.payload;
      return { ...candidate, payload };
    }],
    ["missing source", (candidate: ReturnType<typeof fixtureEvents>[number]) => {
      const { sourceEventIds: _sourceEventIds, ...payload } = candidate.payload;
      return { ...candidate, payload };
    }],
    ["missing context", (candidate: ReturnType<typeof fixtureEvents>[number]) => {
      const { contextArtifactHashes: _contextArtifactHashes, ...payload } = candidate.payload;
      return { ...candidate, payload };
    }],
    ["missing budget", (candidate: ReturnType<typeof fixtureEvents>[number]) => {
      const { budget: _budget, ...payload } = candidate.payload;
      return { ...candidate, payload };
    }],
    ["missing causation", (candidate: ReturnType<typeof fixtureEvents>[number]) => {
      const { causationEventId: _causationEventId, ...payload } = candidate.payload;
      return { ...candidate, payload };
    }],
    ["missing correlation", (candidate: ReturnType<typeof fixtureEvents>[number]) => {
      const { correlationId: _correlationId, ...payload } = candidate.payload;
      return { ...candidate, payload };
    }]
  ])("rejects a resident loop payload with %s", (_name, mutate) => {
    for (const candidate of fixtureEvents()) {
      expect(validateKnowledgeEvent(mutate(candidate)).success).toBe(false);
    }
  });

  it("rejects forged plan readback, cross-run identity, unsafe own-data, and a terminal-looking result without readback", () => {
    const [planEvent, observation, step, suspended, result] = fixtureEvents();
    expect(validateKnowledgeEvent({
      ...step,
      payload: { ...step.payload, planReadback: { ...planReadback, runId: "run_other" } }
    }).success).toBe(false);
    const inherited = Object.create(planEvent.payload) as Record<string, unknown>;
    expect(validateKnowledgeEvent({ ...planEvent, payload: inherited }).success).toBe(false);
    const sourceEventIdsWithHiddenField = [...identity.sourceEventIds];
    Object.defineProperty(sourceEventIdsWithHiddenField, "hidden", {
      value: "unexpected",
      enumerable: false
    });
    expect(validateKnowledgeEvent({
      ...planEvent,
      payload: { ...planEvent.payload, sourceEventIds: sourceEventIdsWithHiddenField }
    }).success).toBe(false);
    const sourceEventIdsWithSymbol = [...identity.sourceEventIds];
    Object.defineProperty(sourceEventIdsWithSymbol, Symbol("hidden"), { value: "unexpected" });
    expect(validateKnowledgeEvent({
      ...planEvent,
      payload: { ...planEvent.payload, sourceEventIds: sourceEventIdsWithSymbol }
    }).success).toBe(false);
    const sourceEventIdsWithAccessor = [...identity.sourceEventIds];
    Object.defineProperty(sourceEventIdsWithAccessor, "unexpected", {
      enumerable: true,
      get: () => "unexpected"
    });
    expect(validateKnowledgeEvent({
      ...planEvent,
      payload: { ...planEvent.payload, sourceEventIds: sourceEventIdsWithAccessor }
    }).success).toBe(false);
    const sourceEventIdsWithCustomPrototype = [...identity.sourceEventIds];
    Object.setPrototypeOf(sourceEventIdsWithCustomPrototype, { unexpected: true });
    expect(validateKnowledgeEvent({
      ...planEvent,
      payload: { ...planEvent.payload, sourceEventIds: sourceEventIdsWithCustomPrototype }
    }).success).toBe(false);
    const payloadWithThrowingAccessor = { ...planEvent.payload };
    Object.defineProperty(payloadWithThrowingAccessor, "unexpected", {
      enumerable: true,
      get: () => {
        throw new Error("payload accessor must not run");
      }
    });
    expect(() => validateKnowledgeEvent({ ...planEvent, payload: payloadWithThrowingAccessor })).not.toThrow();
    expect(validateKnowledgeEvent({ ...planEvent, payload: payloadWithThrowingAccessor }).success).toBe(false);
    let payloadAccessorCalls = 0;
    const eventWithThrowingPayloadAccessor = { ...planEvent } as Record<string, unknown>;
    Object.defineProperty(eventWithThrowingPayloadAccessor, "payload", {
      enumerable: true,
      get: () => {
        payloadAccessorCalls += 1;
        throw new Error("top-level payload accessor must not run");
      }
    });
    const accessorResult = validateKnowledgeEvent(eventWithThrowingPayloadAccessor);
    expect(accessorResult.success).toBe(false);
    expect(payloadAccessorCalls).toBe(0);

    const payloadWithReflectiveTrap = new Proxy({ ...planEvent.payload }, {
      ownKeys: () => {
        throw new Error("payload reflection must not escape validation");
      }
    });
    expect(() => validateKnowledgeEvent({ ...planEvent, payload: payloadWithReflectiveTrap })).not.toThrow();
    expect(validateKnowledgeEvent({ ...planEvent, payload: payloadWithReflectiveTrap }).success).toBe(false);
    const { terminalReadback: _terminalReadback, ...withoutTerminalReadback } = result.payload;
    expect(validateKnowledgeEvent({ ...result, payload: withoutTerminalReadback }).success).toBe(false);
    expectValid(suspended);
  });

  it("rejects sparse, boxed, custom-prototype, and nested accessor data without reading getters", () => {
    const [planEvent] = fixtureEvents();
    const sparseSourceEventIds = new Array(2) as string[];
    sparseSourceEventIds[0] = identity.sourceEventIds[0]!;
    expect(validateKnowledgeEvent({
      ...planEvent,
      payload: { ...planEvent.payload, sourceEventIds: sparseSourceEventIds }
    }).success).toBe(false);

    expect(validateKnowledgeEvent({
      ...planEvent,
      payload: { ...planEvent.payload, policyHash: new String(identity.policyHash) }
    }).success).toBe(false);

    const budgetWithCustomPrototype = { ...identity.budget };
    Object.setPrototypeOf(budgetWithCustomPrototype, { inherited: true });
    expect(validateKnowledgeEvent({
      ...planEvent,
      payload: { ...planEvent.payload, budget: budgetWithCustomPrototype }
    }).success).toBe(false);

    let nestedAccessorCalls = 0;
    const budgetWithThrowingAccessor = { ...identity.budget };
    Object.defineProperty(budgetWithThrowingAccessor, "remainingSteps", {
      enumerable: true,
      get: () => {
        nestedAccessorCalls += 1;
        throw new Error("nested payload accessor must not run");
      }
    });
    const nestedAccessorResult = validateKnowledgeEvent({
      ...planEvent,
      payload: { ...planEvent.payload, budget: budgetWithThrowingAccessor }
    });
    expect(nestedAccessorResult.success).toBe(false);
    expect(nestedAccessorCalls).toBe(0);
  });

  it("makes the exported schema reject untrusted payload shapes without executing them", () => {
    const [planEvent] = fixtureEvents();
    let topLevelAccessorCalls = 0;
    const eventWithThrowingPayloadAccessor = { ...planEvent } as Record<string, unknown>;
    Object.defineProperty(eventWithThrowingPayloadAccessor, "payload", {
      enumerable: true,
      get: () => {
        topLevelAccessorCalls += 1;
        throw new Error("exported schema payload accessor must not run");
      }
    });
    let topLevelResult: ReturnType<typeof knowledgeEventSchema.safeParse> | undefined;
    expect(() => {
      topLevelResult = knowledgeEventSchema.safeParse(eventWithThrowingPayloadAccessor);
    }).not.toThrow();
    expect(topLevelResult?.success).toBe(false);
    expect(topLevelAccessorCalls).toBe(0);

    let nestedAccessorCalls = 0;
    const budgetWithThrowingAccessor = { ...identity.budget };
    Object.defineProperty(budgetWithThrowingAccessor, "remainingSteps", {
      enumerable: true,
      get: () => {
        nestedAccessorCalls += 1;
        throw new Error("exported schema nested accessor must not run");
      }
    });
    let nestedResult: ReturnType<typeof knowledgeEventSchema.safeParse> | undefined;
    expect(() => {
      nestedResult = knowledgeEventSchema.safeParse({
        ...planEvent,
        payload: { ...planEvent.payload, budget: budgetWithThrowingAccessor }
      });
    }).not.toThrow();
    expect(nestedResult?.success).toBe(false);
    expect(nestedAccessorCalls).toBe(0);

    const payloadWithReflectiveTrap = new Proxy({ ...planEvent.payload }, {
      ownKeys: () => {
        throw new Error("exported schema reflection trap must not escape");
      }
    });
    let reflectiveResult: ReturnType<typeof knowledgeEventSchema.safeParse> | undefined;
    expect(() => {
      reflectiveResult = knowledgeEventSchema.safeParse({ ...planEvent, payload: payloadWithReflectiveTrap });
    }).not.toThrow();
    expect(reflectiveResult?.success).toBe(false);
  });

  it("appends and replays the ordered five-event fixture through the ledger", async () => {
    const ledger = new InMemoryEventLedger();
    const [planFixture, observationFixture, stepFixture, suspendedFixture, resultFixture] = fixtureEvents();
    const appendable = (candidate: ReturnType<typeof fixtureEvents>[number]) => {
      const { id: _id, sequence: _sequence, ...rest } = candidate;
      return rest as unknown as AppendableKnowledgeEvent;
    };
    const planEvent = await ledger.append(appendable(planFixture));
    const observationEvent = await ledger.append(appendable({
      ...observationFixture,
      payload: { ...observationFixture.payload, planReadback: { ...planReadback, planRecordEventId: planEvent.id } }
    }));
    const stepEvent = await ledger.append(appendable({
      ...stepFixture,
      payload: { ...stepFixture.payload, planReadback: { ...planReadback, planRecordEventId: planEvent.id } }
    }));
    const suspendedEvent = await ledger.append(appendable({
      ...suspendedFixture,
      payload: {
        ...suspendedFixture.payload,
        planReadback: { ...planReadback, planRecordEventId: planEvent.id },
        finalObservationReadback: {
          ...(suspendedFixture.payload.finalObservationReadback as Record<string, unknown>),
          observationEventId: observationEvent.id
        }
      }
    }));
    const resultEvent = await ledger.append(appendable({
      ...resultFixture,
      payload: {
        ...resultFixture.payload,
        planReadback: { ...planReadback, planRecordEventId: planEvent.id },
        finalObservationReadback: {
          ...(resultFixture.payload.finalObservationReadback as Record<string, unknown>),
          observationEventId: observationEvent.id
        },
        terminalReadback: {
          ...(resultFixture.payload.terminalReadback as Record<string, unknown>),
          finalObservationEventId: observationEvent.id
        }
      }
    }));

    const replay = await ledger.readStream(planEvent.streamId);
    expect(replay.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(replay.map((event) => event.id)).toEqual([planEvent.id, observationEvent.id, stepEvent.id, suspendedEvent.id, resultEvent.id]);
    expect(validateResidentLoopEventSequence(replay).success).toBe(true);
    expect(validateResidentLoopEventSequence([
      ...replay.slice(0, 1),
      { ...replay[1]!, payload: { ...replay[1]!.payload, planReadback: { ...planReadback, planRecordEventId: "evt_forged_plan" } } },
      ...replay.slice(2)
    ] as unknown as typeof replay).success).toBe(false);
  });
});

describe("resident loop ontology contracts v2", () => {
  it("allows sourced evidence and proposals to sort after the mounted high water", () => {
    const [plan] = terminalV2Replay();
    const payload = { ...plan!.payload, runMode: "timeline-builder", sourceEventIds: ["evt_source_002", "evt_source_003"] };
    expect(validateKnowledgeEvent({ ...plan, payload }).success).toBe(true);
    expect(validateKnowledgeEvent({
      ...plan, payload: { ...payload, sourceEventIds: ["evt_source_003"] }
    }).success).toBe(false);
    expect(validateKnowledgeEvent({
      ...plan, payload: { ...payload, sourceEventIds: ["evt_source_003", "evt_source_002"] }
    }).success).toBe(false);
    expect(validateKnowledgeEvent({
      ...plan, payload: { ...payload, runMode: "evidence-triage" }
    }).success).toBe(false);
  });

  it("preserves accepted v1 replay while requiring strict v2 terminal and resumable families", () => {
    for (const candidate of fixtureEvents()) {
      expectValid(candidate);
    }

    expect(Object.keys(eventContracts)).toEqual(expect.arrayContaining([
      "agent.resident-plan.recorded.v2",
      "agent.resident-observation.recorded.v2",
      "agent.resident-tool-step.recorded.v2",
      "agent.resident-loop.suspended.v2",
      "agent.resident-loop.result.recorded.v2"
    ]));

    for (const replay of [terminalV2Replay(), approvalResumableV2Replay()]) {
      for (const candidate of replay) {
        expectValid(candidate);
      }
      expect(validateResidentLoopEventSequence(replay as never).success).toBe(true);
    }
  });

  it("replays durable budget progression through a fourth plan record and rejects an over-limit revision", () => {
    expect(validateResidentLoopEventSequence(v2ReplayWithPlanRecords(4) as never).success).toBe(true);
    expect(validateResidentLoopEventSequence(v2ReplayWithPlanRecords(5) as never).success).toBe(false);
  });

  it("rejects a fourth replan before it can consume a replan budget slot", () => {
    const replay = v2ReplayWithPlanRecords(4);
    const fourthReplan = replay.find((candidate) =>
      candidate.type === "agent.resident-plan.recorded.v2" && candidate.payload.planRevision === 3
    )!;
    const budget = fourthReplan.payload.budget as {
      actionConsumption: V2BudgetUsage;
      consumed: V2BudgetUsage;
    };

    expect(validateKnowledgeEvent({
      ...fourthReplan,
      payload: {
        ...fourthReplan.payload,
        planRevision: 4,
        planId: "plan_005",
        priorPlanReadback: {
          ...(fourthReplan.payload.priorPlanReadback as Record<string, unknown>),
          planId: "plan_004",
          planRevision: 3
        },
        replanObservationReadback: {
          ...(fourthReplan.payload.replanObservationReadback as Record<string, unknown>),
          planId: "plan_004",
          planRevision: 3
        },
        budget: v2BudgetSnapshot(
          { ...budget.consumed, planRevisions: 4 },
          { ...budget.actionConsumption, planRevisions: 1 }
        )
      }
    }).success).toBe(false);
  });

  it("rejects a replan that reuses its predecessor plan ID", () => {
    const replay = v2ReplayWithPlanRecords(2);
    const initialPlan = replay[0]!;

    expect(validateResidentLoopEventSequence(replay.map((candidate) =>
      candidate.type === "agent.resident-plan.recorded.v2" && candidate.payload.planRevision === 1
        ? { ...candidate, payload: { ...candidate.payload, planId: initialPlan.payload.planId } }
        : candidate
    ) as never).success).toBe(false);
  });

  it("rejects a later replan that reuses an earlier non-predecessor plan ID", () => {
    const replay = v2ReplayWithPlanRecords(3);
    const initialPlanId = replay[0]!.payload.planId;
    const replayWithReusedInitialPlanId = replay.map((candidate) => {
      if (candidate.payload.planRevision !== 2) return candidate;

      const payload = candidate.payload as Record<string, unknown>;
      const planReadback = payload.planReadback as Record<string, unknown> | undefined;
      const finalObservationReadback = payload.finalObservationReadback as Record<string, unknown> | undefined;
      return {
        ...candidate,
        payload: {
          ...payload,
          planId: initialPlanId,
          ...(planReadback === undefined ? {} : { planReadback: { ...planReadback, planId: initialPlanId } }),
          ...(finalObservationReadback === undefined
            ? {}
            : { finalObservationReadback: { ...finalObservationReadback, planId: initialPlanId } })
        }
      };
    });

    for (const candidate of replayWithReusedInitialPlanId) {
      expectValid(candidate);
    }
    expect(replayWithReusedInitialPlanId
      .filter((candidate) => candidate.type === "agent.resident-plan.recorded.v2")
      .map((candidate) => candidate.payload.planId))
      .toEqual(["plan_001", "plan_002", "plan_001"]);
    expect(validateResidentLoopEventSequence(replayWithReusedInitialPlanId as never).success).toBe(false);
  });

  it("rejects a replan without its causally preceding durable observation", () => {
    const replay = v2ReplayWithPlanRecords(2);
    const secondPlan = replay.find((candidate) =>
      candidate.type === "agent.resident-plan.recorded.v2" && candidate.payload.planRevision === 1
    )!;
    const precedingObservationEventId = (
      secondPlan.payload.replanObservationReadback as { observationEventId: string }
    ).observationEventId;
    const withoutPrecedingObservation = replay.filter(
      (candidate) => candidate.id !== precedingObservationEventId
    );
    let consumed = v2BudgetUsage();
    const recounted = withoutPrecedingObservation.map((candidate, index) => {
      const actionConsumption = (candidate.payload.budget as { actionConsumption: V2BudgetUsage }).actionConsumption;
      consumed = advanceV2Budget(consumed, actionConsumption);
      return {
        ...candidate,
        sequence: index + 1,
        payload: { ...candidate.payload, budget: v2BudgetSnapshot(consumed, actionConsumption) }
      };
    });

    expect(validateResidentLoopEventSequence(recounted as never).success).toBe(false);
  });

  it("rejects a third plan that carries forward an observation from before the intervening plan", () => {
    const replay = v2ReplayWithPlanRecords(3);
    const intermediatePlan = replay.find((candidate) =>
      candidate.type === "agent.resident-plan.recorded.v2" && candidate.payload.planRevision === 1
    )!;
    const thirdPlan = replay.find((candidate) =>
      candidate.type === "agent.resident-plan.recorded.v2" && candidate.payload.planRevision === 2
    )!;
    const firstObservationEventId = (
      intermediatePlan.payload.replanObservationReadback as { observationEventId: string }
    ).observationEventId;
    const intermediateObservationEventId = (
      thirdPlan.payload.replanObservationReadback as { observationEventId: string }
    ).observationEventId;
    const firstObservation = replay.find((candidate) => candidate.id === firstObservationEventId)!;
    const intermediateObservation = replay.find(
      (candidate) => candidate.id === intermediateObservationEventId
    )!;
    const staleObservationReplay = replay
      .filter((candidate) => candidate.id !== intermediateObservation.id)
      .map((candidate) => candidate.id === thirdPlan.id
        ? {
            ...candidate,
            payload: {
              ...candidate.payload,
              replanObservationReadback: {
                ...(candidate.payload.replanObservationReadback as Record<string, unknown>),
                observationEventId: firstObservation.id,
                planId: intermediatePlan.payload.planId,
                planRevision: intermediatePlan.payload.planRevision
              }
            }
          }
        : candidate);
    let consumed = v2BudgetUsage();
    const recounted = staleObservationReplay.map((candidate, index) => {
      const actionConsumption = (candidate.payload.budget as { actionConsumption: V2BudgetUsage }).actionConsumption;
      consumed = advanceV2Budget(consumed, actionConsumption);
      return {
        ...candidate,
        sequence: index + 1,
        payload: { ...candidate.payload, budget: v2BudgetSnapshot(consumed, actionConsumption) }
      };
    });

    for (const candidate of recounted) expectValid(candidate);
    expect(validateResidentLoopEventSequence(recounted as never).success).toBe(false);
  });

  it("rejects a declared step when its prerequisite was never executed", () => {
    const replay = terminalV2Replay();
    const toolStep = replay[2]!;

    expect(validateResidentLoopEventSequence([
      replay[0]!,
      replay[1]!,
      {
        ...toolStep,
        payload: {
          ...toolStep.payload,
          stepOrdinal: 2,
          toolRequestId: "toolreq_002"
        }
      },
      {
        ...replay[3]!,
        payload: {
          ...replay[3]!.payload,
          stepOrdinal: 2,
          toolRequestId: "toolreq_002"
        }
      },
      replay[4]!
    ] as never).success).toBe(false);
  });

  it.each([
    ["observation", 3, "observationRecords"],
    ["tool step", 2, "toolSteps"],
    ["result", 4, "activeExecutionMs"]
  ] as const)("rejects a v2 replay with missing %s budget consumption", (_label, index, field) => {
    const replay = terminalV2Replay();
    expect(validateResidentLoopEventSequence(replay as never).success).toBe(true);
    const candidate = replay[index]!;
    const budget = candidate.payload.budget as {
      actionConsumption: Record<string, number>;
    };
    expect(validateResidentLoopEventSequence([
      ...replay.slice(0, index),
      {
        ...candidate,
        payload: {
          ...candidate.payload,
          budget: {
            ...budget,
            actionConsumption: { ...budget.actionConsumption, [field]: 0 }
          }
        }
      },
      ...replay.slice(index + 1)
    ] as never).success).toBe(false);
  });

  it.each([
    ["checkpoint", { checkpointEventId: "evt_unrelated_checkpoint_001" }],
    ["deadline", { resumptionDeadlineAt: "2026-07-15T18:00:00.000Z" }],
    ["next action", { nextSafeAction: "retry-unrelated-action" }]
  ] as const)("rejects a resumable result anchored to an unrelated suspension %s", (_label, mutate) => {
    const replay = approvalResumableV2Replay();
    expect(validateResidentLoopEventSequence(replay as never).success).toBe(true);
    const result = replay[5]!;
    expect(validateResidentLoopEventSequence([
      ...replay.slice(0, 5),
      {
        ...result,
        payload: {
          ...result.payload,
          resumeAnchor: {
            ...(result.payload.resumeAnchor as Record<string, unknown>),
            ...mutate
          }
        }
      }
    ] as never).success).toBe(false);
  });

  it.each([
    ["authority-stale", "resumable", "failed"],
    ["context-stale", "resumable", "failed"],
    ["allowlist-mismatch", "failed", "resumable"],
    ["provenance-missing", "failed", "resumable"],
    ["secret-detected", "failed", "resumable"]
  ] as const)("exposes a safe %s category only for its permitted outcome", (category, validOutcome, invalidOutcome) => {
    const result = terminalV2Replay()[4]!;
    const { handoffReadback: _handoffReadback, ...withoutHandoff } = result.payload;
    const resumableAnchor = {
      checkpointEventId: v2SuspensionEventId,
      resumptionDeadlineAt: "2026-07-14T18:00:00.000Z",
      nextSafeAction: "await-human-review"
    };
    expect(validateKnowledgeEvent({
      ...result,
      payload: {
        ...withoutHandoff,
        outcome: validOutcome,
        category,
        ...(validOutcome === "resumable" ? { resumeAnchor: resumableAnchor } : {})
      }
    }).success).toBe(true);
    expect(validateKnowledgeEvent({
      ...result,
      payload: {
        ...withoutHandoff,
        outcome: invalidOutcome,
        category,
        ...(invalidOutcome === "resumable" ? { resumeAnchor: resumableAnchor } : {})
      }
    }).success).toBe(false);
  });

  it.each(Object.entries(v2HardMaximums))(
    "rejects a %s ceiling above its hard maximum even when accounting is conserved",
    (field, hardMaximum) => {
      const [plan] = terminalV2Replay();
      const candidate = {
        ...plan,
        payload: {
          ...plan.payload,
          budget: {
            ...(plan.payload.budget as Record<string, unknown>),
            ceilings: {
              ...((plan.payload.budget as { ceilings: Record<string, unknown> }).ceilings),
              [field]: hardMaximum + 1
            },
            consumed: {
              ...((plan.payload.budget as { consumed: Record<string, unknown> }).consumed),
              [field]: 0
            },
            remaining: {
              ...((plan.payload.budget as { remaining: Record<string, unknown> }).remaining),
              [field]: hardMaximum + 1
            }
          }
        }
      };
      expect(validateKnowledgeEvent(candidate).success).toBe(false);
    }
  );

  it.each([
    ["failed handoff-recorded", "failed", "handoff-recorded", undefined],
    ["resumable validation-failed", "resumable", "validation-failed", {
      checkpointEventId: v2SuspensionEventId,
      nextSafeAction: "repair-the-safe-boundary",
      resumptionDeadlineAt: "2026-07-15T18:00:00.000Z"
    }],
    ["failed approval-required", "failed", "approval-required", undefined]
  ] as const)("rejects an invalid %s outcome/category pair", (_label, outcome, category, resumeAnchor) => {
    const result = terminalV2Replay()[4]!;
    const { handoffReadback: _handoffReadback, ...withoutHandoff } = result.payload;
    expect(validateKnowledgeEvent({
      ...result,
      payload: {
        ...withoutHandoff,
        outcome,
        category,
        ...(resumeAnchor === undefined ? {} : { resumeAnchor })
      }
    }).success).toBe(false);
  });

  it.each([
    ["undeclared ordinal", (replay: ReturnType<typeof terminalV2Replay>) => [
      ...replay.slice(0, 2),
      { ...replay[2]!, payload: { ...replay[2]!.payload, stepOrdinal: 3 } },
      ...replay.slice(3)
    ]],
    ["declared ordinal with swapped tool binding", (replay: ReturnType<typeof terminalV2Replay>) => [
      ...replay.slice(0, 2),
      { ...replay[2]!, payload: { ...replay[2]!.payload, toolId: "tool_other_workspace" } },
      ...replay.slice(3)
    ]],
    ["declared ordinal with swapped allowlist entry", (replay: ReturnType<typeof terminalV2Replay>) => [
      ...replay.slice(0, 2),
      { ...replay[2]!, payload: { ...replay[2]!.payload, allowlistEntryHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222" } },
      ...replay.slice(3)
    ]]
  ])("rejects a replayed tool step with %s", (_label, mutate) => {
    expect(validateResidentLoopEventSequence(mutate(terminalV2Replay()) as never).success).toBe(false);
  });

  it.each([
    ["self prerequisite", (steps: Record<string, unknown>[]) => [
      { ...steps[0]!, prerequisiteStepOrdinals: [1] },
      steps[1]!
    ]],
    ["future prerequisite", (steps: Record<string, unknown>[]) => [
      { ...steps[0]!, prerequisiteStepOrdinals: [2] },
      steps[1]!
    ]],
    ["missing prerequisite", (steps: Record<string, unknown>[]) => [
      { ...steps[0]!, prerequisiteStepOrdinals: [99] },
      steps[1]!
    ]]
  ])("rejects a plan with a %s", (_label, mutate) => {
    const [plan] = terminalV2Replay();
    expect(validateKnowledgeEvent({
      ...plan,
      payload: {
        ...plan.payload,
        steps: mutate(plan.payload.steps as Record<string, unknown>[])
      }
    }).success).toBe(false);
  });

  it.each([
    ["manifest schema version", (handoff: Record<string, unknown>) => {
      const { manifestSchemaVersion: _manifestSchemaVersion, ...narrow } = handoff;
      return narrow;
    }],
    ["final output step ID", (handoff: Record<string, unknown>) => {
      const { finalOutputStepId: _finalOutputStepId, ...narrow } = handoff;
      return narrow;
    }],
    ["H diagnostics", (handoff: Record<string, unknown>) => {
      const { diagnostics: _diagnostics, ...narrow } = handoff;
      return narrow;
    }],
    ["H diagnostic retry", (handoff: Record<string, unknown>) => ({
      ...handoff,
      diagnostics: (handoff.diagnostics as Record<string, unknown>[]).map((diagnostic) => {
        const { retry: _retry, ...narrow } = diagnostic;
        return narrow;
      })
    })],
    ["H diagnostic event IDs", (handoff: Record<string, unknown>) => ({
      ...handoff,
      diagnostics: (handoff.diagnostics as Record<string, unknown>[]).map((diagnostic) => {
        const { eventIds: _eventIds, ...narrow } = diagnostic;
        return narrow;
      })
    })],
    ["H diagnostic artifact hashes", (handoff: Record<string, unknown>) => ({
      ...handoff,
      diagnostics: (handoff.diagnostics as Record<string, unknown>[]).map((diagnostic) => {
        const { artifactHashes: _artifactHashes, ...narrow } = diagnostic;
        return narrow;
      })
    })],
    ["forged local safeDiagnostics proxy", (handoff: Record<string, unknown>) => {
      const { diagnostics: _diagnostics, manifestSchemaVersion: _manifestSchemaVersion, finalOutputStepId: _finalOutputStepId, ...narrow } = handoff;
      return { ...narrow, safeDiagnostics: [{ category: "handoff-recorded", nextSafeAction: "review-handoff" }] };
    }]
  ])("rejects a completed result with a narrowed %s H substitute", (_label, mutate) => {
    const result = terminalV2Replay()[4]!;
    expect(validateKnowledgeEvent({
      ...result,
      payload: {
        ...result.payload,
        handoffReadback: mutate(result.payload.handoffReadback as Record<string, unknown>)
      }
    }).success).toBe(false);
  });

  it("requires the completed Task119 handoff readback authority to match the resident authority", () => {
    const replay = terminalV2Replay().map((event) => structuredClone(event));
    const result = replay[4]!;
    result.payload = {
      ...result.payload,
      handoffReadback: {
        ...(result.payload.handoffReadback as Record<string, unknown>),
        authorityBinding: {
          ...((result.payload.handoffReadback as Record<string, unknown>).authorityBinding as Record<string, unknown>),
          mountGeneration: "forged_mount_generation"
        }
      }
    } as never;

    expect(validateResidentLoopEventSequence(replay as never).success).toBe(false);
  });

  it.each([
    ["plan missing workspace identity", "terminal", 0, (candidate: Record<string, unknown>) => {
      const { workspaceId: _workspaceId, ...payload } = candidate;
      return payload;
    }],
    ["plan missing descriptor binding", "terminal", 0, (candidate: Record<string, unknown>) => {
      const { workflowDescriptor: _workflowDescriptor, ...payload } = candidate;
      return payload;
    }],
    ["plan missing policy binding", "terminal", 0, (candidate: Record<string, unknown>) => {
      const { policy: _policy, ...payload } = candidate;
      return payload;
    }],
    ["plan mismatched authority policy", "terminal", 0, (candidate: Record<string, unknown>) => ({
      ...candidate,
      authority: { ...(candidate.authority as Record<string, unknown>), policyHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222" }
    })],
    ["plan malformed ten-counter accounting", "terminal", 0, (candidate: Record<string, unknown>) => ({
      ...candidate,
      budget: {
        ...(candidate.budget as Record<string, unknown>),
        remaining: { ...((candidate.budget as { remaining: Record<string, unknown> }).remaining), toolSteps: 10 }
      }
    })],
    ["observation missing plan readback", "terminal", 1, (candidate: Record<string, unknown>) => {
      const { planReadback: _planReadback, ...payload } = candidate;
      return payload;
    }],
    ["observation changed plan identity", "terminal", 1, (candidate: Record<string, unknown>) => ({
      ...candidate,
      planReadback: { ...(candidate.planReadback as Record<string, unknown>), planId: "plan_other" }
    })],
    ["tool step missing exact allowlist binding", "terminal", 2, (candidate: Record<string, unknown>) => {
      const { allowlistEntryHash: _allowlistEntryHash, ...payload } = candidate;
      return payload;
    }],
    ["tool step missing preview binding", "terminal", 2, (candidate: Record<string, unknown>) => {
      const { previewHash: _previewHash, ...payload } = candidate;
      return payload;
    }],
    ["tool step missing durable gateway readback", "terminal", 2, (candidate: Record<string, unknown>) => {
      const { gatewayReadbacks: _gatewayReadbacks, ...payload } = candidate;
      return payload;
    }],
    ["suspension missing durable checkpoint", "resumable", 4, (candidate: Record<string, unknown>) => {
      const { checkpoint: _checkpoint, ...payload } = candidate;
      return payload;
    }],
    ["suspension changed final-observation identity", "resumable", 4, (candidate: Record<string, unknown>) => ({
      ...candidate,
      finalObservationReadback: {
        ...(candidate.finalObservationReadback as Record<string, unknown>),
        runId: "run_other"
      }
    })],
    ["completed result missing complete H readback", "terminal", 4, (candidate: Record<string, unknown>) => {
      const { handoffReadback: _handoffReadback, ...payload } = candidate;
      return payload;
    }],
    ["completed result with incomplete H lifecycle proof", "terminal", 4, (candidate: Record<string, unknown>) => ({
      ...candidate,
      handoffReadback: {
        ...(candidate.handoffReadback as Record<string, unknown>),
        terminalRunEventId: undefined
      }
    })],
    ["resumable result without resume anchor", "resumable", 5, (candidate: Record<string, unknown>) => {
      const { handoffReadback: _handoffReadback, ...payload } = candidate;
      const { resumeAnchor: _resumeAnchor, ...withoutResumeAnchor } = payload;
      return withoutResumeAnchor;
    }]
  ] as const)("rejects %s", (_label, replayKind, index, mutate) => {
    const replay = replayKind === "terminal"
      ? terminalV2Replay()
      : approvalResumableV2Replay();
    const candidate = replay[index]!;
    expect(validateKnowledgeEvent({ ...candidate, payload: mutate(candidate.payload) }).success).toBe(false);
  });

  it("rejects unknown and unsafe own-data v2 input without reading an accessor", () => {
    const [plan] = terminalV2Replay();
    expect(validateKnowledgeEvent({ ...plan, payload: { ...plan.payload, unexpected: true } }).success).toBe(false);

    const payloadWithAccessor = { ...plan.payload };
    let accessorCalls = 0;
    Object.defineProperty(payloadWithAccessor, "unexpected", {
      enumerable: true,
      get: () => {
        accessorCalls += 1;
        throw new Error("v2 accessor must not run");
      }
    });
    expect(validateKnowledgeEvent({ ...plan, payload: payloadWithAccessor }).success).toBe(false);
    expect(accessorCalls).toBe(0);
  });

  it("validates strict automatic and human gateway readbacks", () => {
    const step = terminalV2Replay()[2]!;
    const automatic = [
      ["requested", "requested", {
        authorizationKind: "automatic-policy",
        stage: "requested",
        requestEventId: "evt_resident_domain_requested_001"
      }],
      ["claimed", "suspended", {
        authorizationKind: "automatic-policy",
        stage: "claimed",
        requestEventId: "evt_resident_domain_requested_001",
        executionClaimEventId: "evt_resident_domain_claimed_001"
      }],
      ["completed", "executed", {
        authorizationKind: "automatic-policy",
        stage: "completed",
        requestEventId: "evt_resident_domain_requested_001",
        executionClaimEventId: "evt_resident_domain_claimed_001",
        outcomeReceiptEventId: "evt_resident_domain_receipt_001",
        resultEventId: "evt_resident_domain_completed_001"
      }],
      ["pre-claim failed", "failed", {
        authorizationKind: "automatic-policy",
        stage: "failed",
        failurePhase: "pre-claim",
        requestEventId: "evt_resident_domain_requested_001",
        resultEventId: "evt_resident_domain_failed_001"
      }],
      ["post-claim failed", "failed", {
        authorizationKind: "automatic-policy",
        stage: "failed",
        failurePhase: "post-claim",
        requestEventId: "evt_resident_domain_requested_001",
        executionClaimEventId: "evt_resident_domain_claimed_001",
        outcomeReceiptEventId: "evt_resident_domain_receipt_001",
        resultEventId: "evt_resident_domain_failed_001"
      }]
    ] as const;
    const human = [
      ["requested", "requested", {
        authorizationKind: "human-approval",
        stage: "requested",
        requestEventId: "evt_resident_domain_requested_002"
      }],
      ["claimed", "suspended", {
        authorizationKind: "human-approval",
        stage: "claimed",
        requestEventId: "evt_resident_domain_requested_002",
        decisionEventId: "evt_resident_domain_approved_002",
        approvedBy: "human_resident_reviewer",
        approvedPreviewHash: hash,
        executionClaimEventId: "evt_resident_domain_claimed_002"
      }],
      ["completed", "executed", {
        authorizationKind: "human-approval",
        stage: "completed",
        requestEventId: "evt_resident_domain_requested_002",
        decisionEventId: "evt_resident_domain_approved_002",
        approvedBy: "human_resident_reviewer",
        approvedPreviewHash: hash,
        executionClaimEventId: "evt_resident_domain_claimed_002",
        outcomeReceiptEventId: "evt_resident_domain_receipt_002",
        resultEventId: "evt_resident_domain_completed_002"
      }],
      ["denied", "denied", {
        authorizationKind: "human-approval",
        stage: "denied",
        requestEventId: "evt_resident_domain_requested_002",
        denialEventId: "evt_resident_domain_denied_002"
      }],
      ["pre-approval failed", "failed", {
        authorizationKind: "human-approval",
        stage: "failed",
        failurePhase: "pre-approval",
        requestEventId: "evt_resident_domain_requested_002",
        resultEventId: "evt_resident_domain_failed_002"
      }],
      ["post-approval-pre-claim failed", "failed", {
        authorizationKind: "human-approval",
        stage: "failed",
        failurePhase: "post-approval-pre-claim",
        requestEventId: "evt_resident_domain_requested_002",
        decisionEventId: "evt_resident_domain_approved_002",
        approvedBy: "human_resident_reviewer",
        approvedPreviewHash: hash,
        resultEventId: "evt_resident_domain_failed_002"
      }],
      ["post-claim failed", "failed", {
        authorizationKind: "human-approval",
        stage: "failed",
        failurePhase: "post-claim",
        requestEventId: "evt_resident_domain_requested_002",
        decisionEventId: "evt_resident_domain_approved_002",
        approvedBy: "human_resident_reviewer",
        approvedPreviewHash: hash,
        executionClaimEventId: "evt_resident_domain_claimed_002",
        outcomeReceiptEventId: "evt_resident_domain_receipt_002",
        resultEventId: "evt_resident_domain_failed_002"
      }]
    ] as const;

    for (const [label, state, gatewayReadbacks] of [...automatic, ...human]) {
      const candidate = {
        ...step,
        payload: {
          ...step.payload,
          sideEffectClass: gatewayReadbacks.authorizationKind === "automatic-policy" ? "read-only" : "ledger-review",
          requiredApprovalClass: gatewayReadbacks.authorizationKind === "automatic-policy" ? "none" : "ledger-review",
          state,
          gatewayReadbacks
        }
      };
      expect(validateKnowledgeEvent(candidate).success, label).toBe(true);
    }

    const automaticRequested = automatic[0]![2];
    const humanRequested = human[0]![2];
    const invalid = [
      ["automatic decision", { ...automaticRequested, decisionEventId: "evt_fabricated_decision" }],
      ["automatic approver", { ...automaticRequested, approvedBy: "human_fabricated" }],
      ["automatic approved preview", { ...automaticRequested, approvedPreviewHash: hash }],
      ["human future decision", { ...humanRequested, decisionEventId: "evt_future_decision" }],
      ["automatic denial", {
        authorizationKind: "automatic-policy",
        stage: "denied",
        requestEventId: "evt_resident_domain_requested_001",
        denialEventId: "evt_resident_domain_denied_001"
      }],
      ["claimed without claim", {
        authorizationKind: "automatic-policy",
        stage: "claimed",
        requestEventId: "evt_resident_domain_requested_001"
      }],
      ["completed without receipt", {
        ...automatic[2]![2],
        outcomeReceiptEventId: undefined
      }],
      ["human claimed without approval tuple", {
        authorizationKind: "human-approval",
        stage: "claimed",
        requestEventId: "evt_resident_domain_requested_002",
        executionClaimEventId: "evt_resident_domain_claimed_002"
      }],
      ["compatibility approval substitute", {
        authorizationKind: "automatic-policy",
        stage: "completed",
        requestEventId: "evt_resident_domain_requested_001",
        executionClaimEventId: "evt_resident_domain_claimed_001",
        outcomeReceiptEventId: "evt_resident_domain_receipt_001",
        resultEventId: "evt_resident_domain_completed_001",
        approvedBy: "resident-automatic-policy"
      }]
    ] as const;
    const stateByGatewayStage = {
      requested: "requested",
      claimed: "suspended",
      completed: "executed",
      denied: "denied",
      failed: "failed"
    } as const;
    for (const [label, gatewayReadbacks] of invalid) {
      expect(validateKnowledgeEvent({
        ...step,
        payload: {
          ...step.payload,
          state: stateByGatewayStage[gatewayReadbacks.stage],
          gatewayReadbacks
        }
      }).success, label).toBe(false);
    }
  });

  it("validates exact ordinary not-applicable suspension checkpoints", () => {
    const suspension = approvalResumableV2Replay()[4]!;
    const ordinaryCheckpoint = {
      authorizationKind: "not-applicable",
      orchestrationCheckpointEventId: v2OrchestrationCheckpointEventId,
      resumptionDeadlineAt: "2026-07-14T18:00:00.000Z",
      nextSafeAction: "refresh-mounted-authority"
    };
    const ordinarySuspension = {
      ...suspension,
      payload: {
        ...suspension.payload,
        suspensionCategory: "authority-stale",
        checkpoint: ordinaryCheckpoint
      }
    };

    expect(validateKnowledgeEvent({
      ...ordinarySuspension,
      payload: {
        ...ordinarySuspension.payload,
        checkpoint: {
          ...ordinaryCheckpoint,
          requestEventId: v2AutomaticRequestEventId
        }
      }
    }).success, "ordinary suspension carrying gateway ID").toBe(false);
    expect(validateKnowledgeEvent(ordinarySuspension).success).toBe(true);
  });

  it("validates effect-outcome-unknown suspension and segmented replay", () => {
    const terminalFixture = terminalV2Replay();
    const resumableFixture = approvalResumableV2Replay();
    const executionClaimEventId = "evt_resident_domain_claimed_001";
    const claimedToolStep = {
      ...terminalFixture[2]!,
      context: {
        ...terminalFixture[2]!.context,
        causationId: executionClaimEventId
      },
      payload: {
        ...terminalFixture[2]!.payload,
        causationId: executionClaimEventId,
        state: "suspended",
        gatewayReadbacks: {
          authorizationKind: "automatic-policy",
          stage: "claimed",
          requestEventId: v2AutomaticRequestEventId,
          executionClaimEventId
        },
        resultArtifactHashes: []
      }
    };
    const replay = [
      terminalFixture[0]!,
      terminalFixture[1]!,
      claimedToolStep,
      terminalFixture[3]!,
      resumableFixture[4]!,
      resumableFixture[5]!
    ] as const;
    const suspension = replay[4]!;
    const result = replay[5]!;
    const logicalLocator = {
      workspaceId: v2Binding.workspaceId,
      residentAgentId: v2Binding.residentAgentId,
      taskId: v2Binding.taskId,
      attemptId: v2Binding.attemptId,
      runId: v2Binding.runId,
      planId: "plan_001",
      planRevision: 0,
      stepOrdinal: 1,
      toolRequestId: "toolreq_001",
      toolId: "tool_read_workspace",
      toolVersion: "1.0.0",
      executionCapabilityHash: hash
    };
    const automaticCheckpoint = {
      authorizationKind: "effect-outcome-unknown-automatic",
      orchestrationCheckpointEventId: v2OrchestrationCheckpointEventId,
      logicalLocator,
      requestEventId: v2AutomaticRequestEventId,
      executionClaimEventId,
      executionCapabilityHash: hash,
      resumptionDeadlineAt: "2026-07-14T18:00:00.000Z",
      nextSafeAction: "reconcile-effect-outcome"
    };
    const unknownSuspension = {
      ...suspension,
      context: {
        ...suspension.context,
        causationId: automaticCheckpoint.orchestrationCheckpointEventId
      },
      payload: {
        ...suspension.payload,
        causationId: automaticCheckpoint.orchestrationCheckpointEventId,
        suspensionCategory: "effect-outcome-unknown",
        checkpoint: automaticCheckpoint
      }
    };
    const unknownResult = {
      ...result,
      context: {
        ...result.context,
        causationId: suspension.id
      },
      payload: {
        ...result.payload,
        causationId: suspension.id,
        outcome: "resumable",
        category: "effect-outcome-unknown",
        resumeAnchor: {
          checkpointEventId: suspension.id,
          resumptionDeadlineAt: automaticCheckpoint.resumptionDeadlineAt,
          nextSafeAction: automaticCheckpoint.nextSafeAction
        }
      }
    };

    const invalid = [
      ["unknown suspension with not-applicable authority", {
        ...automaticCheckpoint,
        authorizationKind: "not-applicable"
      }],
      ["unknown suspension missing claim", (() => {
        const { executionClaimEventId: _executionClaimEventId, ...candidate } = automaticCheckpoint;
        return candidate;
      })()],
      ["unknown suspension missing locator", (() => {
        const { logicalLocator: _logicalLocator, ...candidate } = automaticCheckpoint;
        return candidate;
      })()],
      ["unknown automatic suspension carrying decision", {
        ...automaticCheckpoint,
        decisionEventId: "evt_fabricated_decision"
      }]
    ] as const;
    for (const [label, checkpoint] of invalid) {
      expect(validateKnowledgeEvent({
        ...unknownSuspension,
        payload: { ...unknownSuspension.payload, checkpoint }
      }).success, label).toBe(false);
    }

    expect.soft(validateKnowledgeEvent(unknownSuspension).success).toBe(true);
    expect.soft(validateKnowledgeEvent(unknownResult).success).toBe(true);
    expect.soft(validateResidentLoopEventSequence([
      ...replay.slice(0, 4),
      unknownSuspension,
      unknownResult
    ] as never).success).toBe(true);

    expect(validateResidentLoopEventSequence([
      ...replay.slice(0, 4),
      unknownSuspension,
      {
        ...unknownResult,
        payload: {
          ...unknownResult.payload,
          resumeAnchor: {
            ...(unknownResult.payload.resumeAnchor as Record<string, unknown>),
            checkpointEventId: "evt_other_suspension"
          }
        }
      }
    ] as never).success).toBe(false);
  });

  it("validates human effect-outcome-unknown suspension and segmented replay", () => {
    const fixture = approvalResumableV2Replay();
    const decisionEventId = "evt_resident_domain_approved_002";
    const executionClaimEventId = "evt_resident_domain_claimed_002";
    const claimedToolStep = {
      ...fixture[2]!,
      context: {
        ...fixture[2]!.context,
        causationId: executionClaimEventId
      },
      payload: {
        ...fixture[2]!.payload,
        causationId: executionClaimEventId,
        state: "suspended",
        gatewayReadbacks: {
          authorizationKind: "human-approval",
          stage: "claimed",
          requestEventId: v2HumanRequestEventId,
          decisionEventId,
          approvedBy: "human_resident_reviewer",
          approvedPreviewHash: hash,
          executionClaimEventId
        },
        resultArtifactHashes: []
      }
    };
    const suspension = fixture[4]!;
    const result = fixture[5]!;
    const logicalLocator = {
      workspaceId: v2Binding.workspaceId,
      residentAgentId: v2Binding.residentAgentId,
      taskId: v2Binding.taskId,
      attemptId: v2Binding.attemptId,
      runId: v2Binding.runId,
      planId: "plan_001",
      planRevision: 0,
      stepOrdinal: 1,
      toolRequestId: "toolreq_001",
      toolId: "tool_read_workspace",
      toolVersion: "1.0.0",
      executionCapabilityHash: hash
    };
    const humanCheckpoint = {
      authorizationKind: "effect-outcome-unknown-human",
      orchestrationCheckpointEventId: v2OrchestrationCheckpointEventId,
      logicalLocator,
      requestEventId: v2HumanRequestEventId,
      decisionEventId,
      approvedBy: "human_resident_reviewer",
      approvedPreviewHash: hash,
      executionClaimEventId,
      executionCapabilityHash: hash,
      resumptionDeadlineAt: "2026-07-14T18:00:00.000Z",
      nextSafeAction: "reconcile-effect-outcome"
    };
    const unknownSuspension = {
      ...suspension,
      context: {
        ...suspension.context,
        causationId: humanCheckpoint.orchestrationCheckpointEventId
      },
      payload: {
        ...suspension.payload,
        causationId: humanCheckpoint.orchestrationCheckpointEventId,
        suspensionCategory: "effect-outcome-unknown",
        checkpoint: humanCheckpoint
      }
    };
    const unknownResult = {
      ...result,
      context: {
        ...result.context,
        causationId: suspension.id
      },
      payload: {
        ...result.payload,
        causationId: suspension.id,
        outcome: "resumable",
        category: "effect-outcome-unknown",
        resumeAnchor: {
          checkpointEventId: suspension.id,
          resumptionDeadlineAt: humanCheckpoint.resumptionDeadlineAt,
          nextSafeAction: humanCheckpoint.nextSafeAction
        }
      }
    };
    const invalid = [
      ["unknown human suspension missing decision", (() => {
        const { decisionEventId: _decisionEventId, ...candidate } = humanCheckpoint;
        return candidate;
      })()],
      ["unknown human suspension missing approver", (() => {
        const { approvedBy: _approvedBy, ...candidate } = humanCheckpoint;
        return candidate;
      })()],
      ["unknown human suspension missing approved preview", (() => {
        const { approvedPreviewHash: _approvedPreviewHash, ...candidate } = humanCheckpoint;
        return candidate;
      })()]
    ] as const;

    for (const [label, checkpoint] of invalid) {
      expect(validateKnowledgeEvent({
        ...unknownSuspension,
        payload: { ...unknownSuspension.payload, checkpoint }
      }).success, label).toBe(false);
    }
    expect.soft(validateKnowledgeEvent(unknownSuspension).success).toBe(true);
    expect.soft(validateKnowledgeEvent(unknownResult).success).toBe(true);
    expect.soft(validateResidentLoopEventSequence([
      fixture[0]!,
      fixture[1]!,
      claimedToolStep,
      fixture[3]!,
      unknownSuspension,
      unknownResult
    ] as never).success).toBe(true);
  });
});
