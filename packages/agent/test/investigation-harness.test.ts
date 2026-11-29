import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sha256ContentHash } from "../../helix-contrib/src/index.js";
import { HelixProjectionLagError } from "../../ontology/src/helix-watermark.js";
import { runI4HarnessEval } from "../../../scripts/helix/harness-eval.js";
import { createFixtureHelixReadClient } from "../fixtures/fixture-helix-read-client.js";
import {
  I4_BASELINE_DATABASE,
  I4_BASELINE_QUESTIONS,
  I4_WRONG_CLAIM_ID,
  baselineHelixRows,
  baselineLedgerEvents,
  baselinePassage,
  createI4BaselinePlanner
} from "../fixtures/i4-cross-agency-baseline.js";
import {
  executeInvestigationHarness,
  investigationHarnessReadRequest,
  investigationHarnessReadTool,
  type InvestigationHarnessPlanner
} from "../src/investigation-harness.js";
import { approvalClassForSideEffect } from "../src/permission-policy.js";

describe("investigation harness eval", () => {
  it("reproduces 14 / 1 / 6 and classifies the 48-hour row as wrong", async () => {
    const result = await runI4HarnessEval();
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.lines).toContain("verified 14");
    expect(result.lines).toContain("wrong 1");
    expect(result.lines).toContain("unverifiable 6");
    expect(result.lines).toContain("unsupported 0");
    expect(result.lines).toContain(`${I4_WRONG_CLAIM_ID} out-of-context`);
    expect(result.lines).toContain(`${I4_WRONG_CLAIM_ID} stated no`);
    expect(result.lines).toContain("ledger-events unchanged");
    expect(result.lines).toContain("stale-watermark refused");
    expect(result.answer?.statements.map((statement) => statement.claimId)).not.toContain(I4_WRONG_CLAIM_ID);
    expect(result.answer?.statements).toHaveLength(14);
    const wrong = result.answer?.flags.find((flag) => flag.claimId === I4_WRONG_CLAIM_ID);
    expect(wrong?.classification).toBe("out-of-context");
    expect(wrong?.reason).toContain("ICE hold");
    const revocation = baselinePassage("osceola-moa-p4");
    expect(revocation.page).toBe(4);
    expect(revocation.text).toContain("notification to the other party");
    expect(revocation.text).toContain("48 hours");
    expect(revocation.text).not.toContain("ICE hold");
    expect(result.answer?.toolId).toBe("investigation.harness.read");
  });
});

