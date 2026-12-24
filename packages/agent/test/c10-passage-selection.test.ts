import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { KnowledgeEvent } from "../../ontology/src/contracts.js";
import { buildConflictSeedQueries, type AdvisoryConflictSeed } from "../../ontology/src/helix-conflict-seeds.js";
import {
  createContextPackRegistry,
  registerContextPackPayloadParserAuthority,
  type AgentContextPackJsonValue
} from "../src/context-packs.js";
import {
  deduplicateCleanPassages,
  extractPassageFactsSignature,
  selectCorpusPassages,
  type CorpusSelectionCandidate
} from "../src/corpus-passage-selection.js";
import {
  corpusPassagesContextPackId,
  parseCorpusPassagesPayload,
  planCorpusQueries,
  registerCorpusPassagesContextPack,
  resolveProducerAgencyByEvidence,
  type CorpusPassageBatchQuery,
  type CorpusPassageSearchHit
} from "../src/investigative-specialist-tools.js";

const now = () => "2026-07-15T12:00:00.000Z";

function hashFor(seed: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(seed, "utf8").digest("hex")}`;
}

function makeCandidate(input: {
  readonly passageId: string;
  readonly documentId: string;
  readonly text: string;
  readonly producerAgency?: string;
  readonly yearMonth?: string;
  readonly earliestTimestamp?: string;
  readonly matchedBy?: readonly ("exact" | "bm25")[];
  readonly retrieval?: "bm25" | "hybrid";
  readonly score?: number;
}): CorpusSelectionCandidate<{ readonly id: string }> {
  const textBytes = Buffer.byteLength(input.text, "utf8");
  return {
    passageId: input.passageId,
    documentId: input.documentId,
    producerAgency: input.producerAgency,
    yearMonth: input.yearMonth,
    earliestTimestamp: input.earliestTimestamp,
    text: input.text,
    matchedBy: new Set(input.matchedBy ?? ["bm25"]),
    retrieval: input.retrieval,
    score: input.score ?? 1,
    textBytes,
    entryBytes: textBytes + 128,
    value: { id: input.passageId }
  };
}

function makeContext(sequence: number, occurredAt = now()) {
  return {
    occurredAt,
    actor: { kind: "human" as const, id: "op_c10", label: "Operator" },
    correlationId: `corr_c10_${sequence}`,
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0" }
  };
}

function makeIngestedEvent(evidenceId: string, label: string, contentHash: `sha256:${string}`, sequence: number, occurredAt = now()): KnowledgeEvent {
  return {
    id: `evt_ingest_${evidenceId}`,
    type: "evidence.ingested",
    version: 1,
    streamId: evidenceId,
    sequence,
    context: makeContext(sequence, occurredAt),
    payload: {
      evidenceId,
      source: { kind: "file", label },
      contentHash,
      mediaType: "application/pdf",
      sizeBytes: 256
    }
  };
}

function makeProducerEvents(
  collectionId: string,
  agencyId: string,
  agencyName: string,
  evidenceBindings: readonly { readonly evidenceId: string; readonly contentHash: `sha256:${string}` }[],
  startSequence: number
): KnowledgeEvent[] {
  const producer = { agencyId, name: agencyName, kind: "county" as const };
  const events: KnowledgeEvent[] = [
    {
      id: `evt_reg_${collectionId}`,
      type: "ingestion.source.registered",
      version: 1,
      streamId: collectionId,
      sequence: startSequence,
      context: makeContext(startSequence),
      payload: {
        sourceCollectionId: collectionId,
        label: agencyName,
        producer,
        mode: "read-only",
        adapter: { name: "local-directory", version: "1.0.0" },
        rootUri: `file:///imports/${collectionId}`,
        workspaceUri: "file:///workspace/ws_c10"
      }
    }
  ];
  evidenceBindings.forEach((binding, idx) => {
    const seq = startSequence + idx + 1;
    events.push({
      id: `evt_link_${binding.evidenceId}`,
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: collectionId,
      sequence: seq,
      context: makeContext(seq),
      payload: {
        sourceCollectionId: collectionId,
        importBatchId: `batch_${collectionId}`,
        evidenceId: binding.evidenceId,
        contentHash: binding.contentHash,
        occurrenceIds: [`occ_${binding.evidenceId}`],
        producer
      }
    });
  });
  return events;
}

function registerSeedPacks(
  registry: ReturnType<typeof createContextPackRegistry>,
  items: readonly {
    readonly evidenceId: string;
    readonly ingestionEventId: string;
    readonly sourceLabel: string;
    readonly contentHash: `sha256:${string}`;
    readonly safeNarrative: string;
  }[]
): void {
  for (const [contextPackId, payload] of [
    ["evidence-summary.v1", { items } as unknown as AgentContextPackJsonValue],
    ["accepted-graph-projection.v1", { entities: [], relationships: [], facts: [], occurrences: [] } as unknown as AgentContextPackJsonValue]
  ] as const) {
    const parser = (value: AgentContextPackJsonValue) => value;
    Object.defineProperty(parser, "cestusContextPackParserId", { value: contextPackId });
    registerContextPackPayloadParserAuthority(parser);
    registry.register({
      descriptor: {
        contextPackId,
        version: 1,
        label: contextPackId,
        maxBytes: 262_144,
        requiredProvenanceKinds: ["event"],
        redactionPolicy: "safe-summary-only",
        sourceProjection: "synthetic-c10"
      },
      parsePayload: parser,
      build: () => ({
        contextPackId,
        version: 1,
        generatedAt: now(),
        payload,
        safeSummary: contextPackId,
        provenanceRefs: items.map((item) => `event:${item.ingestionEventId}`),
        sourceEventIds: items.map((item) => item.ingestionEventId),
        sizeBudgetBytes: 262_144
      })
    });
  }
}

