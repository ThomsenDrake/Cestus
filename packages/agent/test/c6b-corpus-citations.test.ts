import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildResolvedContextPack,
  createContextPackRegistry,
  registerContextPackPayloadParserAuthority,
  type AgentContextPackJsonValue
} from "../src/context-packs.js";
import { createSpecialistDerivativeArtifactStore } from "../src/index.js";
import {
  registerCorpusPassagesContextPack,
  verifyCorpusPassageCitations,
  type CorpusPassagesPayload
} from "../src/investigative-specialist-tools.js";
import {
  createMountedProductionPromptReadbackAuthority,
  issueMountedProductionPromptReadback
} from "../src/production-prompt-readback.js";
import {
  deriveProductionSpecialistRepairPrompt,
  productionSpecialistPromptRegistrationFor,
  renderProductionSpecialistPrompt
} from "../src/production-specialist-prompts.js";
import {
  MAX_CORPUS_PASSAGE_CITATIONS,
  validateProductionSpecialistProviderOutput
} from "../src/production-specialist-output-contracts.js";
import { serializePromptArtifactEnvelope } from "../src/prompt-artifacts.js";
import { FakeModelProvider } from "../src/provider.js";
import { runPrrNegotiationWorkflow } from "../src/prr-negotiation-workflow.js";
import { assembleLocalReportPacket } from "../src/report-builder-workflow.js";
import { createAgentRuntime } from "../src/runtime.js";
import { issueMountedSpecialistHandoffAuthorityWitness } from "../src/specialist-handoff-authority.js";
import { buildTaskAttemptId } from "../src/task-orchestrator-events.js";
import { FileBlobStore, InMemoryEventLedger, type ActorRef } from "../../ontology/src/index.js";