describe("investigation harness grounding", () => {
  it("is the read-only gateway tool and does not call a model provider", () => {
    expect(investigationHarnessReadTool.sideEffectClass).toBe("read-only");
    expect(investigationHarnessReadTool.requiredApprovalClass).toBe("none");
    expect(investigationHarnessReadTool.requiredApprovalClass).toBe(
      approvalClassForSideEffect(investigationHarnessReadTool.sideEffectClass)
    );
    expect(investigationHarnessReadTool.writesLedger).toBe(false);
    const request = investigationHarnessReadRequest({
      toolRequestId: "toolreq_harness_read",
      residentAgentId: "agent_resident",
      taskId: "task_harness",
      runId: "run_harness",
      databaseName: I4_BASELINE_DATABASE
    });
    expect(request.toolId).toBe("investigation.harness.read");
    expect(request.sideEffectClass).toBe("read-only");
    expect(request.requiredApprovalClass).toBe("none");

    const source = readFileSync(new URL("../src/investigation-harness.ts", import.meta.url), "utf8");
    expect(source).not.toContain("executeWrite");
    expect(source).not.toContain("knowledge.reviewed");
    expect(source).not.toContain(".snippet");
    expect(source).not.toContain("fetch(");
    expect(source).not.toContain("openai");
    expect(source).not.toContain("anthropic");
    expect(source).not.toContain("mistral.ai");
    expect(source).not.toMatch(/https?:\/\//);
  });

  it("refuses a writing side effect and a stale watermark before planning", async () => {
    const planner: InvestigationHarnessPlanner = {
      async plan() {
        throw new Error("planner ran");
      }
    };
    await expect(
      executeInvestigationHarness({
        databaseName: I4_BASELINE_DATABASE,
        questions: [...I4_BASELINE_QUESTIONS],
        client: createFixtureHelixReadClient(baselineHelixRows({ current: true })),
        ledger: { async readAll() { return baselineLedgerEvents(); } },
        planner,
        sideEffectClass: "external-message-send"
      })
    ).rejects.toThrow(/read-only/);

    await expect(
      executeInvestigationHarness({
        databaseName: I4_BASELINE_DATABASE,
        questions: [...I4_BASELINE_QUESTIONS],
        client: createFixtureHelixReadClient(baselineHelixRows({ current: false })),
        ledger: { async readAll() { return baselineLedgerEvents(); } },
        planner
      })
    ).rejects.toBeInstanceOf(HelixProjectionLagError);
  });

  it("flags a changed quote hash as unverifiable and an absent literal as unsupported", async () => {
    const page = baselinePassage("osceola-moa-p8");
    const rows = baselineHelixRows({ current: true }).map((node) => {
      if (node.label === "Passage" && node.row.stableKey === page.passageId) {
        return {
          ...node,
          row: { ...node.row, text: `${page.text} revised by a later OCR pass` }
        };
      }
      return node;
    });
    const changed = await executeInvestigationHarness({
      databaseName: I4_BASELINE_DATABASE,
      questions: ["Which page states the effective date?"],
      client: createFixtureHelixReadClient(rows),
      ledger: { async readAll() { return baselineLedgerEvents(); } },
      planner: {
        async plan() {
          return {
            queries: [{ queryId: "q1", terms: ["signature"] }],
            claims: [
              {
                claimId: "effective-after-ocr",
                queryId: "q1",
                statement: "The MOA becomes effective upon signature of both parties.",
                literals: [{ type: "string", value: "becomes effective upon signature of both parties." }],
                citation: {
                  evidenceId: page.evidenceId,
                  extractionId: page.extractionId,
                  locator: page.locator,
                  quoteHash: page.quoteHash
                }
              }
            ]
          };
        }
      }
    });
    expect(changed.statements).toEqual([]);
    expect(changed.flags.map((flag) => flag.classification)).toEqual(["unverifiable"]);
    expect(changed.flags[0]?.reason).toMatch(/quote hash/);
    expect(sha256ContentHash(`${page.text} revised by a later OCR pass`)).not.toBe(page.quoteHash);

    const unsupported = await executeInvestigationHarness({
      databaseName: I4_BASELINE_DATABASE,
      questions: ["Does page 8 name a per-diem rate?"],
      client: createFixtureHelixReadClient(baselineHelixRows({ current: true })),
      ledger: { async readAll() { return baselineLedgerEvents(); } },
      planner: {
        async plan() {
          return {
            queries: [{ queryId: "q-page", terms: ["signature"] }],
            claims: [
              {
                claimId: "missing-literal",
                queryId: "q-page",
                statement: "Page 8 states a per-diem rate.",
                literals: [{ type: "string", value: "per-diem" }],
                citation: {
                  evidenceId: page.evidenceId,
                  extractionId: page.extractionId,
                  locator: page.locator,
                  quoteHash: page.quoteHash
                }
              }
            ]
          };
        }
      }
    });
    expect(unsupported.statements).toEqual([]);
    expect(unsupported.flags[0]?.classification).toBe("unsupported");
  });

  it("does not answer the hand-scored questions from a planner that was not given those questions", async () => {
    await expect(
      executeInvestigationHarness({
        databaseName: I4_BASELINE_DATABASE,
        questions: ["What is the weather?"],
        client: createFixtureHelixReadClient(baselineHelixRows({ current: true })),
        ledger: { async readAll() { return baselineLedgerEvents(); } },
        planner: createI4BaselinePlanner()
      })
    ).rejects.toThrow(/hand-scored questions/);
  });
});
