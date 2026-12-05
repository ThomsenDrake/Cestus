import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { InMemoryEventLedger } from "../../packages/ontology/src/event-ledger.js";
import { createContextPackRegistry } from "../../packages/agent/src/context-packs.js";
import { assertSpecialistHandoffGates } from "../../packages/agent/src/investigative-specialist-tools.js";
import { runEvidenceTriageWorkflow } from "../../packages/agent/src/evidence-triage-workflow.js";
import { runInvestigationPlannerWorkflow } from "../../packages/agent/src/investigation-planner-workflow.js";
import { runPrrNegotiationWorkflow } from "../../packages/agent/src/prr-negotiation-workflow.js";
import { executeLocalReportBuilderWorkflow } from "../../packages/agent/src/report-builder-workflow.js";
import type { SpecialistRunnerModelInvoker } from "../../packages/agent/src/specialist-runner-kernel.js";

const now = () => "2026-08-03T12:00:00.000Z";

function memoryProbeStore() {
  const values = new Map<string, Buffer>();
  return {
    async put(content: Buffer) {
      const contentHash = `sha256:${createHash("sha256").update(content).digest("hex")}` as const;
      values.set(contentHash, Buffer.from(content));
      return { contentHash, sizeBytes: content.byteLength };
    },
    async get(contentHash: `sha256:${string}`) {
      const value = values.get(contentHash);
      if (value === undefined) throw new Error("artifact missing");
      return Buffer.from(value);
    }
  };
}
const actor = { id: "agent_default", kind: "agent" as const, label: "Resident Agent" };

export async function exerciseProductionWorkflowSurface(): Promise<{
  readonly planner: string;
  readonly triage: string;
  readonly prr: string;
  readonly report: string;
}> {
  const runtime: SpecialistRunnerModelInvoker = {
    async invokeModel() {
      throw new Error("Battery workflow surface must not invoke a model.");
    }
  };
  const base = {
    ledger: new InMemoryEventLedger(),
    actor,
    now,
    contextPacks: createContextPackRegistry(),
    runtime,
    providerReadiness: { cards: [] },
    runId: "run_battery_probe",
    taskId: "task_battery_probe",
    providerId: "provider_mistral",
    modelFamily: "mistral-large-4",
    credentialRef: {
      credentialRefId: "agent_credref_mistral",
      providerId: "provider_mistral",
      kind: "api-key-bearer" as const
    }
  };
  const planner = await runInvestigationPlannerWorkflow(base);
  assertSpecialistHandoffGates(planner.handoff);
  const triage = await runEvidenceTriageWorkflow({ ...base, evidenceIds: [] });
  let prr = "not-entered";
  try {
    await runPrrNegotiationWorkflow({
      ...base,
      prrRequestId: "prr_probe_001",
      correspondenceId: "corr_probe_001",
      jurisdictionRuleRefs: []
    });
    prr = "returned";
  } catch (error) {
    prr = error instanceof Error ? error.message : "entered";
  }
  let report = "not-entered";
  try {
    await executeLocalReportBuilderWorkflow({
      runId: "run_battery_report_probe",
      taskId: "task_battery_report_probe",
      generatedAt: now(),
      governanceEvents: [],
      requestedEvidenceIds: [],
      acceptedAssertions: [],
      reviewedClaims: [],
      passages: [],
      uncertaintyNotes: [],
      contradictionCandidates: [],
      contextPackRefs: [],
      artifactStore: memoryProbeStore()
    });
    report = "returned";
  } catch (error) {
    report = error instanceof Error ? error.message : "entered";
  }
  return {
    planner: planner.handoff.status,
    triage: triage.handoff.status,
    prr,
    report
  };
}