type ContentHash = `sha256:${string}`;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const sha256 = (value: string): ContentHash =>
  `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;

const now = () => "2026-08-12T10:00:00.000Z";
const actor: ActorRef = { id: "agent_default", kind: "agent", label: "Cestus Agent" };

const passageAText = "Harbor Logistics agreed to deliver monthly audit logs to the county clerk by the fifth business day.";
const passageBText = "The records custodian quoted forty-two hours of clerical review at twenty-eight dollars per hour.";

const offeredPassageA = {
  passageId: "passage_contract_01",
  evidenceId: "ev_contract_01",
  contentHash: sha256("contract-body-01"),
  locator: "page 2",
  matchedBy: ["exact", "bm25"] as ("exact" | "bm25")[],
  text: passageAText,
  textSha256: sha256(passageAText)
} as const;

const offeredPassageB = {
  passageId: "passage_letter_02",
  evidenceId: "ev_letter_02",
  contentHash: sha256("letter-body-02"),
  locator: "paragraph 1",
  matchedBy: ["bm25"] as ("exact" | "bm25")[],
  text: passageBText,
  textSha256: sha256(passageBText)
} as const;

interface TestCorpusPassage {
  readonly passageId: string;
  readonly evidenceId: string;
  readonly contentHash: ContentHash;
  readonly locator: string;
  readonly matchedBy: readonly ("exact" | "bm25")[];
  readonly text: string;
  readonly textSha256: ContentHash;
}

function boundCorpusPayload(passages: readonly TestCorpusPassage[]): CorpusPassagesPayload {
  return {
    schemaVersion: "corpus-passages.v1",
    status: "bound",
    trust: "untrusted-source-text",
    queryPlan: { exact: ["Harbor Logistics"], bm25: ["audit logs"] },
    bm25: "ranked",
    passages: passages.map((passage) => ({ ...passage, matchedBy: [...passage.matchedBy] })),
    omitted: { outOfScope: 0, governance: 0, secretRisk: 0, overLength: 0, budget: 0 }
  };
}

describe("Phase 1 C6b corpus passages prompts and verbatim citation verification", () => {
  it.each([
    {
      runType: "timeline-builder" as const,
      scope: { kind: "task" as const, refs: ["task_c6b_timeline"] }
    },
    {
      runType: "report-builder" as const,
      scope: { kind: "task" as const, refs: ["task_c6b_report"] }
    },
    {
      runType: "prr-negotiation" as const,
      scope: { kind: "prr-request" as const, refs: ["prr_c6b_001"], associatedPrrRequestId: "prr_c6b_001" }
    }
  ])("renders bound corpus-passages.v1 passages with clean pass-1 hygiene on $runType", async ({ runType, scope }) => {
    const registration = productionSpecialistPromptRegistrationFor(runType);
    expect(registration.contextRequirements.some((req) => req.contextPackId === "corpus-passages.v1" && req.requirementMode === "always")).toBe(true);

    const registry = createContextPackRegistry();
    for (const requirement of registration.contextRequirements) {
      if (requirement.requirementMode !== "always") continue;
      const parser = (payload: AgentContextPackJsonValue) => payload;
      Object.defineProperty(parser, "cestusContextPackParserId", { value: requirement.contextPackId });
      registerContextPackPayloadParserAuthority(parser);
      registry.register({
        descriptor: {
          contextPackId: requirement.contextPackId,
          version: 1,
          label: `C6b ${requirement.contextPackId}`,
          maxBytes: 65_536,
          requiredProvenanceKinds: ["event-id"],
          redactionPolicy: "safe-summary",
          sourceProjection: "agent.test"
        },
        parsePayload: parser,
        build: () => buildResolvedContextPack({
          contextPackId: requirement.contextPackId,
          version: 1,
          generatedAt: now(),
          payload: samplePackPayload(requirement.contextPackId),
          safeSummary: `Verified ${requirement.contextPackId}.`,
          provenanceRefs: ["evt_c6b_001"],
          ...(requirement.contextPackId === "prr-read-model.v1" ? { scope: { kind: "prr-request", id: "prr_c6b_001" } } : {})
        })
      });
    }

    const resolvedContextPacks = await Promise.all(
      registration.contextRequirements
        .filter((req) => req.requirementMode === "always")
        .map(async (req) => await registry.buildResolved(req.contextPackId))
    );
    const rendered = renderProductionSpecialistPrompt({
      taskId: `task_c6b_${runType}`,
      runId: `run_c6b_${runType}`,
      runType,
      generatedAt: now(),
      scope,
      resolvedContextPacks
    });

    expect(rendered.text).toContain("Context pack ID: corpus-passages.v1");
    expect(rendered.text).toContain(offeredPassageA.passageId);
    expect(rendered.text).toContain(offeredPassageA.text);
    expect(rendered.text).toContain("passageCitations");
    expect(rendered.text).not.toContain("has not been sent");
    expect(rendered.text).not.toContain("was not filed");
  });

  it("verifies verbatim citations against offered corpus-passages.v1 and audits dropped invalid quotes", () => {
    const corpus = boundCorpusPayload([offeredPassageA, offeredPassageB]);
    const allowedEvidence = new Map<string, `sha256:${string}`>([
      [offeredPassageA.evidenceId, offeredPassageA.contentHash],
      [offeredPassageB.evidenceId, sha256("wrong-hash")]
    ]);
    const result = verifyCorpusPassageCitations(
      [
        {
          passageId: offeredPassageA.passageId,
          quote: "monthly audit logs to the county clerk"
        },
        {
          passageId: offeredPassageA.passageId,
          quote: "fabricated quote not present in passage"
        },
        {
          passageId: offeredPassageB.passageId,
          quote: "forty-two hours of clerical review"
        },
        {
          passageId: "passage_unoffered_99",
          quote: "unoffered quote"
        }
      ],
      corpus,
      allowedEvidence
    );

    expect(result.citations).toEqual([
      {
        evidenceId: offeredPassageA.evidenceId,
        contentHash: offeredPassageA.contentHash,
        passageId: offeredPassageA.passageId,
        quote: "monthly audit logs to the county clerk",
        startUtf16: passageAText.indexOf("monthly audit logs to the county clerk"),
        endUtf16: passageAText.indexOf("monthly audit logs to the county clerk") + "monthly audit logs to the county clerk".length
      }
    ]);
    expect(result.droppedCitationCount).toBe(3);
  });

  it("reads corpus passages on a PRR-only registry without accepted-graph-projection.v1 and extracts PRR query seeds", async () => {
    const registry = createContextPackRegistry();
    const prrParser = (payload: AgentContextPackJsonValue) => payload;
    Object.defineProperty(prrParser, "cestusContextPackParserId", { value: "prr-read-model.v1" });
    registerContextPackPayloadParserAuthority(prrParser);
    registry.register({
      descriptor: {
        contextPackId: "prr-read-model.v1",
        version: 1,
        label: "PRR read model",
        maxBytes: 65_536,
        requiredProvenanceKinds: ["event-id"],
        redactionPolicy: "safe-summary",
        sourceProjection: "prr.test"
      },
      parsePayload: prrParser,
      build: () => buildResolvedContextPack({
        contextPackId: "prr-read-model.v1",
        version: 1,
        generatedAt: now(),
        payload: samplePackPayload("prr-read-model.v1"),
        safeSummary: "PRR summary.",
        provenanceRefs: ["evt_prr_001"],
        scope: { kind: "prr-request", id: "prr_c6b_001" }
      })
    });
    const evParser = (payload: AgentContextPackJsonValue) => payload;
    Object.defineProperty(evParser, "cestusContextPackParserId", { value: "evidence-summary.v1" });
    registerContextPackPayloadParserAuthority(evParser);
    registry.register({
      descriptor: {
        contextPackId: "evidence-summary.v1",
        version: 1,
        label: "Evidence summary",
        maxBytes: 65_536,
        requiredProvenanceKinds: ["event-id"],
        redactionPolicy: "safe-summary",
        sourceProjection: "evidence.test"
      },
      parsePayload: evParser,
      build: () => buildResolvedContextPack({
        contextPackId: "evidence-summary.v1",
        version: 1,
        generatedAt: now(),
        payload: samplePackPayload("evidence-summary.v1"),
        safeSummary: "Evidence summary.",
        provenanceRefs: ["evt_ev_001"]
      })
    });

    const ledger = new InMemoryEventLedger();
    await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_letter_02",
      context: {
        actor: { id: "actor_human", kind: "human", label: "Investigator" },
        occurredAt: now(),
        correlationId: "corr_prr_seed",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", ingestion: "0.1.0" }
      },
      payload: {
        evidenceId: offeredPassageB.evidenceId,
        source: { kind: "file", label: "letter.txt" },
        contentHash: offeredPassageB.contentHash,
        mediaType: "text/plain",
        sizeBytes: 120
      }
    });
    const seenQueries: string[] = [];
    registerCorpusPassagesContextPack(registry, {
      generatedAt: now(),
      source: {
        readEvents: async () => await ledger.readAll(),
        searchPassagesBatch: async (queries) => {
          seenQueries.push(...queries.map((q) => q.text));
          return queries.map(() => [
            {
              passageId: offeredPassageB.passageId,
              evidenceId: offeredPassageB.evidenceId,
              contentHash: offeredPassageB.contentHash,
              locator: offeredPassageB.locator,
              text: offeredPassageB.text,
              score: 0.9
            }
          ]);
        }
      }
    });

    const resolved = await registry.buildResolved("corpus-passages.v1");
    expect(seenQueries.some((q) => q.includes("Harbor County Clerk") || q.includes("Fee quote for audit logs"))).toBe(true);
    expect(resolved.payload).toMatchObject({
      status: "bound",
      passages: [expect.objectContaining({ passageId: offeredPassageB.passageId })]
    });
  });

  it("checks verbatim passageCitations and omits withheld evidence in assembleLocalReportPacket", async () => {
    const ledger = new InMemoryEventLedger();
    const context = {
      actor: { id: "actor_human", kind: "human" as const, label: "Investigator" },
      occurredAt: now(),
      correlationId: "corr_report_c6b",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: "0.1.0" }
    };
    const evA = await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_contract_01",
      context,
      payload: {
        evidenceId: offeredPassageA.evidenceId,
        source: { kind: "file", label: "contract.txt" },
        contentHash: offeredPassageA.contentHash,
        mediaType: "text/plain",
        sizeBytes: 120
      }
    });
    const evB = await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_letter_02",
      context,
      payload: {
        evidenceId: offeredPassageB.evidenceId,
        source: { kind: "file", label: "letter.txt" },
        contentHash: offeredPassageB.contentHash,
        mediaType: "text/plain",
        sizeBytes: 120
      }
    });
    const propA = await ledger.append({
      type: "assertion.proposed",
      version: 1,
      streamId: "assertion_as_contract_01",
      context: { ...context, causationId: evA.id },
      payload: {
        assertionId: "as_contract_01",
        evidenceId: offeredPassageA.evidenceId,
        predicate: "audit_log_delivery",
        object: "monthly by fifth business day",
        confidence: 0.9,
        reviewState: "proposed"
      }
    });
    const accA = await ledger.append({
      type: "assertion.accepted",
      version: 1,
      streamId: "assertion_as_contract_01",
      context: { ...context, causationId: propA.id },
      payload: {
        assertionId: "as_contract_01",
        acceptedBy: "actor_human",
        rationale: "Verified against contract."
      }
    });
    const events = await ledger.readAll();

    const packet = assembleLocalReportPacket({
      runId: "run_report_c6b",
      taskId: "task_report_c6b",
      generatedAt: now(),
      governanceEvents: events,
      requestedEvidenceIds: [offeredPassageA.evidenceId, offeredPassageB.evidenceId],
      acceptedAssertions: [{
        assertionId: "as_contract_01",
        evidenceId: offeredPassageA.evidenceId,
        evidenceContentHash: offeredPassageA.contentHash,
        proposedByEventId: propA.id,
        acceptedByEventId: accA.id,
        sourceEventIds: [evA.id, propA.id, accA.id],
        safeStatement: "Harbor Logistics agreed to monthly audit logs."
      }],
      reviewedClaims: [],
      passages: [{
        passageId: "p_01",
        sectionId: "sec_01",
        sectionTitle: "Findings",
        text: "Harbor Logistics agreed to monthly audit logs.",
        sourceRefs: ["as_contract_01"]
      }],
      contradictionCandidates: [],
      uncertaintyNotes: [],
      corpusPassages: boundCorpusPayload([offeredPassageA, offeredPassageB]),
      corpusPassageCitations: [
        {
          passageId: offeredPassageA.passageId,
          quote: "monthly audit logs to the county clerk"
        },
        {
          passageId: offeredPassageB.passageId,
          quote: "forty-two hours of clerical review"
        },
        {
          passageId: offeredPassageA.passageId,
          quote: "fabricated quote"
        }
      ],
      withheldEvidenceIds: new Set([offeredPassageB.evidenceId])
    });

    expect(evB.id).toBeTruthy();
    expect(packet.passageCitations).toEqual([{
      evidenceId: offeredPassageA.evidenceId,
      contentHash: offeredPassageA.contentHash,
      passageId: offeredPassageA.passageId,
      quote: "monthly audit logs to the county clerk",
      startUtf16: passageAText.indexOf("monthly audit logs to the county clerk"),
      endUtf16: passageAText.indexOf("monthly audit logs to the county clerk") + "monthly audit logs to the county clerk".length
    }]);
    expect(packet.citationAudit).toEqual({
      offeredPassageCount: 2,
      citedPassageCount: 1,
      droppedCitationCount: 2
    });
  });

  it("verifies verbatim passageCitations and audits dropped quotes in runPrrNegotiationWorkflow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cestus-c6b-prr-citations-"));
    tempDirs.push(dir);
    const ledger = new InMemoryEventLedger();
    const runtime = createAgentRuntime({
      ledger,
      actor,
      now,
      providers: [new FakeModelProvider({
        providerId: "provider_fake_local",
        modelFamilies: ["fake-local"],
        responseText: JSON.stringify({
          draftSummary: "Advisory review of the county fee quote requesting an itemized breakdown.",
          requestFollowUpApproval: false,
          citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_deadline_001"],
          jurisdictionRefs: ["jurisdiction_us_federal_foia_001"],
          deadlineRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_deadline_001"],
          deadlineNotes: ["Statutory response timeline remains open under cited deadline rule."],
          feeOrStallingSignals: ["Quoted clerical review rate warrants itemization."],
          unresolvedQuestions: [],
          costStrategy: {
            recommendation: "two-stage-header-log",
            rejected: [],
            tradeoff: "Itemization clarifies billed clerical review hours.",
            citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_deadline_001"]
          },
          passageCitations: [
            {
              passageId: offeredPassageB.passageId,
              quote: "forty-two hours of clerical review"
            },
            {
              passageId: offeredPassageB.passageId,
              quote: "invented quote not present in corpus"
            }
          ]
        })
      })]
    });
    await runtime.initializeDefaultIdentity({ workspaceId: "ws_prr_c6b" });
    await runtime.createTask({
      taskId: "task_prr_c6b",
      title: "Review county fee quote",
      requestedBy: actor.id,
      priority: "normal"
    });
    const scope = { kind: "prr-request" as const, refs: ["prr_c6b_001"], associatedPrrRequestId: "prr_c6b_001" };
    await runtime.startRun({
      runId: "run_prr_c6b",
      taskId: "task_prr_c6b",
      runType: "prr-negotiation",
      scope: { kind: "workspace", refs: ["ws_prr_c6b"] }
    });

    const registry = createContextPackRegistry();
    const registration = productionSpecialistPromptRegistrationFor("prr-negotiation");
    for (const requirement of registration.contextRequirements) {
      const parser = (payload: AgentContextPackJsonValue) => payload;
      Object.defineProperty(parser, "cestusContextPackParserId", { value: requirement.contextPackId });
      registerContextPackPayloadParserAuthority(parser);
      registry.register({
        descriptor: {
          contextPackId: requirement.contextPackId,
          version: 1,
          label: `C6b PRR ${requirement.contextPackId}`,
          maxBytes: 65_536,
          requiredProvenanceKinds: ["event-id"],
          redactionPolicy: "safe-summary",
          sourceProjection: "prr.test"
        },
        parsePayload: parser,
        build: () => buildResolvedContextPack({
          contextPackId: requirement.contextPackId,
          version: 1,
          generatedAt: now(),
          payload: samplePackPayload(requirement.contextPackId),
          safeSummary: `Verified ${requirement.contextPackId}.`,
          provenanceRefs: ["evt_prr_001"],
          ...(requirement.contextPackId === "prr-read-model.v1" ? { scope: { kind: "prr-request", id: "prr_c6b_001" } } : {})
        })
      });
    }

    const resolvedContextPacks = await Promise.all(
      registration.contextRequirements.map(async (req) => await registry.buildResolved(req.contextPackId))
    );
    const rendered = renderProductionSpecialistPrompt({
      taskId: "task_prr_c6b",
      runId: "run_prr_c6b",
      runType: "prr-negotiation",
      generatedAt: now(),
      scope,
      resolvedContextPacks
    });
    const serialized = Buffer.from(serializePromptArtifactEnvelope(rendered));
    const witness = await issueMountedProductionPromptReadback({
      serializedEnvelope: serialized,
      authoritativeResolvedContextPacks: rendered.resolvedContextPacks,
      authority: createMountedProductionPromptReadbackAuthority({
        currentMount: () => ({ workspaceId: "ws_prr_c6b", rootDir: dir, blobRoot: join(dir, "blobs") })
      }),
      rereadCanonicalBytes: async () => Buffer.from(serialized)
    });
    const blobStore = new FileBlobStore(join(dir, "derivatives"));
    const derivativeStore = createSpecialistDerivativeArtifactStore(blobStore);
    const handoffStore = { put: derivativeStore.put, get: blobStore.get.bind(blobStore) };
    const started = (await ledger.readStream("agent_run_run_prr_c6b")).find((event) =>
      event.type === "agent.specialist-run.started"
    )!;
    const handoffAuthorityWitness = issueMountedSpecialistHandoffAuthorityWitness({
      authorityBinding: {
        workspaceIdentityHash: sha256("ws_prr_c6b"),
        mountGeneration: "prr-c6b-gen-1",
        ledgerStoreIdentity: "prr-c6b-ledger-1",
        artifactStoreIdentity: "prr-c6b-artifacts-1",
        ledgerHighWaterEventId: started.id,
        policyHash: sha256("prr-c6b-policy"),
        activeLocksHash: sha256("prr-c6b-locks")
      },
      taskLifecycle: {
        taskId: "task_prr_c6b",
        attemptId: buildTaskAttemptId({ taskId: "task_prr_c6b", runType: "prr-negotiation", retryGeneration: 0 }),
        runId: "run_prr_c6b",
        runType: "prr-negotiation",
        retryGeneration: 0
      },
      revalidateCurrent: async () => undefined
    });

    const result = await runPrrNegotiationWorkflow({
      ledger,
      actor,
      now,
      contextPacks: registry,
      scope,
      runtime,
      providerReadiness: {
        schemaVersion: "agent-provider-readiness.v1",
        generatedAt: now(),
        cards: [{
          providerId: "provider_fake_local",
          label: "Fake local",
          backendKind: "local-engine",
          capabilitySummary: ["text"],
          credentialKindSummary: ["local-no-secret"],
          state: "works-locally",
          requiredApprovalClass: "none",
          credentialHealth: "not-required",
          dataHandlingPosture: "local-only",
          safeActionIds: []
        }],
        diagnostics: []
      },
      runId: "run_prr_c6b",
      taskId: "task_prr_c6b",
      prrRequestId: "prr_c6b_001",
      providerId: "provider_fake_local",
      modelFamily: "fake-local",
      credentialRef: { credentialRefId: "agent_credref_fake_local", providerId: "provider_fake_local", kind: "local-no-secret" },
      correspondenceId: "corr_001",
      jurisdictionRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_deadline_001"],
      followUpApprovalPreview: {
        provider: "gmail",
        messageSourceEventId: "evt_prr_001",
        message: {
          from: "investigator@example.org",
          to: ["clerk@example.gov"],
          cc: [],
          subject: "Request for itemized fee calculation",
          subjectHash: sha256("Request for itemized fee calculation"),
          bodyHash: sha256("Please provide an itemized fee breakdown."),
          renderedBodyHash: sha256("Please provide an itemized fee breakdown."),
          attachments: [],
          requiresLegalConfirmation: false,
          providerIdempotencyKey: "followup_prr_c6b_001_corr_001"
        },
        requestState: {
          requestCreatedEventId: "evt_prr_001",
          status: "sent",
          jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" },
          confirmedStalling: false,
          initialSentEventId: "evt_prr_002"
        },
        providerCapability: {
          provider: "gmail",
          canSend: true,
          canSync: true,
          canFetchAttachments: false,
          capabilityRef: sha256("gmail")
        },
        legalGateChecks: [{ id: "legal-confirmation-not-required", ready: true, locked: false, detail: "Routine follow-up." }],
        legalEvidenceBindings: [],
        lockSnapshot: [],
        projectionHighWaterMark: 1
      },
      derivativeStore: handoffStore,
      handoffStore,
      handoffAuthorityWitness,
      mountedCorpusRead: { harnessToolId: "investigation.harness.read", helixReportHitCount: 1 },
      mountedPromptReadbackWitness: witness
    });

    expect(result.handoff.status, result.handoff.safeSummary).toBe("ready-for-review");
    const draftArtifact = result.handoff.outputArtifacts.find((artifact) => artifact.artifactKind === "correspondence-draft-artifact")!;
    const draft = JSON.parse((await blobStore.get(draftArtifact.artifactHash)).toString("utf8")) as {
      passageCitations?: readonly { passageId: string; quote: string }[];
      citationAudit?: { offeredPassageCount: number; citedPassageCount: number; droppedCitationCount: number };
    };
    expect(draft.passageCitations).toEqual([
      expect.objectContaining({
        passageId: offeredPassageB.passageId,
        quote: "forty-two hours of clerical review"
      })
    ]);
    expect(draft.citationAudit).toEqual({
      offeredPassageCount: 2,
      citedPassageCount: 1,
      droppedCitationCount: 1
    });
    expect(result.handoff.safeSummary).toContain("1 cited");
    expect(result.handoff.safeSummary).toContain("1 dropped");
  });

  it("defaults optional passageCitations to [] across timeline-builder, report-builder, and prr-negotiation schemas", () => {
    const timeline = validateProductionSpecialistProviderOutput({
      runType: "timeline-builder",
      value: {
        timelineItems: [{
          itemId: "timeline_01",
          date: "2026-03-14",
          precision: "day",
          summary: "Contract signed for monthly log delivery.",
          evidenceRefs: ["ev_contract_01"],
          assertionRefs: [],
          prrEventRefs: [],
          contentHashRefs: [offeredPassageA.contentHash],
          uncertaintyCategories: [],
          uncertaintyNotes: [],
          uncertaintySourceRefs: []
        }],
        omittedSources: [],
        omissionReasons: [],
        unresolvedPrompts: []
      }
    });
    expect(timeline.runType).toBe("timeline-builder");
    if (timeline.runType === "timeline-builder") {
      expect(timeline.value.timelineItems[0]?.passageCitations).toEqual([]);
    }

    const report = validateProductionSpecialistProviderOutput({
      runType: "report-builder",
      value: {
        reportPacketId: "packet_c6b_01",
        outlineRefs: ["sec_01"],
        draftSectionRefs: ["sec_01"],
        citationMapRefs: ["passage_01"],
        includedEvidenceIds: ["ev_contract_01"],
        excludedEvidenceIds: [],
        governancePolicyRefs: ["policy_01"],
        sensitiveOptInRequirements: [],
        legalReviewFlags: [],
        exportPublicationApprovalRefs: [],
        packetSummary: "Contract requires monthly audit logs."
      }
    });
    expect(report.runType).toBe("report-builder");
    if (report.runType === "report-builder") {
      expect(report.value.passageCitations).toEqual([]);
    }

    const prr = validateProductionSpecialistProviderOutput({
      runType: "prr-negotiation",
      value: {
        draftSummary: "Advisory review.",
        requestFollowUpApproval: false,
        citedRuleRefs: [],
        deadlineNotes: [],
        feeOrStallingSignals: [],
        narrowingOptions: [],
        unresolvedQuestions: [],
        costStrategy: {
          tradeoff: "Clarify scope first.",
          citedRuleRefs: []
        }
      }
    });
    expect(prr.runType).toBe("prr-negotiation");
    if (prr.runType === "prr-negotiation") {
      expect(prr.value.passageCitations).toEqual([]);
    }
  });

  it("preserves literal dollar-sign replacement sequences in rendered corpus prompts and verifies quotes verbatim", async () => {
    const dollarText = "Appropriation table marks line item $$ ($& / $` / $') for transit maintenance.";
    const dollarPassage: TestCorpusPassage = {
      passageId: "passage_dollar_01",
      evidenceId: "ev_dollar_01",
      contentHash: sha256("dollar-body-01"),
      locator: "page 4",
      matchedBy: ["exact"],
      text: dollarText,
      textSha256: sha256(dollarText)
    };
    const corpusPayload = boundCorpusPayload([dollarPassage]);
    for (const runType of ["timeline-builder", "report-builder", "prr-negotiation"] as const) {
      const registration = productionSpecialistPromptRegistrationFor(runType);
      const registry = createContextPackRegistry();
      for (const requirement of registration.contextRequirements) {
        if (requirement.requirementMode !== "always") continue;
        const parser = (payload: AgentContextPackJsonValue) => payload;
        Object.defineProperty(parser, "cestusContextPackParserId", { value: requirement.contextPackId });
        registerContextPackPayloadParserAuthority(parser);
        registry.register({
          descriptor: {
            contextPackId: requirement.contextPackId,
            version: 1,
            label: `Dollar ${requirement.contextPackId}`,
            maxBytes: 65_536,
            requiredProvenanceKinds: ["event-id"],
            redactionPolicy: "safe-summary",
            sourceProjection: "c6b.dollar"
          },
          parsePayload: parser,
          build: () => buildResolvedContextPack({
            contextPackId: requirement.contextPackId,
            version: 1,
            generatedAt: now(),
            payload: requirement.contextPackId === "corpus-passages.v1"
              ? corpusPayload as unknown as AgentContextPackJsonValue
              : samplePackPayload(requirement.contextPackId),
            safeSummary: `Verified ${requirement.contextPackId}.`,
            provenanceRefs: ["evt_dollar_001"],
            ...(requirement.contextPackId === "prr-read-model.v1"
              ? { scope: { kind: "prr-request", id: "prr_c6b_001" } }
              : {})
          })
        });
      }
      const resolvedContextPacks = await Promise.all(
        registration.contextRequirements
          .filter((req) => req.requirementMode === "always")
          .map(async (req) => await registry.buildResolved(req.contextPackId))
      );
      const prompt = renderProductionSpecialistPrompt({
        taskId: `task_dollar_${runType}`,
        runId: `run_dollar_${runType}`,
        runType,
        generatedAt: now(),
        scope: runType === "prr-negotiation"
          ? { kind: "prr-request", refs: ["prr_c6b_001"], associatedPrrRequestId: "prr_c6b_001" }
          : { kind: "task", refs: [`task_dollar_${runType}`] },
        resolvedContextPacks
      });
      expect(prompt.text).toContain(JSON.stringify(dollarText));
      const match = /Corpus passage 1 text: ("(?:[^"\\]|\\.)*")/.exec(prompt.text);
      expect(match).not.toBeNull();
      const renderedText = JSON.parse(match![1]!) as string;
      expect(renderedText).toBe(dollarText);
      const verified = verifyCorpusPassageCitations(
        [{ passageId: dollarPassage.passageId, quote: renderedText }],
        corpusPayload,
        new Map([[dollarPassage.evidenceId, dollarPassage.contentHash]])
      );
      expect(verified.citations).toHaveLength(1);
      expect(verified.droppedCitationCount).toBe(0);
    }
  });

  it("allows opposite-jurisdiction markers inside verified or dropped PRR passageCitations while still rejecting them in advisory fields", async () => {
    const flPassageText = "The county clerk replied that requesters should contact OGIS for federal mediation.";
    const flPassage: TestCorpusPassage = {
      passageId: "passage_fl_ogis_01",
      evidenceId: "ev_fl_ogis_01",
      contentHash: sha256("fl-ogis-body-01"),
      locator: "page 1",
      matchedBy: ["exact"],
      text: flPassageText,
      textSha256: sha256(flPassageText)
    };
    const runFloridaPrr = async (responsePayload: Record<string, unknown>, suffix: string) => {
      const dir = mkdtempSync(join(tmpdir(), `cestus-c6b-fl-ogis-${suffix}-`));
      tempDirs.push(dir);
      const ledger = new InMemoryEventLedger();
      const runtime = createAgentRuntime({
        ledger,
        actor,
        now,
        providers: [new FakeModelProvider({
          providerId: "provider_fake_local",
          modelFamilies: ["fake-local"],
          responseText: JSON.stringify(responsePayload)
        })]
      });
      const runId = `run_prr_fl_${suffix}`;
      const taskId = `task_prr_fl_${suffix}`;
      await runtime.initializeDefaultIdentity({ workspaceId: "ws_prr_fl" });
      await runtime.createTask({ taskId, title: "Florida fee review", requestedBy: actor.id, priority: "normal" });
      const scope = { kind: "prr-request" as const, refs: ["prr_fl_001"], associatedPrrRequestId: "prr_fl_001" };
      await runtime.startRun({ runId, taskId, runType: "prr-negotiation", scope: { kind: "workspace", refs: ["ws_prr_fl"] } });
      const registry = createContextPackRegistry();
      const registration = productionSpecialistPromptRegistrationFor("prr-negotiation");
      for (const requirement of registration.contextRequirements) {
        const parser = (payload: AgentContextPackJsonValue) => payload;
        Object.defineProperty(parser, "cestusContextPackParserId", { value: requirement.contextPackId });
        registerContextPackPayloadParserAuthority(parser);
        const payload: AgentContextPackJsonValue =
          requirement.contextPackId === "jurisdiction-pack-summary.v1"
            ? {
                schemaVersion: "jurisdiction-pack-summary-context.v1",
                packName: "florida-public-records",
                packVersion: "0.1.0",
                jurisdiction: "Florida",
                jurisdictionRef: "jurisdiction_florida_001",
                citedRules: [{
                  id: "fl-reasonable-time",
                  ruleRef: "jurisdiction-rule:florida-public-records@0.1.0:fl-reasonable-time",
                  kind: "deadline",
                  label: "Reasonable time",
                  citation: "Fla. Stat. 119.07(1)(a)"
                }],
                advisoryPosture: { summary: "Advisory only." },
                omissions: []
              }
            : requirement.contextPackId === "evidence-summary.v1"
              ? {
                  items: [{
                    evidenceId: flPassage.evidenceId,
                    contentHash: flPassage.contentHash,
                    ingestionEventId: "evt_ingest_fl_01",
                    safeNarrative: "County clerk reply."
                  }]
                }
              : requirement.contextPackId === "corpus-passages.v1"
                ? boundCorpusPayload([flPassage]) as unknown as AgentContextPackJsonValue
                : requirement.contextPackId === "prr-read-model.v1"
                  ? {
                      scope: { kind: "prr-request", id: "prr_fl_001" },
                      requestStream: { requestId: "prr_fl_001", agencyName: "Harbor County Clerk", subject: "Audit logs", status: "sent", sourceEventIds: ["evt_prr_fl_001"] },
                      diagnostics: [{ eventId: "evt_prr_fl_001", type: "prr.request.created", occurredAt: "2026-03-22T10:00:00.000Z" }],
                      sourceRefs: {
                        evidence: [{ id: flPassage.evidenceId, contentHash: flPassage.contentHash, sourceEventId: "evt_prr_fl_001" }],
                        correspondence: []
                      }
                    }
                  : samplePackPayload(requirement.contextPackId);
        registry.register({
          descriptor: {
            contextPackId: requirement.contextPackId,
            version: 1,
            label: `FL ${requirement.contextPackId}`,
            maxBytes: 65_536,
            requiredProvenanceKinds: ["event-id"],
            redactionPolicy: "safe-summary",
            sourceProjection: "prr.test"
          },
          parsePayload: parser,
          build: () => buildResolvedContextPack({
            contextPackId: requirement.contextPackId,
            version: 1,
            generatedAt: now(),
            payload,
            safeSummary: `Verified ${requirement.contextPackId}.`,
            provenanceRefs: ["evt_prr_fl_001"],
            ...(requirement.contextPackId === "prr-read-model.v1" ? { scope: { kind: "prr-request", id: "prr_fl_001" } } : {})
          })
        });
      }
      const resolvedContextPacks = await Promise.all(
        registration.contextRequirements.map(async (req) => await registry.buildResolved(req.contextPackId))
      );
      const rendered = renderProductionSpecialistPrompt({
        taskId,
        runId,
        runType: "prr-negotiation",
        generatedAt: now(),
        scope,
        resolvedContextPacks
      });
      const serialized = Buffer.from(serializePromptArtifactEnvelope(rendered));
      const witness = await issueMountedProductionPromptReadback({
        serializedEnvelope: serialized,
        authoritativeResolvedContextPacks: rendered.resolvedContextPacks,
        authority: createMountedProductionPromptReadbackAuthority({
          currentMount: () => ({ workspaceId: "ws_prr_fl", rootDir: dir, blobRoot: join(dir, "blobs") })
        }),
        rereadCanonicalBytes: async () => Buffer.from(serialized)
      });
      const blobStore = new FileBlobStore(join(dir, "derivatives"));
      const derivativeStore = createSpecialistDerivativeArtifactStore(blobStore);
      const handoffStore = { put: derivativeStore.put, get: blobStore.get.bind(blobStore) };
      const started = (await ledger.readStream(`agent_run_${runId}`)).find((event) =>
        event.type === "agent.specialist-run.started"
      )!;
      const handoffAuthorityWitness = issueMountedSpecialistHandoffAuthorityWitness({
        authorityBinding: {
          workspaceIdentityHash: sha256("ws_prr_fl"),
          mountGeneration: `prr-fl-gen-${suffix}`,
          ledgerStoreIdentity: `prr-fl-ledger-${suffix}`,
          artifactStoreIdentity: `prr-fl-artifacts-${suffix}`,
          ledgerHighWaterEventId: started.id,
          policyHash: sha256("prr-fl-policy"),
          activeLocksHash: sha256("prr-fl-locks")
        },
        taskLifecycle: {
          taskId,
          attemptId: buildTaskAttemptId({ taskId, runType: "prr-negotiation", retryGeneration: 0 }),
          runId,
          runType: "prr-negotiation",
          retryGeneration: 0
        },
        revalidateCurrent: async () => undefined
      });
      const result = await runPrrNegotiationWorkflow({
        ledger,
        actor,
        now,
        contextPacks: registry,
        scope,
        runtime,
        providerReadiness: {
          schemaVersion: "agent-provider-readiness.v1",
          generatedAt: now(),
          cards: [{
            providerId: "provider_fake_local",
            label: "Fake local",
            backendKind: "local-engine",
            capabilitySummary: ["text"],
            credentialKindSummary: ["local-no-secret"],
            state: "works-locally",
            requiredApprovalClass: "none",
            credentialHealth: "not-required",
            dataHandlingPosture: "local-only",
            safeActionIds: []
          }],
          diagnostics: []
        },
        runId,
        taskId,
        prrRequestId: "prr_fl_001",
        providerId: "provider_fake_local",
        modelFamily: "fake-local",
        credentialRef: { credentialRefId: "agent_credref_fake_local", providerId: "provider_fake_local", kind: "local-no-secret" },
        correspondenceId: "corr_fl_001",
        jurisdictionRuleRefs: ["jurisdiction-rule:florida-public-records@0.1.0:fl-reasonable-time"],
        followUpApprovalPreview: {
          provider: "gmail",
          messageSourceEventId: "evt_prr_fl_001",
          message: {
            from: "investigator@example.org",
            to: ["clerk@example.gov"],
            cc: [],
            subject: "Florida Chapter 119 follow-up",
            subjectHash: sha256("Florida Chapter 119 follow-up"),
            bodyHash: sha256("Please provide responsive records under Chapter 119."),
            renderedBodyHash: sha256("Please provide responsive records under Chapter 119."),
            attachments: [],
            requiresLegalConfirmation: false,
            providerIdempotencyKey: "followup_prr_fl_001_corr_fl_001"
          },
          requestState: {
            requestCreatedEventId: "evt_prr_fl_001",
            status: "sent",
            jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
            confirmedStalling: false,
            initialSentEventId: "evt_prr_fl_002"
          },
          providerCapability: {
            provider: "gmail",
            canSend: true,
            canSync: true,
            canFetchAttachments: false,
            capabilityRef: sha256("gmail")
          },
          legalGateChecks: [{ id: "legal-confirmation-not-required", ready: true, locked: false, detail: "Routine follow-up." }],
          legalEvidenceBindings: [],
          lockSnapshot: [],
          projectionHighWaterMark: 1
        },
        derivativeStore: handoffStore,
        handoffStore,
        handoffAuthorityWitness,
        mountedCorpusRead: { harnessToolId: "investigation.harness.read", helixReportHitCount: 1 },
        mountedPromptReadbackWitness: witness
      });
      return { result, blobStore };
    };

    const allowedQuotes = await runFloridaPrr({
      draftSummary: "Florida Chapter 119 follow-up clarifying state statutory obligations.",
      requestFollowUpApproval: false,
      citedRuleRefs: ["jurisdiction-rule:florida-public-records@0.1.0:fl-reasonable-time"],
      jurisdictionRefs: ["jurisdiction_florida_001"],
      deadlineRefs: ["jurisdiction-rule:florida-public-records@0.1.0:fl-reasonable-time"],
      deadlineNotes: ["Florida Chapter 119 applies to this county agency."],
      feeOrStallingSignals: [],
      unresolvedQuestions: [],
      costStrategy: {
        recommendation: "two-stage-header-log",
        rejected: [],
        tradeoff: "Clarify scope under Florida law.",
        citedRuleRefs: ["jurisdiction-rule:florida-public-records@0.1.0:fl-reasonable-time"]
      },
      passageCitations: [
        { passageId: flPassage.passageId, quote: "requesters should contact OGIS for federal mediation" },
        { passageId: flPassage.passageId, quote: "fabricated OGIS escalation quote" }
      ]
    }, "quotes");

    expect(allowedQuotes.result.handoff.status, allowedQuotes.result.handoff.safeSummary).toBe("ready-for-review");
    const draftRef = allowedQuotes.result.handoff.outputArtifacts.find((a) => a.artifactKind === "correspondence-draft-artifact")!;
    const draft = JSON.parse((await allowedQuotes.blobStore.get(draftRef.artifactHash)).toString("utf8")) as {
      passageCitations?: readonly { passageId: string; quote: string }[];
      citationAudit?: { offeredPassageCount: number; citedPassageCount: number; droppedCitationCount: number };
    };
    expect(draft.passageCitations).toEqual([
      expect.objectContaining({
        passageId: flPassage.passageId,
        quote: "requesters should contact OGIS for federal mediation"
      })
    ]);
    expect(draft.citationAudit).toEqual({
      offeredPassageCount: 1,
      citedPassageCount: 1,
      droppedCitationCount: 1
    });

    const contaminatedAdvice = await runFloridaPrr({
      draftSummary: "Escalate this Florida county request to OGIS immediately.",
      requestFollowUpApproval: false,
      citedRuleRefs: ["jurisdiction-rule:florida-public-records@0.1.0:fl-reasonable-time"],
      jurisdictionRefs: ["jurisdiction_florida_001"],
      deadlineRefs: ["jurisdiction-rule:florida-public-records@0.1.0:fl-reasonable-time"],
      deadlineNotes: ["Florida Chapter 119 applies."],
      feeOrStallingSignals: [],
      unresolvedQuestions: [],
      costStrategy: {
        recommendation: "two-stage-header-log",
        rejected: [],
        tradeoff: "Clarify scope.",
        citedRuleRefs: ["jurisdiction-rule:florida-public-records@0.1.0:fl-reasonable-time"]
      },
      passageCitations: []
    }, "advisory");

    expect(contaminatedAdvice.result.handoff.status).toBe("failed");
    expect(contaminatedAdvice.result.handoff.outputArtifacts).toEqual([]);
  });

  it("allows up to 32 passageCitations in corpusPassageCitationsSchema, rejects >32 with too_big, and scopes report-passage-citations repair rule to report-builder", async () => {
    expect(MAX_CORPUS_PASSAGE_CITATIONS).toBe(32);
    const makeCitations = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        passageId: `passage:ev_doc_${index}:ext_001:0`,
        quote: `Verified procurement record excerpt number ${index}.`
      }));

    const baseReport = {
      reportPacketId: "packet_cap_32",
      outlineRefs: ["section_summary"],
      draftSectionRefs: ["section_summary"],
      citationMapRefs: ["citation_map_01"],
      includedEvidenceIds: ["ev_doc_0"],
      excludedEvidenceIds: [],
      governancePolicyRefs: ["policy_default"],
      sensitiveOptInRequirements: [],
      legalReviewFlags: [],
      exportPublicationApprovalRefs: ["approval_export_01"],
      packetSummary: "Draft report packet covering multi-document procurement records."
    };

    const with19 = validateProductionSpecialistProviderOutput({
      runType: "report-builder",
      value: { ...baseReport, passageCitations: makeCitations(19) }
    });
    expect(with19.runType === "report-builder" && with19.value.passageCitations.length).toBe(19);

    const with32 = validateProductionSpecialistProviderOutput({
      runType: "report-builder",
      value: { ...baseReport, passageCitations: makeCitations(32) }
    });
    expect(with32.runType === "report-builder" && with32.value.passageCitations.length).toBe(32);

    expect(() =>
      validateProductionSpecialistProviderOutput({
        runType: "report-builder",
        value: { ...baseReport, passageCitations: makeCitations(33) }
      })
    ).toThrow(/32/);

    const registration = productionSpecialistPromptRegistrationFor("report-builder");
    const registry = createContextPackRegistry();
    for (const requirement of registration.contextRequirements) {
      if (requirement.requirementMode !== "always") continue;
      const parser = (payload: AgentContextPackJsonValue) => payload;
      Object.defineProperty(parser, "cestusContextPackParserId", { value: requirement.contextPackId });
      registerContextPackPayloadParserAuthority(parser);
      registry.register({
        descriptor: {
          contextPackId: requirement.contextPackId,
          version: 1,
          label: `C6b ${requirement.contextPackId}`,
          maxBytes: 65_536,
          requiredProvenanceKinds: ["event-id"],
          redactionPolicy: "safe-summary",
          sourceProjection: "agent.test"
        },
        parsePayload: parser,
        build: () => buildResolvedContextPack({
          contextPackId: requirement.contextPackId,
          version: 1,
          generatedAt: "2026-12-23T00:00:00.000Z",
          payload: samplePackPayload(requirement.contextPackId),
          safeSummary: `Verified ${requirement.contextPackId}.`,
          provenanceRefs: ["evt_c6b_001"]
        })
      });
    }
    const resolvedContextPacks = await Promise.all(
      registration.contextRequirements
        .filter((req) => req.requirementMode === "always")
        .map((req) => registry.buildResolved(req.contextPackId))
    );
    const rbPrompt = renderProductionSpecialistPrompt({
      runType: "report-builder",
      runId: "run_rb_cap_repair",
      taskId: "task_rb_cap_repair",
      generatedAt: "2026-12-23T00:00:00.000Z",
      scope: { kind: "report-packet", refs: ["ev_c6b_001"] },
      resolvedContextPacks
    });

    const repairPrompt = deriveProductionSpecialistRepairPrompt({
      source: rbPrompt,
      issues: [{
        path: "passageCitations",
        rule: "report-passage-citations",
        previousText: "emitted 35 passageCitations; maximum allowed is 32"
      }]
    });
    expect(repairPrompt.text).toContain("passageCitations");
    expect(repairPrompt.text).toContain("emitted 35 passageCitations; maximum allowed is 32");
    expect(repairPrompt.text).toContain("\"passageCitations\":[]");

    expect(() =>
      deriveProductionSpecialistRepairPrompt({
        source: rbPrompt,
        issues: [{
          path: "includedEvidenceIds",
          rule: "report-passage-citations"
        }]
      })
    ).toThrow(/bounded specialist output fields/);
  });
});

