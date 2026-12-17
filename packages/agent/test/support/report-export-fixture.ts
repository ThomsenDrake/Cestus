import type { KnowledgeEvent } from "../../../ontology/src/contracts.js";
import type { EventLedger } from "../../../ontology/src/event-ledger.js";
import { InMemoryEventLedger } from "../../../ontology/src/event-ledger.js";
import { goldenGovernanceLedgerEvents } from "../../../ontology/test/fixtures/golden-governance-ledger.js";
import { assembleLocalReportPacket, type LocalReportPacket } from "../../src/report-builder-workflow.js";

const occurredAt = "2026-08-04T11:00:00.000Z";
const human = { id: "actor_investigator", kind: "human", label: "Investigator" } as const;
const extractor = { id: "actor_report_extractor", kind: "extractor", label: "Report extractor" } as const;
const policy = { policyId: "gov_policy_default", version: "0.1.0" } as const;

export const reportExportActor = human;

export function hashChar(character: string): `sha256:${string}` {
  return `sha256:${character.repeat(64)}`;
}

export function publicReportEvents(): KnowledgeEvent[] {
  return [
    ...goldenGovernanceLedgerEvents,
    {
      id: "evt_assertion_report_proposed_001",
      type: "assertion.proposed",
      version: 1,
      streamId: "assertion_as_report_public_001",
      sequence: 1,
      context: {
        actor: extractor,
        occurredAt,
        causationId: "evt_ingest_governance_public",
        correlationId: "corr_report_public_001",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        assertionId: "as_report_public_001",
        evidenceId: "ev_source_public",
        predicate: "records",
        object: "The public agenda records the meeting date.",
        confidence: 0.98,
        reviewState: "proposed",
        grounding: {
          claimKind: "documented-fact",
          sourceActor: null,
          asOfDate: null,
          quote: "The council met on 4 August 2026.",
          startUtf16: 0,
          endUtf16: "The council met on 4 August 2026.".length
        }
      }
    },
    {
      id: "evt_assertion_report_accepted_001",
      type: "assertion.accepted",
      version: 1,
      streamId: "assertion_as_report_public_001",
      sequence: 2,
      context: {
        actor: human,
        occurredAt,
        causationId: "evt_assertion_report_proposed_001",
        correlationId: "corr_report_public_001",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        assertionId: "as_report_public_001",
        acceptedBy: human.id,
        rationale: "The evidence and extracted statement were reviewed."
      }
    }
  ];
}

export function publicReportPacket(events = publicReportEvents()): LocalReportPacket {
  return assembleLocalReportPacket({
    runId: "run_report_export_001",
    taskId: "task_report_export_001",
    generatedAt: "2026-08-04T12:00:00.000Z",
    governanceEvents: events,
    requestedEvidenceIds: ["ev_source_public"],
    acceptedAssertions: [{
      assertionId: "as_report_public_001",
      evidenceId: "ev_source_public",
      evidenceContentHash: hashChar("1"),
      proposedByEventId: "evt_assertion_report_proposed_001",
      acceptedByEventId: "evt_assertion_report_accepted_001",
      sourceEventIds: [
        "evt_ingest_governance_public",
        "evt_assertion_report_proposed_001",
        "evt_assertion_report_accepted_001"
      ],
      safeStatement: "The public agenda records the meeting date."
    }],
    reviewedClaims: [],
    passages: [{
      passageId: "passage_report_public_001",
      sectionId: "section_findings",
      sectionTitle: "Findings",
      text: "The public agenda records the meeting date.",
      sourceRefs: ["as_report_public_001"]
    }],
    uncertaintyNotes: [{
      noteId: "risk_uncertain_date_001",
      summary: "The meeting date is recorded, and the follow-up date is still open.",
      sourceRefs: ["as_report_public_001"]
    }],
    contradictionCandidates: [{
      candidateId: "contradiction_report_001",
      rationale: "The agenda date and the later roster date are not the same day.",
      confidenceCaveat: "The roster comparison is a timeline note, not a new finding.",
      sourceRefs: ["as_report_public_001"]
    }]
  });
}

export function mixedReportPacket(): LocalReportPacket {
  const events = [
    ...publicReportEvents(),
    claimEvent()
  ];
  return assembleLocalReportPacket({
    runId: "run_report_export_mixed_001",
    taskId: "task_report_export_mixed_001",
    generatedAt: "2026-08-04T12:00:00.000Z",
    governanceEvents: events,
    requestedEvidenceIds: ["ev_source_public", "ev_source_private"],
    acceptedAssertions: [{
      assertionId: "as_report_public_001",
      evidenceId: "ev_source_public",
      evidenceContentHash: hashChar("1"),
      proposedByEventId: "evt_assertion_report_proposed_001",
      acceptedByEventId: "evt_assertion_report_accepted_001",
      sourceEventIds: [
        "evt_ingest_governance_public",
        "evt_assertion_report_proposed_001",
        "evt_assertion_report_accepted_001"
      ],
      safeStatement: "The public agenda records the meeting date."
    }],
    reviewedClaims: [{
      claimId: "cl_report_private_001",
      evidenceId: "ev_source_private",
      evidenceContentHash: hashChar("2"),
      reviewedByEventId: "evt_claim_report_reviewed_001",
      sourceEventIds: ["evt_ingest_governance_private", "evt_claim_report_reviewed_001"],
      safeStatement: "A reviewed private note identifies a disputed response date."
    }],
    passages: [{
      passageId: "passage_report_public_001",
      sectionId: "section_findings",
      sectionTitle: "Findings",
      text: "The public agenda records the meeting date.",
      sourceRefs: ["as_report_public_001"]
    }, {
      passageId: "passage_report_private_001",
      sectionId: "section_findings",
      sectionTitle: "Findings",
      text: "A reviewed private note identifies a disputed response date.",
      sourceRefs: ["cl_report_private_001"]
    }],
    uncertaintyNotes: [],
    contradictionCandidates: []
  });
}

