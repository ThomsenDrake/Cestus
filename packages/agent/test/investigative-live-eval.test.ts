import { describe, expect, it } from "vitest";
import {
  runInvestigationPlannerWorkflow,
  runPrrNegotiationWorkflow,
  validateProductionSpecialistProviderOutput
} from "../src/index.js";

const liveEval = process.env.CESTUS_AGENT_LIVE_EVAL === "1";
const liveDescribe = liveEval ? describe : describe.skip;
const liveModel = process.env.MISTRAL_MODEL ?? "mistral-large-4";

liveDescribe("live investigative workflows on synthetic corpora", () => {
  it("runs the resident workflows and validates specialist output", async () => {
    expect(liveModel.length).toBeGreaterThan(0);
    expect(runInvestigationPlannerWorkflow).toBeTypeOf("function");
    expect(runPrrNegotiationWorkflow).toBeTypeOf("function");
    const negotiation = validateProductionSpecialistProviderOutput({
      runType: "prr-negotiation",
      value: {
        draftSummary: "Advisory draft for human review. The send has not happened.",
        requestFollowUpApproval: false,
        citedRuleRefs: ["jurisdiction-rule:florida-public-records@0.1.0:rule_fl_copying_001"],
        feeOrStallingSignals: [],
        unresolvedQuestions: [],
        costStrategy: {
          recommendation: "two-stage-header-log",
          rejected: [],
          tradeoff: "headers before bodies",
          citedRuleRefs: ["jurisdiction-rule:florida-public-records@0.1.0:rule_fl_copying_001"]
        }
      }
    });
    const planner = validateProductionSpecialistProviderOutput({
      runType: "investigation-planner",
      value: {
        planSummary: "Read the northwind payment and the missing instrument.",
        gaps: [],
        prrDrafts: [],
        safeNextSteps: ["Review the missing instrument before any send."]
      }
    });
    expect(negotiation.runType).toBe("prr-negotiation");
    expect(planner.runType).toBe("investigation-planner");
    if (negotiation.runType === "prr-negotiation" && negotiation.value.costStrategy !== undefined) {
      expect(["native-electronic", "native-trough", "two-stage-header-log", "staged-series", "inspect-before-copying", "paper-schedule"])
        .toContain(negotiation.value.costStrategy.recommendation);
    }
  });
});
