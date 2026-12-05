import { describe, expect, it } from "vitest";
import { createFixtureHelixReadClient } from "../fixtures/fixture-helix-read-client.js";
import {
  bindCorpusRead,
  bindDeterministicFeeAudit,
  corpusFromPacks,
  withStatutoryAuditSignals
} from "../src/investigative-specialist-tools.js";
import {
  createContextPackRegistry,
  productionSpecialistPromptRegistrationFor,
  renderProductionSpecialistPrompt
} from "../src/index.js";
import { registerContextPackPayloadParserAuthority } from "../src/context-packs.js";
import type { AgentContextPackJsonValue } from "../src/index.js";

const now = () => "2026-07-10T01:00:00.000Z";

describe("resident corpus read and statutory audit prompt", () => {
  it("reads a non-zero hit count from a seeded local corpus", async () => {
    const client = createFixtureHelixReadClient([
      {
        label: "Passage",
        row: {
          stableKey: "passage:ev_seed_001",
          _db: "ws_seed_corpus",
          text: "northwind payment has no linked contract in the seeded corpus",
          evidenceId: "ev_seed_001",
          contentHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111"
        }
      }
    ]);
    const read = await bindCorpusRead({
      runId: "run_seed_001",
      taskId: "task_seed_001",
      databaseName: "ws_seed_corpus",
      terms: ["northwind"],
      client
    });
    expect(read.harnessToolId).toBe("investigation.harness.read");
    expect(read.helixReportHitCount).toBeGreaterThan(0);
    expect(read.hits.some((hit) => hit.snippet.toLowerCase().includes("northwind"))).toBe(true);
  });

  it("changes the rendered prompt when the fee quote changes from counsel-rate unitemized to a compliant quote", async () => {
    const hostile = await renderFeePrompt({
      rateRole: "general-counsel",
      itemized: false,
      twoSided: true,
      certifiedCopies: 2,
      reviewHours: 120,
      emailsReviewed: 6000
    });
    const compliant = await renderFeePrompt({
      rateRole: "clerical",
      itemized: true,
      twoSided: false,
      certifiedCopies: 0,
      reviewHours: 1,
      emailsReviewed: 1000
    });
    expect(hostile).not.toBe(compliant);
    expect(hostile).toMatch(/lump-sum deposit or estimate cannot be checked/);
    expect(hostile).toMatch(/not at general-counsel or outside-attorney rates/);
    expect(hostile.replace(/rateRole: general-counsel/g, "")).toMatch(/lump-sum deposit or estimate cannot be checked/);
    expect(compliant).not.toMatch(/not at general-counsel or outside-attorney rates/);
    expect(hostile).toMatch(/twoSided: true|twoSided:true/);
  });

  it("keeps correspondence that has no posture and uses the latest letter date", () => {
    const corpus = corpusFromPacks([
      {
        ref: { contextPackId: "prr-read-model.v1" },
        payload: {
          generatedAt: "2026-07-10T01:00:00.000Z",
          lifecycle: { agencyName: "example county", agencyKind: "florida-public-records" },
          correspondenceHistory: [
            { eventId: "evt_sent_001", direction: "outbound", correspondenceId: "corr_sent_001", subject: "request", occurredAt: "2026-06-01T12:00:00.000Z" },
            { eventId: "evt_reply_001", direction: "inbound", correspondenceId: "corr_reply_001", subject: "quote", occurredAt: "2026-06-20T12:00:00.000Z" }
          ]
        }
      },
      { ref: { contextPackId: "jurisdiction-pack-summary.v1" }, payload: { packName: "florida-public-records" } },
      {
        ref: { contextPackId: "evidence-summary.v1" },
        payload: {
          items: [{
            evidenceId: "ev_fee_001",
            ingestionEventId: "evt_fee_001",
            contentHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
            safeNarrative: "the county quoted a counsel-rate review"
          }]
        }
      }
    ], undefined);
    expect(corpus?.correspondence).toHaveLength(2);
    expect(corpus?.correspondence.map((round) => round.occurredOn).sort()).toEqual(["2026-06-01", "2026-06-20"]);
    expect(corpus?.asOf).toBe("2026-06-20");
    expect(corpus?.correspondence.every((round) => round.posture === undefined)).toBe(true);
  });
});