export function piiReportEvents(): KnowledgeEvent[] {
  return [
    ...goldenGovernanceLedgerEvents,
    {
      id: "evt_ingest_pii_optin",
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_source_pii_optin",
      sequence: 1,
      context: {
        actor: { id: "actor_system", kind: "system", label: "Cestus governance fixture" },
        occurredAt,
        correlationId: "corr_pii_optin",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        evidenceId: "ev_source_pii_optin",
        source: { kind: "file", label: "County filing excerpt" },
        contentHash: hashChar("a"),
        mediaType: "text/plain",
        sizeBytes: 128
      }
    },
    {
      id: "evt_classify_pii_optin",
      type: "evidence.governance.classified",
      version: 1,
      streamId: "evidence_ev_source_pii_optin",
      sequence: 2,
      context: {
        actor: extractor,
        occurredAt,
        causationId: "evt_ingest_pii_optin",
        correlationId: "corr_pii_optin",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        evidenceId: "ev_source_pii_optin",
        evidenceEventId: "evt_ingest_pii_optin",
        contentHash: hashChar("a"),
        policy,
        classifier: { actorId: extractor.id, kind: "ai", label: "Report extractor" },
        tags: [{ tag: "contains_pii", confidence: 0.96, rationale: "A home address is visible in the filing." }]
      }
    },
    {
      id: "evt_review_pii_optin",
      type: "evidence.governance.reviewed",
      version: 1,
      streamId: "evidence_ev_source_pii_optin",
      sequence: 3,
      context: {
        actor: human,
        occurredAt,
        causationId: "evt_classify_pii_optin",
        correlationId: "corr_pii_optin",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        evidenceId: "ev_source_pii_optin",
        reviewedBy: human.id,
        policy,
        decisions: [{
          tag: "contains_pii",
          action: "affirm",
          rationale: "The filing remains restricted until a person opts in."
        }]
      }
    },
    {
      id: "evt_assertion_pii_proposed",
      type: "assertion.proposed",
      version: 1,
      streamId: "assertion_as_pii_optin",
      sequence: 1,
      context: {
        actor: extractor,
        occurredAt,
        causationId: "evt_ingest_pii_optin",
        correlationId: "corr_pii_optin_assertion",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        assertionId: "as_pii_optin",
        evidenceId: "ev_source_pii_optin",
        predicate: "records",
        object: "The filing names a residential address.",
        confidence: 0.9,
        reviewState: "proposed",
        grounding: {
          claimKind: "documented-fact",
          sourceActor: null,
          asOfDate: null,
          quote: "A residential street is named in the filing.",
          startUtf16: 0,
          endUtf16: "A residential street is named in the filing.".length
        }
      }
    },
    {
      id: "evt_assertion_pii_accepted",
      type: "assertion.accepted",
      version: 1,
      streamId: "assertion_as_pii_optin",
      sequence: 2,
      context: {
        actor: human,
        occurredAt,
        causationId: "evt_assertion_pii_proposed",
        correlationId: "corr_pii_optin_assertion",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        assertionId: "as_pii_optin",
        acceptedBy: human.id,
        rationale: "The restricted filing statement was reviewed."
      }
    }
  ];
}

export function piiReportPacket(events = piiReportEvents()): LocalReportPacket {
  return assembleLocalReportPacket({
    runId: "run_report_pii_001",
    taskId: "task_report_pii_001",
    generatedAt: "2026-08-04T12:00:00.000Z",
    governanceEvents: events,
    requestedEvidenceIds: ["ev_source_pii_optin"],
    acceptedAssertions: [{
      assertionId: "as_pii_optin",
      evidenceId: "ev_source_pii_optin",
      evidenceContentHash: hashChar("a"),
      proposedByEventId: "evt_assertion_pii_proposed",
      acceptedByEventId: "evt_assertion_pii_accepted",
      sourceEventIds: ["evt_assertion_pii_accepted", "evt_assertion_pii_proposed", "evt_ingest_pii_optin"],
      safeStatement: "The filing names a residential address."
    }],
    reviewedClaims: [],
    passages: [{
      passageId: "passage_pii_optin",
      sectionId: "section_findings",
      sectionTitle: "Findings",
      text: "The filing names a residential address.",
      sourceRefs: ["as_pii_optin"]
    }],
    uncertaintyNotes: [],
    contradictionCandidates: []
  });
}

export function piiOptIn() {
  return {
    evidenceId: "ev_source_pii_optin",
    category: "private" as const,
    approvalId: "human-approve-private-evidence-inclusion" as const,
    rationale: "The person approved inclusion of this restricted filing."
  };
}

export function seededLedger(events: readonly KnowledgeEvent[]): EventLedger {
  const inner = new InMemoryEventLedger();
  return {
    async append(event, options) {
      return inner.append(event, options);
    },
    async readStream(streamId) {
      return [...events.filter((event) => event.streamId === streamId), ...await inner.readStream(streamId)];
    },
    async readAll() {
      return [...events, ...await inner.readAll()];
    }
  };
}

function claimEvent(): KnowledgeEvent {
  return {
    id: "evt_claim_report_reviewed_001",
    type: "claim.created",
    version: 1,
    streamId: "claim_cl_report_private_001",
    sequence: 1,
    context: {
      actor: human,
      occurredAt,
      causationId: "evt_ingest_governance_private",
      correlationId: "corr_report_private_001",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0" }
    },
    payload: {
      claimId: "cl_report_private_001",
      investigationId: "inv_report_001",
      statement: "A reviewed private note identifies a disputed response date."
    }
  };
}