function samplePackPayload(contextPackId: string): AgentContextPackJsonValue {
  switch (contextPackId) {
    case "corpus-passages.v1":
      return boundCorpusPayload([offeredPassageA, offeredPassageB]) as unknown as AgentContextPackJsonValue;
    case "accepted-graph-projection.v1":
      return {
        items: {
          assertions: [{ assertionId: "as_contract_01", evidenceId: offeredPassageA.evidenceId, safeStatement: "Monthly audit log obligation." }],
          entities: [],
          relationships: []
        }
      };
    case "evidence-summary.v1":
      return {
        items: [
          { evidenceId: offeredPassageA.evidenceId, ingestionEventId: "evt_c6b_001", contentHash: offeredPassageA.contentHash, safeNarrative: "Harbor Logistics monthly audit log contract." },
          { evidenceId: offeredPassageB.evidenceId, ingestionEventId: "evt_c6b_002", contentHash: offeredPassageB.contentHash, safeNarrative: "County clerk clerical review fee quote letter." }
        ]
      };
    case "prr-read-model.v1":
      return {
        schemaVersion: "prr-read-model-context.v1",
        scope: { kind: "prr-request", id: "prr_c6b_001" },
        lifecycle: { status: "sent", agencyName: "Harbor County Clerk", jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" } },
        requestStream: { requestCreatedEventId: "evt_prr_001", streamHeadEventId: "evt_prr_002", streamHighWaterMark: 2, sourceEventIds: ["evt_prr_001", "evt_prr_002"] },
        deadline: {
          deadlineDate: "2026-09-01",
          source: "confirmed",
          confirmedBy: "actor_human",
          citedRules: [{ label: "FOIA deadline", citation: "5 USC 552(a)(6)(A)", jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" } }]
        },
        fee: null,
        narrowing: null,
        correspondence: {
          outbound: [{ correspondenceId: "corr_001", subject: "Fee quote for audit logs", occurredAt: now(), evidenceIds: [offeredPassageB.evidenceId], attachmentEvidenceIds: [] }],
          inbound: []
        },
        production: { batches: [], evidenceIds: [offeredPassageB.evidenceId], exemptions: [], denial: null, appeal: null, stalling: { possible: false, confirmed: false, signals: [] }, escalation: null },
        diagnostics: [],
        gates: [],
        sourceRefs: { correspondence: [], evidence: [{ id: offeredPassageB.evidenceId, contentHash: offeredPassageB.contentHash, sourceEventId: "evt_c6b_002" }] },
        omissions: []
      };
    case "jurisdiction-pack-summary.v1":
      return {
        schemaVersion: "jurisdiction-pack-summary-context.v1",
        packName: "us-federal-foia",
        packVersion: "0.1.0",
        jurisdiction: "United States Federal",
        jurisdictionRef: "jurisdiction_us_federal_foia_001",
        citedRules: [{ id: "rule_foia_deadline_001", ruleRef: "jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_deadline_001", kind: "deadline", label: "FOIA deadline", citation: "5 USC 552(a)(6)(A)" }],
        advisoryPosture: { summary: "Advisory only." },
        omissions: []
      };
    case "timeline-draft-summary.v1":
      return { items: [], omissions: ["No prior timeline draft is selected."] };
    case "contradiction-candidate-summary.v1":
      return { items: [], omissions: ["No prior contradiction candidate summary is selected."] };
    case "governance-locks.v1":
      return { items: { activeLocks: [], governanceRestrictions: [] } };
    case "agent-memory-summary.v1":
      return { memory: { activeMemory: [], aggregateCounts: { active: 0 }, sourceEventIds: ["evt_c6b_001"], artifactHashes: [] } };
    case "task-run-history.v1":
      return { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.test", tasks: [{ taskId: "task_c6b", status: "running" }], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 1 }, sourceEventIds: ["evt_c6b_001"], artifactHashes: [] } };
    case "workspace-runtime-status.v1":
      return { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } };
    default:
      throw new Error(`Unexpected context pack ${contextPackId}`);
  }
}