describe("Phase 3 C10: post-withholding boilerplate dedup, contradiction safety, diversity ranking, and conflict-seed queries", () => {
  it("collapses exact and >=75% 40-char segment near-duplicate boilerplate while keeping highest-provenance/earliest canonical passage", () => {
    const p1 = "Pursuant to the Freedom of Information Act, enclosed please find responsive records released by the Records Division.";
    const p2 = "Please direct any administrative appeal or clarification request to the Public Records Desk during regular office hours.";
    const p3 = "This automated cover sheet accompanies each electronic production packet and does not alter statutory exemptions.";
    const p4a = "Confidentiality notice: this transmission is intended solely for the listed recipient and records office staff.";
    const p4b = "Routing footer: retained in the county clerk correspondence archive for standard administrative tracking purposes.";
    const distinctP3 = "Independent audit narrative describing detainee transport vendor oversight findings across regional facilities.";
    const distinctP4 = "Supplemental procurement review noting unbilled vehicle maintenance invoices under separate county supervision.";

    const coverBase = [p1, p2, p3, p4a].join("\n\n");
    const coverExactVariant = `  ${p1.toUpperCase()}  \n\n${p2}\n\n${p3}\n\n${p4a} `;
    const coverNearDup75 = [p1, p2, p3, p4b].join("\n\n");
    const halfOverlap50 = [p1, p2, distinctP3, distinctP4].join("\n\n");

    const result = deduplicateCleanPassages([
      makeCandidate({
        passageId: "p_later_low",
        documentId: "ev_03",
        text: coverExactVariant,
        yearMonth: "2024-06",
        matchedBy: ["bm25"],
        score: 2.0
      }),
      makeCandidate({
        passageId: "p_earliest_canonical",
        documentId: "ev_01",
        text: coverBase,
        yearMonth: "2024-02",
        matchedBy: ["exact", "bm25"],
        retrieval: "hybrid",
        score: 4.5
      }),
      makeCandidate({
        passageId: "p_near_dup_75",
        documentId: "ev_02",
        text: coverNearDup75,
        yearMonth: "2024-04",
        matchedBy: ["bm25"],
        score: 3.1
      }),
      makeCandidate({
        passageId: "p_half_overlap_50",
        documentId: "ev_04",
        text: halfOverlap50,
        yearMonth: "2024-05",
        matchedBy: ["bm25"],
        score: 2.5
      })
    ]);

    expect(result.duplicateBoilerplate).toBe(2);
    expect(result.kept.map((item) => item.passageId)).toEqual([
      "p_earliest_canonical",
      "p_half_overlap_50"
    ]);

    const tieBreaker = deduplicateCleanPassages([
      makeCandidate({ passageId: "p_june", documentId: "ev_june", text: coverBase, yearMonth: "2024-06", score: 3.0 }),
      makeCandidate({ passageId: "p_jan", documentId: "ev_jan", text: coverBase, yearMonth: "2024-01", score: 3.0 })
    ]);
    expect(tieBreaker.duplicateBoilerplate).toBe(1);
    expect(tieBreaker.kept[0]!.passageId).toBe("p_jan");
  });

  it("never collapses passages when extracted currency amounts, numbers, or dates differ (contradiction-safe invariant)", () => {
    const template = (rate: string, beds: string, date: string) => [
      "Intergovernmental Detention Services Agreement between Harbor County and Northstar Corrections Group.",
      `The parties stipulate a daily per-diem detention reimbursement rate of ${rate} covering ${beds} contracted beds.`,
      `This amendment takes full operational effect on ${date} across all covered county detention facilities.`,
      "Standard billing invoices must be submitted monthly to the County Finance Office for verification and payment."
    ].join("\n\n");

    const base = template("$142.50", "400", "2024-03-01");
    const diffAmount = template("$165.00", "400", "2024-03-01");
    const diffBeds = template("$142.50", "450", "2024-03-01");
    const diffDateIso = template("$142.50", "400", "2024-05-15");
    const diffDateText = template("$142.50", "400", "March 19, 2024");
    const sameDateAltFormat = template("$142.50", "400", "March 1, 2024");

    const sigBase = extractPassageFactsSignature(base);
    expect(sigBase.amounts.has("usd:142.5")).toBe(true);
    expect(sigBase.numbers.has("400")).toBe(true);
    expect(sigBase.dates.has("2024-03-01")).toBe(true);
    expect(sigBase.earliestYearMonth).toBe("2024-03");

    const preserved = deduplicateCleanPassages([
      makeCandidate({ passageId: "p_base", documentId: "ev_a", text: base, score: 5 }),
      makeCandidate({ passageId: "p_diff_amount", documentId: "ev_b", text: diffAmount, score: 4 }),
      makeCandidate({ passageId: "p_diff_beds", documentId: "ev_c", text: diffBeds, score: 4 }),
      makeCandidate({ passageId: "p_diff_date_iso", documentId: "ev_d", text: diffDateIso, score: 4 }),
      makeCandidate({ passageId: "p_diff_date_text", documentId: "ev_e", text: diffDateText, score: 4 }),
      makeCandidate({ passageId: "p_same_facts_alt_date", documentId: "ev_f", text: sameDateAltFormat, score: 3 })
    ]);

    expect(preserved.kept.map((item) => item.passageId)).toEqual(
      expect.arrayContaining(["p_base", "p_diff_amount", "p_diff_beds", "p_diff_date_iso", "p_diff_date_text"])
    );
    expect(preserved.kept.map((item) => item.passageId)).not.toContain("p_same_facts_alt_date");
    expect(preserved.duplicateBoilerplate).toBe(1);

    const sharedBoilerplate = [
      "Intergovernmental Detention Services Agreement between Harbor County and Northstar Corrections Group.",
      "Standard billing invoices must be submitted monthly to the County Finance Office for verification and payment.",
      "All records remain subject to statutory public records review and county audit inspection schedules."
    ].join("\n\n");
    const swappedA = `${sharedBoilerplate}\n\nSchedule sets transport at $100 and detention at $200.`;
    const swappedB = `${sharedBoilerplate}\n\nSchedule sets transport at $200 and detention at $100.`;
    const swappedResult = deduplicateCleanPassages([
      makeCandidate({ passageId: "p_swap_a", documentId: "ev_swap_a", text: swappedA, score: 5 }),
      makeCandidate({ passageId: "p_swap_b", documentId: "ev_swap_b", text: swappedB, score: 4 })
    ]);
    expect(swappedResult.kept.map((item) => item.passageId)).toEqual(["p_swap_a", "p_swap_b"]);
    expect(swappedResult.duplicateBoilerplate).toBe(0);

    const chargePassage = `${sharedBoilerplate}\n\nInvoice summary reports a net adjustment of $1,200.00.`;
    const parenCreditPassage = `${sharedBoilerplate}\n\nInvoice summary reports a net adjustment of ($1,200.00).`;
    const unicodeMinusCreditPassage = `${sharedBoilerplate}\n\nInvoice summary reports a net adjustment of \u2212$1,200.00.`;
    expect(extractPassageFactsSignature(chargePassage).amounts.has("usd:1200")).toBe(true);
    expect(extractPassageFactsSignature(parenCreditPassage).amounts.has("usd:-1200")).toBe(true);
    expect(extractPassageFactsSignature(unicodeMinusCreditPassage).amounts.has("usd:-1200")).toBe(true);
    const creditResult = deduplicateCleanPassages([
      makeCandidate({ passageId: "p_charge", documentId: "ev_chg", text: chargePassage, score: 5 }),
      makeCandidate({ passageId: "p_paren_credit", documentId: "ev_crd1", text: parenCreditPassage, score: 4 }),
      makeCandidate({ passageId: "p_unicode_credit", documentId: "ev_crd2", text: unicodeMinusCreditPassage, score: 3 })
    ]);
    expect(creditResult.kept.map((item) => item.passageId)).toEqual(["p_charge", "p_paren_credit"]);
    expect(creditResult.duplicateBoilerplate).toBe(1);
  });

  it("falls back to an eligible duplicate copy when the preferred copy's document hits its per-document quota", () => {
    const clause = (idx: number, amount: number) =>
      `Payment clause ${idx} under Harbor County schedule obligates $${amount} for monthly compliance verification.`;
    const fifthClause = clause(5, 5000);
    const candidates: CorpusSelectionCandidate<{ readonly id: string }>[] = [
      makeCandidate({ passageId: "p_a_1", documentId: "ev_doc_a", text: clause(1, 1000), score: 10 }),
      makeCandidate({ passageId: "p_a_2", documentId: "ev_doc_a", text: clause(2, 2000), score: 9 }),
      makeCandidate({ passageId: "p_a_3", documentId: "ev_doc_a", text: clause(3, 3000), score: 8 }),
      makeCandidate({ passageId: "p_a_4", documentId: "ev_doc_a", text: clause(4, 4000), score: 7 }),
      makeCandidate({ passageId: "p_a_5", documentId: "ev_doc_a", text: fifthClause, score: 6 }),
      makeCandidate({ passageId: "p_b_5_copy", documentId: "ev_doc_b", text: fifthClause, score: 2 }),
      makeCandidate({ passageId: "p_c_1", documentId: "ev_doc_c", text: "Unrelated inspector memo covering regional warehouse review.", score: 5 })
    ];
    const result = selectCorpusPassages(candidates, {
      maxPassages: 10,
      perDocumentQuota: 4,
      textBudgetBytes: 32_768,
      payloadBudgetBytes: 65_536,
      initialPayloadBytes: 1_024
    });
    expect(result.selected.map((item) => item.passageId)).toContain("p_b_5_copy");
    expect(result.selected.map((item) => item.passageId)).not.toContain("p_a_5");
    expect(result.selected.filter((item) => item.documentId === "ev_doc_a")).toHaveLength(4);
    expect(result.duplicateBoilerplate).toBe(1);
    expect(result.budgetOmitted).toBe(0);
    expect(result.selected.length + result.duplicateBoilerplate + result.budgetOmitted).toBe(candidates.length);
  });

  it("ignores withdrawn or superseded assertion dates when deriving fallback yearMonth buckets for undated passages", async () => {
    const marchDocs = Array.from({ length: 32 }, (_, idx) => ({
      evidenceId: `ev_m_${String(idx).padStart(2, "0")}`,
      ingestionEventId: `evt_ingest_ev_m_${String(idx).padStart(2, "0")}`,
      sourceLabel: `march-memo-${idx}.pdf`,
      contentHash: hashFor(`march_${idx}`),
      safeNarrative: `March memo ${idx}`
    }));
    const targetDoc = {
      evidenceId: "ev_superseded_target",
      ingestionEventId: "evt_ingest_ev_superseded_target",
      sourceLabel: "undated-addendum.pdf",
      contentHash: hashFor("superseded_target"),
      safeNarrative: "Addendum without inline date"
    };
    const allDocs = [...marchDocs, targetDoc];
    const baseCitation = {
      workspaceId: "ws_c10",
      evidenceId: targetDoc.evidenceId,
      sourceContentHash: targetDoc.contentHash,
      extractionId: "parse_target",
      extractionContentHash: hashFor("parse_target_out"),
      locator: { kind: "text" as const, block: 1, start: 0, end: 25 },
      provenanceEventIds: [targetDoc.ingestionEventId],
      quote: "Undated addendum excerpt.",
      passageIndex: 0
    };
    const events: KnowledgeEvent[] = [
      ...allDocs.map((doc, idx) => makeIngestedEvent(doc.evidenceId, doc.sourceLabel, doc.contentHash, idx + 1)),
      {
        id: "evt_prop_march",
        type: "knowledge.proposed",
        version: 1,
        streamId: "ws_c10",
        sequence: 100,
        context: makeContext(100),
        payload: {
          assertionId: "as_old_march",
          workspaceId: "ws_c10",
          kind: "occurrence",
          predicate: "occurred",
          subjectMentionId: "m_addendum",
          value: { type: "string", value: "Addendum executed" },
          occurredTime: { start: "2024-03-05", uncertain: false },
          evidence: [baseCitation],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_accept_march",
        type: "knowledge.reviewed",
        version: 1,
        streamId: "ws_c10",
        sequence: 101,
        context: makeContext(101),
        payload: {
          workspaceId: "ws_c10",
          assertionId: "as_old_march",
          proposalEventId: "evt_prop_march",
          action: "accept",
          rationale: "Initial date"
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_prop_june",
        type: "knowledge.proposed",
        version: 1,
        streamId: "ws_c10",
        sequence: 102,
        context: makeContext(102),
        payload: {
          assertionId: "as_new_june",
          workspaceId: "ws_c10",
          kind: "occurrence",
          predicate: "occurred",
          subjectMentionId: "m_addendum",
          value: { type: "string", value: "Addendum executed" },
          occurredTime: { start: "2024-06-18", uncertain: false },
          evidence: [baseCitation],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_supersede_march",
        type: "knowledge.reviewed",
        version: 1,
        streamId: "ws_c10",
        sequence: 103,
        context: makeContext(103),
        payload: {
          workspaceId: "ws_c10",
          assertionId: "as_old_march",
          proposalEventId: "evt_prop_march",
          action: "supersede",
          replacementId: "as_new_june",
          rationale: "Corrected to June"
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_accept_june",
        type: "knowledge.reviewed",
        version: 1,
        streamId: "ws_c10",
        sequence: 104,
        context: makeContext(104),
        payload: {
          workspaceId: "ws_c10",
          assertionId: "as_new_june",
          proposalEventId: "evt_prop_june",
          action: "accept",
          rationale: "Verified June date"
        }
      } as unknown as KnowledgeEvent
    ];

    const registry = createContextPackRegistry();
    registerSeedPacks(registry, allDocs);
    registerCorpusPassagesContextPack(registry, {
      generatedAt: now(),
      querySeeds: { taskTitle: "addendum review" },
      source: {
        readEvents: async () => events,
        searchPassagesBatch: async (queries) =>
          queries.map((_, idx) =>
            idx === 0
              ? [
                  ...marchDocs.map((doc, docIdx) => ({
                    passageId: `passage:${doc.evidenceId}`,
                    evidenceId: doc.evidenceId,
                    contentHash: doc.contentHash,
                    text: `March review note ${docIdx} recorded on 2024-03-${String((docIdx % 28) + 1).padStart(2, "0")}.`,
                    score: 10 - docIdx * 0.01
                  })),
                  {
                    passageId: `passage:${targetDoc.evidenceId}`,
                    evidenceId: targetDoc.evidenceId,
                    contentHash: targetDoc.contentHash,
                    text: "Undated addendum excerpt covering county oversight responsibilities.",
                    score: 1.0
                  }
                ]
              : []
          )
      }
    });

    const resolved = await registry.buildResolved(corpusPassagesContextPackId);
    const payload = parseCorpusPassagesPayload(resolved.payload);
    expect(payload.passages).toHaveLength(32);
    expect(payload.passages.map((p) => p.evidenceId)).toContain(targetDoc.evidenceId);
    expect(payload.passages[1]!.evidenceId).toBe(targetDoc.evidenceId);
  });

  it("enforces all SECURITY.md withholding strictly before boilerplate dedup and records exact omitted.duplicateBoilerplate", async () => {
    const boilerplate = [
      "Freedom of Information Act standard release cover sheet issued by the Harbor County Public Records Unit.",
      "Responsive records are attached in electronic PDF format pursuant to applicable public records statutes.",
      "Please reference the assigned tracking folder when submitting follow-up correspondence to the clerk office.",
      "Retention notice: copies of outgoing production cover letters are archived with the records custodian."
    ].join("\n\n");
    const restrictedSegment = "RESTRICTED CONFIDENTIAL INVESTIGATIVE SEGMENT SENTINEL OVER FORTY CHARACTERS LONG";
    const secretBoilerplate = `${boilerplate}\n\nGITHUB_TOKEN=fixture-sensitive-value`;

    const docs = [
      { evidenceId: "ev_quarantined", label: "quarantined.pdf" },
      { evidenceId: "ev_cred_risk", label: "cred-risk.pdf" },
      { evidenceId: "ev_clean_1", label: "clean-1.pdf" },
      { evidenceId: "ev_clean_2", label: "clean-2.pdf" },
      { evidenceId: "ev_clean_3", label: "clean-3.pdf" },
      { evidenceId: "ev_clean_segment_leak", label: "clean-seg-leak.pdf" }
    ].map((doc, idx) => ({
      ...doc,
      sourceLabel: doc.label,
      ingestionEventId: `evt_ingest_${doc.evidenceId}`,
      contentHash: hashFor(`${doc.evidenceId}_${idx}`),
      safeNarrative: `FOIA release record ${doc.evidenceId}`
    }));

    const events: KnowledgeEvent[] = [
      ...docs.map((doc, idx) => makeIngestedEvent(doc.evidenceId, doc.label, doc.contentHash, idx + 1)),
      {
        id: "evt_quarantine_01",
        type: "evidence.quarantined",
        version: 1,
        streamId: "ev_quarantined",
        sequence: 20,
        context: makeContext(20),
        payload: {
          evidenceId: "ev_quarantined",
          reason: "Restricted source",
          scope: "evidence"
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_tag_cred_risk",
        type: "evidence.governance.tagged",
        version: 1,
        streamId: "ev_cred_risk",
        sequence: 21,
        context: makeContext(21),
        payload: {
          evidenceId: "ev_cred_risk",
          tag: "credential_risk",
          status: "active",
          reason: "Contains secrets"
        }
      } as unknown as KnowledgeEvent
    ];

    const hits: CorpusPassageSearchHit[] = [
      {
        passageId: "p_quarantined_top",
        evidenceId: "ev_quarantined",
        contentHash: docs[0]!.contentHash,
        text: boilerplate,
        score: 99
      },
      {
        passageId: "p_cred_risk_top",
        evidenceId: "ev_cred_risk",
        contentHash: docs[1]!.contentHash,
        text: boilerplate,
        score: 98
      },
      {
        passageId: "p_secret_text_top",
        evidenceId: "ev_clean_1",
        contentHash: docs[2]!.contentHash,
        text: secretBoilerplate,
        score: 95
      },
      {
        passageId: "p_pr143_segment_withheld",
        evidenceId: "ev_clean_segment_leak",
        contentHash: docs[5]!.contentHash,
        text: `${boilerplate}\n\n${restrictedSegment}`,
        score: 90
      },
      {
        passageId: "p_clean_canonical",
        evidenceId: "ev_clean_1",
        contentHash: docs[2]!.contentHash,
        text: boilerplate,
        score: 5
      },
      {
        passageId: "p_clean_dup_2",
        evidenceId: "ev_clean_2",
        contentHash: docs[3]!.contentHash,
        text: boilerplate,
        score: 4
      },
      {
        passageId: "p_clean_dup_3",
        evidenceId: "ev_clean_3",
        contentHash: docs[4]!.contentHash,
        text: `  ${boilerplate.toUpperCase()}  `,
        score: 3
      }
    ];

    const registry = createContextPackRegistry();
    registerSeedPacks(registry, docs);
    registerCorpusPassagesContextPack(registry, {
      generatedAt: now(),
      querySeeds: { taskTitle: "FOIA release records" },
      source: {
        readEvents: async () => events,
        readModelInputRestriction: async () => ({
          withheldEvidenceIds: new Set(["ev_quarantined", "ev_cred_risk"]),
          isWithheldPassage: (text) => text.includes(restrictedSegment)
        }),
        searchPassagesBatch: async (queries) => queries.map((_, idx) => (idx === 0 ? hits : []))
      }
    });

    const resolved = await registry.buildResolved(corpusPassagesContextPackId);
    const payload = parseCorpusPassagesPayload(resolved.payload);

    expect(payload.passages).toHaveLength(1);
    expect(payload.passages[0]!.passageId).toBe("p_clean_canonical");
    expect(payload.omitted.governance).toBe(3);
    expect(payload.omitted.secretRisk).toBe(1);
    expect(payload.omitted.duplicateBoilerplate).toBe(2);
    expect(JSON.stringify(payload)).not.toContain(restrictedSegment);
    expect(JSON.stringify(payload)).not.toContain("fixture-sensitive-value");
  });

  it("balances (producerAgency, documentId, yearMonth) deterministically so one agency or month cannot crowd out others", async () => {
    const candidates: CorpusSelectionCandidate<{ readonly id: string }>[] = [];
    for (let i = 0; i < 20; i += 1) {
      candidates.push(makeCandidate({
        passageId: `p_alpha_${String(i).padStart(2, "0")}`,
        documentId: `ev_alpha_${String(i).padStart(2, "0")}`,
        producerAgency: "agency-alpha",
        yearMonth: "2024-03",
        text: `Alpha March email thread item ${i} regarding shuttle schedule coordination on 2024-03-${String((i % 28) + 1).padStart(2, "0")}.`,
        matchedBy: ["bm25"],
        score: 9.0 - i * 0.01
      }));
    }
    for (let i = 0; i < 4; i += 1) {
      candidates.push(makeCandidate({
        passageId: `p_beta_${i}`,
        documentId: `ev_beta_${i}`,
        producerAgency: "agency-beta",
        yearMonth: "2024-07",
        text: `Beta July procurement audit voucher ${i} confirming transfer payment of $${1200 + i * 50} on 2024-07-1${i}.`,
        matchedBy: ["bm25"],
        retrieval: "hybrid",
        score: 4.5 - i * 0.05
      }));
    }
    for (let i = 0; i < 4; i += 1) {
      candidates.push(makeCandidate({
        passageId: `p_gamma_${i}`,
        documentId: `ev_gamma_${i}`,
        producerAgency: "agency-gamma",
        yearMonth: "2025-01",
        text: `Gamma January inspector memo ${i} noting facility inspection discrepancy count ${30 + i} on 2025-01-0${i + 1}.`,
        matchedBy: ["bm25"],
        score: 4.0 - i * 0.05
      }));
    }

    const options = {
      maxPassages: 12,
      perDocumentQuota: 4,
      textBudgetBytes: 32_768,
      payloadBudgetBytes: 65_536,
      initialPayloadBytes: 1_024
    };
    const forward = selectCorpusPassages(candidates, options);
    const reversed = selectCorpusPassages([...candidates].reverse(), options);

    expect(forward.selected.map((item) => item.passageId)).toEqual(reversed.selected.map((item) => item.passageId));
    expect(forward.duplicateBoilerplate).toBe(0);
    expect(forward.budgetOmitted).toBe(candidates.length - 12);

    const byAgency = new Map<string, number>();
    const byMonth = new Map<string, number>();
    for (const item of forward.selected) {
      byAgency.set(item.producerAgency!, (byAgency.get(item.producerAgency!) ?? 0) + 1);
      byMonth.set(item.yearMonth!, (byMonth.get(item.yearMonth!) ?? 0) + 1);
    }
    expect(byAgency.get("agency-alpha")).toBe(4);
    expect(byAgency.get("agency-beta")).toBe(4);
    expect(byAgency.get("agency-gamma")).toBe(4);
    expect(byMonth.get("2024-03")).toBe(4);
    expect(byMonth.get("2024-07")).toBe(4);
    expect(byMonth.get("2025-01")).toBe(4);

    const alphaDocs = Array.from({ length: 34 }, (_, idx) => ({
      evidenceId: `ev_pa_${String(idx).padStart(2, "0")}`,
      ingestionEventId: `evt_ingest_ev_pa_${String(idx).padStart(2, "0")}`,
      sourceLabel: `alpha-2024-03-email-${idx}.pdf`,
      contentHash: hashFor(`pa_${idx}`),
      safeNarrative: `Alpha email ${idx}`
    }));
    const betaDocs = Array.from({ length: 4 }, (_, idx) => ({
      evidenceId: `ev_pb_${idx}`,
      ingestionEventId: `evt_ingest_ev_pb_${idx}`,
      sourceLabel: `beta-2024-09-invoice-${idx}.pdf`,
      contentHash: hashFor(`pb_${idx}`),
      safeNarrative: `Beta invoice ${idx}`
    }));
    const allDocs = [...alphaDocs, ...betaDocs];
    const events: KnowledgeEvent[] = [
      ...allDocs.map((doc, idx) => makeIngestedEvent(doc.evidenceId, doc.sourceLabel, doc.contentHash, idx + 1)),
      ...makeProducerEvents("col_alpha", "agency_alpha", "Alpha Sheriff Office", alphaDocs, 100),
      ...makeProducerEvents("col_beta", "agency_beta", "Beta Finance Board", betaDocs, 200)
    ];
    const registry = createContextPackRegistry();
    registerSeedPacks(registry, allDocs);
    registerCorpusPassagesContextPack(registry, {
      generatedAt: now(),
      querySeeds: { taskTitle: "detention transport billing" },
      source: {
        readEvents: async () => events,
        searchPassagesBatch: async (queries) =>
          queries.map((_, idx) =>
            idx === 0
              ? allDocs.map((doc, docIdx) => ({
                  passageId: `passage:${doc.evidenceId}`,
                  evidenceId: doc.evidenceId,
                  contentHash: doc.contentHash,
                  text: doc.evidenceId.startsWith("ev_pa_")
                    ? `Alpha email ${docIdx} discussing routine March scheduling on 2024-03-${String((docIdx % 28) + 1).padStart(2, "0")}.`
                    : `Beta invoice ${docIdx} billing $${5000 + docIdx * 100} on 2024-09-1${docIdx % 10}.`,
                  score: doc.evidenceId.startsWith("ev_pa_") ? 10 - docIdx * 0.01 : 3.5,
                  retrieval: doc.evidenceId.startsWith("ev_pb_") ? "hybrid" : "bm25"
                }))
              : []
          )
      }
    });
    const resolved = await registry.buildResolved(corpusPassagesContextPackId);
    const payload = parseCorpusPassagesPayload(resolved.payload);
    expect(payload.passages).toHaveLength(32);
    expect(payload.passages.filter((p) => p.evidenceId.startsWith("ev_pb_"))).toHaveLength(4);
    expect(payload.omitted.duplicateBoilerplate).toBeUndefined();
  });

  it("merges bounded deduplicated C8 conflict-seed queries into planCorpusQueries and corpus-passages.v1 without breaking empty state", async () => {
    const seeds: AdvisoryConflictSeed[] = [
      {
        seedId: "seed_quant_01",
        conflictKind: "quantitative-divergence",
        hubKey: "hub:contract:ctr-as-900",
        hubKind: "contract",
        hubDisplayValue: "CTR-AS-900",
        fieldGroup: "per-diem-rate",
        unit: "usd",
        values: [142.5, 165],
        divergenceScore: 22.5,
        distinctDocumentCount: 2,
        distinctAgencyCount: 2,
        evidenceRefs: []
      },
      {
        seedId: "seed_date_01",
        conflictKind: "date-divergence",
        hubKey: "hub:contract:ctr-as-900",
        hubKind: "contract",
        hubDisplayValue: "CTR-AS-900",
        fieldGroup: "effective-date",
        values: ["2025-01-15", "2025-03-01"],
        divergenceScore: 45,
        distinctDocumentCount: 2,
        distinctAgencyCount: 2,
        evidenceRefs: []
      }
    ];
    const conflictQueries = buildConflictSeedQueries(seeds).map((q) => q.queryText);
    expect(conflictQueries).toHaveLength(2);

    const packs = [
      { ref: { contextPackId: "evidence-summary.v1" }, payload: { items: [] } },
      { ref: { contextPackId: "accepted-graph-projection.v1" }, payload: { items: { entities: [], assertions: [] } } }
    ];
    const planWithSeeds = planCorpusQueries(packs, {
      taskTitle: "Audit Harbor County detention billing",
      conflictSeedQueries: [
        ...conflictQueries,
        conflictQueries[0]!.toLowerCase(),
        "GITHUB_TOKEN=fixture-sensitive-value",
        "CTR-AS-901 invoice total 100 200",
        "CTR-AS-902 invoice total 300 400",
        "CTR-AS-903 invoice total 500 600",
        "CTR-AS-904 invoice total 700 800",
        "CTR-AS-905 invoice total 900 1000"
      ]
    });
    expect(planWithSeeds.bm25[0]).toBe("Audit Harbor County detention billing");
    expect(planWithSeeds.bm25).toContain(conflictQueries[0]);
    expect(planWithSeeds.bm25).toContain(conflictQueries[1]);
    expect(planWithSeeds.bm25.some((q) => q.includes("fixture-sensitive-value"))).toBe(false);
    expect(planWithSeeds.bm25.some((q) => q.includes("CTR-AS-905"))).toBe(false);

    const planEmpty = planCorpusQueries(packs, {
      taskTitle: "Audit Harbor County detention billing",
      conflictSeedQueries: []
    });
    expect(planEmpty.bm25).toEqual(["Audit Harbor County detention billing"]);

    const seenQueries: CorpusPassageBatchQuery[] = [];
    const doc = {
      evidenceId: "ev_seed_01",
      ingestionEventId: "evt_ingest_ev_seed_01",
      sourceLabel: "contract.pdf",
      contentHash: hashFor("ev_seed_01"),
      safeNarrative: "Contract summary"
    };
    const registry = createContextPackRegistry();
    registerSeedPacks(registry, [doc]);
    registerCorpusPassagesContextPack(registry, {
      generatedAt: now(),
      querySeeds: { taskTitle: "Audit Harbor County detention billing" },
      source: {
        readEvents: async () => [makeIngestedEvent(doc.evidenceId, doc.sourceLabel, doc.contentHash, 1)],
        readConflictSeedQueries: async () => conflictQueries,
        searchPassagesBatch: async (queries) => {
          seenQueries.push(...queries);
          return queries.map(() => []);
        }
      }
    });
    const resolved = await registry.buildResolved(corpusPassagesContextPackId);
    const payload = parseCorpusPassagesPayload(resolved.payload);
    expect(payload.queryPlan.bm25).toEqual(expect.arrayContaining(conflictQueries));
    expect(seenQueries.map((q) => q.text)).toEqual(expect.arrayContaining(conflictQueries));
  });

  it("attributes multi-agency documents via ingestion.source.producer.attributed without PRR cross-contamination or collapse to 0 or 1 agency", async () => {
    const agencyGroups = [
      { collectionId: "src_ag_alpha", agencyId: "agency_alpha_sheriff", name: "Alpha County Sheriff", count: 22 },
      { collectionId: "src_ag_beta", agencyId: "agency_beta_finance", name: "Beta County Finance", count: 4 },
      { collectionId: "src_ag_gamma", agencyId: "agency_gamma_transit", name: "Gamma Transit Authority", count: 4 },
      { collectionId: "src_ag_delta", agencyId: "agency_delta_audit", name: "Delta Inspector General", count: 4 }
    ] as const;

    const docs: Array<{
      readonly evidenceId: string;
      readonly ingestionEventId: string;
      readonly sourceLabel: string;
      readonly contentHash: `sha256:${string}`;
      readonly safeNarrative: string;
      readonly collectionId: string;
      readonly agencyId: string;
      readonly agencyName: string;
    }> = [];

    for (const group of agencyGroups) {
      for (let idx = 0; idx < group.count; idx += 1) {
        const evidenceId = `ev_${group.agencyId}_${String(idx).padStart(2, "0")}`;
        docs.push({
          evidenceId,
          ingestionEventId: `evt_ingest_${evidenceId}`,
          sourceLabel: `${group.agencyId}-record-${idx}.pdf`,
          contentHash: hashFor(evidenceId),
          safeNarrative: `${group.name} record ${idx}`,
          collectionId: group.collectionId,
          agencyId: group.agencyId,
          agencyName: group.name
        });
      }
    }

    let seq = 1;
    const baseEvents: KnowledgeEvent[] = [];
    for (const doc of docs) {
      baseEvents.push(makeIngestedEvent(doc.evidenceId, doc.sourceLabel, doc.contentHash, seq));
      seq += 1;
    }
    for (const group of agencyGroups) {
      const regEventId = `evt_reg_${group.collectionId}`;
      baseEvents.push({
        id: regEventId,
        type: "ingestion.source.registered",
        version: 1,
        streamId: `ingestion_source_${group.collectionId}`,
        sequence: seq,
        context: makeContext(seq),
        payload: {
          sourceCollectionId: group.collectionId,
          label: group.name,
          rootUri: `file:///sources/${group.collectionId}`,
          mode: "read-only"
        }
      } as unknown as KnowledgeEvent);
      seq += 1;

      for (const doc of docs.filter((item) => item.collectionId === group.collectionId)) {
        baseEvents.push({
          id: `evt_link_${doc.evidenceId}`,
          type: "ingestion.evidence.linked",
          version: 1,
          streamId: `ingestion_batch_${group.collectionId}`,
          sequence: seq,
          context: makeContext(seq),
          payload: {
            sourceCollectionId: group.collectionId,
            importBatchId: `imp_${group.collectionId}`,
            evidenceId: doc.evidenceId,
            contentHash: doc.contentHash,
            occurrenceIds: [`occ_${doc.evidenceId}`]
          }
        } as unknown as KnowledgeEvent);
        seq += 1;
      }

      baseEvents.push({
        id: `evt_attr_${group.collectionId}`,
        type: "ingestion.source.producer.attributed",
        version: 1,
        streamId: `ingestion_source_${group.collectionId}`,
        sequence: seq,
        context: { ...makeContext(seq), causationId: regEventId },
        payload: {
          sourceCollectionId: group.collectionId,
          producer: { agencyId: group.agencyId, name: group.name },
          decisionId: `dec_attr_${group.collectionId}`,
          decisionDigest: hashFor(`digest_${group.collectionId}`),
          rationale: `Human attribution for ${group.name}`
        }
      } as unknown as KnowledgeEvent);
      seq += 1;
    }

    const scope = new Map(docs.map((doc) => [doc.evidenceId, doc.contentHash]));
    const prePrrMap = resolveProducerAgencyByEvidence(baseEvents, scope);
    expect(prePrrMap.size).toBe(34);
    expect(new Set(prePrrMap.values())).toEqual(new Set(agencyGroups.map((group) => group.agencyId)));

    const buildPassages = async (events: readonly KnowledgeEvent[], includePrrPack: boolean) => {
      const registry = createContextPackRegistry();
      registerSeedPacks(registry, docs);
      if (includePrrPack) {
        const prrParser = (value: AgentContextPackJsonValue) => value;
        Object.defineProperty(prrParser, "cestusContextPackParserId", { value: "prr-read-model.v1" });
        registerContextPackPayloadParserAuthority(prrParser);
        registry.register({
          descriptor: {
            contextPackId: "prr-read-model.v1",
            version: 1,
            label: "prr-read-model.v1",
            maxBytes: 262_144,
            requiredProvenanceKinds: ["event"],
            redactionPolicy: "safe-summary-only",
            sourceProjection: "synthetic-c10"
          },
          parsePayload: prrParser,
          build: () => ({
            contextPackId: "prr-read-model.v1",
            version: 1,
            generatedAt: now(),
            payload: {
              lifecycle: {
                prrRequestId: "prr_synth_001",
                agencyName: "Alpha County Sheriff",
                status: "in-progress"
              }
            } as unknown as AgentContextPackJsonValue,
            safeSummary: "PRR read model",
            provenanceRefs: ["event:evt_prr_created_01"],
            sourceEventIds: ["evt_prr_created_01"],
            sizeBudgetBytes: 262_144
          })
        });
      }
      registerCorpusPassagesContextPack(registry, {
        generatedAt: now(),
        querySeeds: { taskTitle: "Alpha County Sheriff procurement records review" },
        source: {
          readEvents: async () => events,
          searchPassagesBatch: async (queries) =>
            queries.map((_, idx) =>
              idx === 0
                ? docs.map((doc, docIdx) => ({
                    passageId: `passage:${doc.evidenceId}`,
                    evidenceId: doc.evidenceId,
                    contentHash: doc.contentHash,
                    text: `${doc.agencyName} procurement packet ${docIdx} entry dated 2025-0${(docIdx % 4) + 1}-15 covering vendor invoice $${1000 + docIdx * 25}.`,
                    score: doc.agencyId === "agency_alpha_sheriff" ? 12 - docIdx * 0.01 : 3.0
                  }))
                : []
            )
        }
      });
      const resolved = await registry.buildResolved(corpusPassagesContextPackId);
      return parseCorpusPassagesPayload(resolved.payload);
    };

    const prePrrPayload = await buildPassages(baseEvents, false);
    const prePrrAgencies = new Set(prePrrPayload.passages.map((p) => prePrrMap.get(p.evidenceId)));
    expect(prePrrPayload.passages).toHaveLength(32);
    expect(prePrrAgencies.size).toBe(4);
    for (const group of agencyGroups.slice(1)) {
      expect(prePrrPayload.passages.filter((p) => prePrrMap.get(p.evidenceId) === group.agencyId)).toHaveLength(4);
    }

    const withSyntheticPrrEvents: KnowledgeEvent[] = [
      ...baseEvents,
      {
        id: "evt_prr_created_01",
        type: "prr.request.created",
        version: 1,
        streamId: "prr_prr_synth_001",
        sequence: seq,
        context: makeContext(seq),
        payload: {
          prrRequestId: "prr_synth_001",
          agencyName: "Alpha County Sheriff",
          jurisdiction: "us-federal-foia",
          subject: "Alpha County Sheriff procurement records",
          requestedRecordsSummary: "Procurement contracts and invoices"
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_prr_prod_01",
        type: "prr.production.received",
        version: 1,
        streamId: "prr_prr_synth_001",
        sequence: seq + 1,
        context: { ...makeContext(seq + 1), causationId: "evt_prr_created_01" },
        payload: {
          prrRequestId: "prr_synth_001",
          productionId: "prod_synth_001",
          label: "Initial Alpha production",
          evidenceIds: [docs[0]!.evidenceId]
        }
      } as unknown as KnowledgeEvent
    ];

    const postPrrMap = resolveProducerAgencyByEvidence(withSyntheticPrrEvents, scope);
    expect(postPrrMap.size).toBe(34);
    expect(new Set(postPrrMap.values())).toEqual(new Set(agencyGroups.map((group) => group.agencyId)));

    const postPrrPayload = await buildPassages(withSyntheticPrrEvents, true);
    const postPrrAgencies = new Set(postPrrPayload.passages.map((p) => postPrrMap.get(p.evidenceId)));
    expect(postPrrPayload.passages).toHaveLength(32);
    expect(postPrrAgencies.size).toBe(4);
    for (const group of agencyGroups.slice(1)) {
      expect(postPrrPayload.passages.filter((p) => postPrrMap.get(p.evidenceId) === group.agencyId)).toHaveLength(4);
    }
  });

  it("resolves registered collection producers when link events omit producer and isolates unrelated collection conflicts", () => {
    const docA = { evidenceId: "ev_reg_a", contentHash: hashFor("ev_reg_a") };
    const docB = { evidenceId: "ev_attr_b", contentHash: hashFor("ev_attr_b") };
    const docConflicted = { evidenceId: "ev_conflict_c", contentHash: hashFor("ev_conflict_c") };
    const events: KnowledgeEvent[] = [
      makeIngestedEvent(docA.evidenceId, "a.pdf", docA.contentHash, 1),
      makeIngestedEvent(docB.evidenceId, "b.pdf", docB.contentHash, 2),
      makeIngestedEvent(docConflicted.evidenceId, "c.pdf", docConflicted.contentHash, 3),
      {
        id: "evt_reg_a",
        type: "ingestion.source.registered",
        version: 1,
        streamId: "ingestion_source_src_reg_a",
        sequence: 10,
        context: makeContext(10),
        payload: {
          sourceCollectionId: "src_reg_a",
          label: "Agency A",
          rootUri: "file:///sources/a",
          mode: "read-only",
          producer: { agencyId: "agency_a", name: "Agency A" }
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_link_a_no_producer",
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: "ingestion_batch_src_reg_a",
        sequence: 11,
        context: makeContext(11),
        payload: {
          sourceCollectionId: "src_reg_a",
          importBatchId: "imp_a",
          evidenceId: docA.evidenceId,
          contentHash: docA.contentHash,
          occurrenceIds: ["occ_a"]
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_reg_b",
        type: "ingestion.source.registered",
        version: 1,
        streamId: "ingestion_source_src_attr_b",
        sequence: 12,
        context: makeContext(12),
        payload: {
          sourceCollectionId: "src_attr_b",
          label: "Agency B",
          rootUri: "file:///sources/b",
          mode: "read-only"
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_link_b",
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: "ingestion_batch_src_attr_b",
        sequence: 13,
        context: makeContext(13),
        payload: {
          sourceCollectionId: "src_attr_b",
          importBatchId: "imp_b",
          evidenceId: docB.evidenceId,
          contentHash: docB.contentHash,
          occurrenceIds: ["occ_b"]
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_attr_b",
        type: "ingestion.source.producer.attributed",
        version: 1,
        streamId: "ingestion_source_src_attr_b",
        sequence: 14,
        context: { ...makeContext(14), causationId: "evt_reg_b" },
        payload: {
          sourceCollectionId: "src_attr_b",
          producer: { agencyId: "agency_b", name: "Agency B" },
          decisionId: "dec_b",
          decisionDigest: hashFor("dec_b"),
          rationale: "Attribute Agency B"
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_reg_c_1",
        type: "ingestion.source.registered",
        version: 1,
        streamId: "ingestion_source_src_conflict_c",
        sequence: 15,
        context: makeContext(15),
        payload: {
          sourceCollectionId: "src_conflict_c",
          label: "Conflict C",
          rootUri: "file:///sources/c",
          mode: "read-only",
          producer: { agencyId: "agency_c", name: "Agency C" }
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_reg_c_dup",
        type: "ingestion.source.registered",
        version: 1,
        streamId: "ingestion_source_src_conflict_c",
        sequence: 16,
        context: makeContext(16),
        payload: {
          sourceCollectionId: "src_conflict_c",
          label: "Conflict C Dup",
          rootUri: "file:///sources/c",
          mode: "read-only",
          producer: { agencyId: "agency_c_other", name: "Agency C Other" }
        }
      } as unknown as KnowledgeEvent,
      {
        id: "evt_link_c",
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: "ingestion_batch_src_conflict_c",
        sequence: 17,
        context: makeContext(17),
        payload: {
          sourceCollectionId: "src_conflict_c",
          importBatchId: "imp_c",
          evidenceId: docConflicted.evidenceId,
          contentHash: docConflicted.contentHash,
          occurrenceIds: ["occ_c"]
        }
      } as unknown as KnowledgeEvent
    ];

    const scope = new Map([
      [docA.evidenceId, docA.contentHash],
      [docB.evidenceId, docB.contentHash],
      [docConflicted.evidenceId, docConflicted.contentHash]
    ]);
    const resolved = resolveProducerAgencyByEvidence(events, scope);
    expect(resolved.get(docA.evidenceId)).toBe("agency_a");
    expect(resolved.get(docB.evidenceId)).toBe("agency_b");
    expect(resolved.get(docConflicted.evidenceId)).toBeUndefined();
  });
});