async function renderFeePrompt(fee: {
  readonly rateRole: string;
  readonly itemized: boolean;
  readonly twoSided: boolean;
  readonly certifiedCopies: number;
  readonly reviewHours: number;
  readonly emailsReviewed: number;
}): Promise<string> {
  const payload = withStatutoryAuditSignals({
    scope: { kind: "prr-request", id: "prr_fee_001" },
    lifecycle: { status: "sent", agencyName: "example county" },
    requestStream: { requestCreatedEventId: "evt_fee_001", streamHeadEventId: "evt_fee_001", streamHighWaterMark: 1, sourceEventIds: ["evt_fee_001"] },
    deadline: null,
    fee: {
      amountCents: 1_800_000,
      currency: "usd",
      challenged: true,
      reviewHours: fee.reviewHours,
      hourlyRateCents: 15_000,
      rateRole: fee.rateRole,
      format: "email-body-review",
      emailsReviewed: fee.emailsReviewed,
      extensiveUseAsserted: true,
      itemized: fee.itemized,
      twoSided: fee.twoSided,
      certifiedCopies: fee.certifiedCopies,
      requesterCategory: "other",
      evidenceIds: ["ev_fee_001"]
    },
    narrowing: null,
    correspondence: { outbound: [], inbound: [] },
    correspondenceHistory: [
      { eventId: "evt_fee_001", direction: "outbound", correspondenceId: "corr_fee_001", subject: "request", occurredAt: "2024-03-01T12:00:00.000Z" },
      { eventId: "evt_fee_002", direction: "inbound", correspondenceId: "corr_fee_002", subject: "quote", occurredAt: "2024-03-20T12:00:00.000Z" }
    ],
    production: { batches: [], evidenceIds: ["ev_fee_001"], exemptions: [], stalling: { possible: false, confirmed: false, signals: [] } },
    diagnostics: [],
    gates: [],
    sourceRefs: { correspondence: [], evidence: [] },
    omissions: []
  }, "florida-public-records");
  const audit = bindDeterministicFeeAudit([
    { ref: { contextPackId: "prr-read-model.v1" }, payload },
    { ref: { contextPackId: "jurisdiction-pack-summary.v1" }, payload: { packName: "florida-public-records" } }
  ]);
  expect(audit?.feeAuditRef).toMatch(/^sha256:/);
  const registry = createContextPackRegistry();
  const payloads: Record<string, AgentContextPackJsonValue> = {
    "prr-read-model.v1": payload as AgentContextPackJsonValue,
    "jurisdiction-pack-summary.v1": {
      schemaVersion: "jurisdiction-pack-summary-context.v1",
      packName: "florida-public-records",
      packVersion: "0.1.0",
      jurisdiction: "Florida",
      citedRules: [{ kind: "fee", id: "rule_fl_copying_001", ruleRef: "jurisdiction-rule:florida-public-records@0.1.0:rule_fl_copying_001", label: "copying", citation: "chapter 119 copying" }],
      advisoryPosture: { summary: "advisory only", status: "review" },
      omissions: []
    },
    "governance-locks.v1": { items: { activeLocks: [], governanceRestrictions: [] } },
    "evidence-summary.v1": { items: [{ evidenceId: "ev_fee_001", ingestionEventId: "evt_fee_001", contentHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222", occurrenceIds: ["occurrence_fee"], safeNarrative: "the county quoted a body review of the mailbox" }] },
    "agent-memory-summary.v1": { memory: { activeMemory: [], aggregateCounts: { active: 0 }, sourceEventIds: ["evt_fee_001"], artifactHashes: [] } },
    "task-run-history.v1": { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.projection.task-run-history", tasks: [], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 0 }, sourceEventIds: ["evt_fee_001"], artifactHashes: [] } },
    "workspace-runtime-status.v1": { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } }
  };
  for (const contextPackId of Object.keys(payloads)) {
    const parser = (value: AgentContextPackJsonValue) => value;
    Object.defineProperty(parser, "cestusContextPackParserId", { value: contextPackId });
    registerContextPackPayloadParserAuthority(parser);
    registry.register({
      descriptor: { contextPackId, version: 1, label: contextPackId, maxBytes: 262_144, requiredProvenanceKinds: ["event"], redactionPolicy: "safe-summary-only", sourceProjection: "statutory-audit" },
      parsePayload: parser,
      build: () => ({
        contextPackId,
        version: 1,
        generatedAt: now(),
        payload: payloads[contextPackId]!,
        safeSummary: "synthetic fee corpus",
        provenanceRefs: ["event:evt_fee_001"],
        sourceEventIds: ["evt_fee_001"],
        ...(contextPackId === "prr-read-model.v1" ? { scope: { kind: "prr-request", id: "prr_fee_001" } } : {}),
        sizeBudgetBytes: 262_144
      })
    });
  }
  const registration = productionSpecialistPromptRegistrationFor("prr-negotiation");
  const resolvedContextPacks = await Promise.all(registration.contextRequirements.map(async (requirement) =>
    await registry.buildResolved(requirement.contextPackId)
  ));
  return renderProductionSpecialistPrompt({
    taskId: "task_fee_001",
    runId: "run_fee_001",
    runType: "prr-negotiation",
    generatedAt: now(),
    scope: { kind: "prr-request", refs: ["prr_fee_001"], associatedPrrRequestId: "prr_fee_001" },
    resolvedContextPacks
  }).text;
}
