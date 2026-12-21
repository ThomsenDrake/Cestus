import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import { extractionMediaType, localExtractorIdentity } from "../../ontology/src/extraction-contracts.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { modelInputSegmentMinNormalizedLength, textContentHash } from "../../ontology/src/model-input-restriction.js";
import {
  createMountedModelInputRestrictionCache,
  hasNewModelInputRestrictionConflict,
  mountedModelInputRestriction,
  mountedModelInputWithheldEvidence
} from "../src/mounted-model-input-restriction.js";

const reviewer = { id: "actor_synthetic_reviewer", kind: "human" as const, label: "Synthetic reviewer" };
const occurredAt = "2026-12-22T10:00:00.000Z";
const restrictedText = "Synthetic facility memo marker KILO-17 for a restricted record.";

function hashOf(label: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(label).digest("hex")}`;
}

async function ingest(ledger: InMemoryEventLedger, evidenceId: string, contentHash: string) {
  await ledger.append({
    type: "evidence.ingested", version: 1, streamId: `evidence_${evidenceId}`,
    context: { actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" }, occurredAt,
      correlationId: `corr_${evidenceId}`, coreVersion: "0.1.0", packVersions: { core: "0.1.0" } },
    payload: { evidenceId, source: { kind: "file", label: `${evidenceId}.txt` }, contentHash, mediaType: "text/plain", sizeBytes: 64 }
  });
}

async function extract(ledger: InMemoryEventLedger, store: FileBlobStore, evidenceId: string, contentHash: string, text: string) {
  const extractionId = `parse_${evidenceId}`;
  const artifact = await store.put(Buffer.from(JSON.stringify({
    schemaVersion: "evidence-extraction.v1", extractionId, evidenceId, sourceContentHash: contentHash,
    extractor: localExtractorIdentity, format: "text", text,
    passages: [{ locator: { kind: "text", block: 1, start: 0, end: text.length }, text }]
  })));
  await ledger.append({
    type: "ingestion.parse.completed", version: 1, streamId: extractionId,
    context: { actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" }, occurredAt,
      correlationId: `corr_${extractionId}`, coreVersion: "0.1.0", packVersions: { core: "0.1.0" } },
    payload: { sourceCollectionId: "src_synthetic", importBatchId: "imp_synthetic", evidenceId, parseJobId: extractionId,
      lane: "local", parser: localExtractorIdentity, outputHash: artifact.contentHash, outputMediaType: extractionMediaType,
      completedAt: occurredAt }
  });
}

async function extractPassages(
  ledger: InMemoryEventLedger,
  store: FileBlobStore,
  evidenceId: string,
  contentHash: string,
  passages: readonly string[]
) {
  const extractionId = `parse_${evidenceId}`;
  const text = passages.join("\n\n");
  let cursor = 0;
  const artifact = await store.put(Buffer.from(JSON.stringify({
    schemaVersion: "evidence-extraction.v1", extractionId, evidenceId, sourceContentHash: contentHash,
    extractor: localExtractorIdentity, format: "text", text,
    passages: passages.map((passage, index) => {
      const start = cursor;
      const end = start + passage.length;
      cursor = end + 2;
      return { locator: { kind: "text" as const, block: index + 1, start, end }, text: passage };
    })
  })));
  await ledger.append({
    type: "ingestion.parse.completed", version: 1, streamId: extractionId,
    context: { actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" }, occurredAt,
      correlationId: `corr_${extractionId}`, coreVersion: "0.1.0", packVersions: { core: "0.1.0" } },
    payload: { sourceCollectionId: "src_synthetic", importBatchId: "imp_synthetic", evidenceId, parseJobId: extractionId,
      lane: "local", parser: localExtractorIdentity, outputHash: artifact.contentHash, outputMediaType: extractionMediaType,
      completedAt: occurredAt }
  });
}

function syntheticSegment(index: number, tag: string): string {
  const body = `Synthetic administrative ledger entry ${tag}-${String(index).padStart(2, "0")} documenting quarterly facility audit compliance, equipment inspection schedules, staffing ratios, and procurement reconciliation notes for site sector north.`;
  return `${body} ${body} ${body} ${body} ${body}`;
}

describe("mounted model-input restriction", () => {
  it.each(["quarantine", "tombstone", "credential_risk"] as const)(
    "withholds selected evidence that shares bytes or extraction text with %s evidence",
    async (restriction) => {
      const ledger = new InMemoryEventLedger();
      const derivativeRoot = mkdtempSync(join(tmpdir(), "cestus-model-input-restriction-"));
      const store = new FileBlobStore(derivativeRoot);
      const restrictedHash = hashOf("restricted pdf bytes");
      await ingest(ledger, "ev_restricted", restrictedHash);
      await extract(ledger, store, "ev_restricted", restrictedHash, restrictedText);
      await ingest(ledger, "ev_same_bytes", restrictedHash);
      await ingest(ledger, "ev_bytes_equal_text", textContentHash(restrictedText));
      const sameExtractionHash = hashOf("different scan bytes");
      await ingest(ledger, "ev_same_extraction", sameExtractionHash);
      await extract(ledger, store, "ev_same_extraction", sameExtractionHash, restrictedText);
      const otherHash = hashOf("unrelated bytes");
      await ingest(ledger, "ev_other", otherHash);
      await extract(ledger, store, "ev_other", otherHash, "Synthetic unrelated roster note.");
      const selected = ["ev_same_bytes", "ev_bytes_equal_text", "ev_same_extraction", "ev_other"];

      expect(await mountedModelInputWithheldEvidence({ events: await ledger.readAll(), evidenceIds: selected, derivativeRoot }))
        .toEqual(new Set());

      const governance = new GovernanceService({ ledger, actor: reviewer });
      if (restriction === "quarantine") {
        await governance.quarantineEvidence({ evidenceId: "ev_restricted", quarantineId: "quarantine_synthetic", quarantinedBy: reviewer.id, reason: "Synthetic quarantine.", lockLevel: "workflow" });
      } else if (restriction === "tombstone") {
        await governance.tombstoneEvidence({ evidenceId: "ev_restricted", tombstoneId: "tombstone_synthetic", tombstonedBy: reviewer.id, reason: "Synthetic tombstone." });
      } else {
        await governance.classifyEvidence({
          evidenceId: "ev_restricted", policy: { policyId: "gov_policy_default", version: "0.1.0" },
          classifier: { actorId: reviewer.id, kind: "human", label: reviewer.label },
          tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic credential-risk marker." }]
        });
      }
      const events = await ledger.readAll();

      expect(await mountedModelInputWithheldEvidence({ events, evidenceIds: selected, derivativeRoot }))
        .toEqual(new Set(["ev_same_bytes", "ev_bytes_equal_text", "ev_same_extraction"]));
      expect(await mountedModelInputWithheldEvidence({ events, evidenceIds: selected, derivativeRoot: undefined }))
        .toEqual(new Set(["ev_same_bytes"]));
    }
  );

  it("fails closed when a restricted evidence extraction cannot be read", async () => {
    const ledger = new InMemoryEventLedger();
    const derivativeRoot = mkdtempSync(join(tmpdir(), "cestus-model-input-restriction-"));
    const store = new FileBlobStore(derivativeRoot);
    const restrictedHash = hashOf("restricted scan bytes");
    await ingest(ledger, "ev_restricted", restrictedHash);
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_restricted",
      context: { actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" }, occurredAt,
        correlationId: "corr_parse_ev_restricted", coreVersion: "0.1.0", packVersions: { core: "0.1.0" } },
      payload: { sourceCollectionId: "src_synthetic", importBatchId: "imp_synthetic", evidenceId: "ev_restricted",
        parseJobId: "parse_ev_restricted", lane: "local", parser: localExtractorIdentity,
        outputHash: hashOf("missing extraction artifact"), outputMediaType: extractionMediaType, completedAt: occurredAt }
    });
    const selectedHash = hashOf("selected bytes");
    await ingest(ledger, "ev_selected", selectedHash);
    await extract(ledger, store, "ev_selected", selectedHash, restrictedText);
    await new GovernanceService({ ledger, actor: reviewer }).quarantineEvidence({
      evidenceId: "ev_restricted", quarantineId: "quarantine_unreadable", quarantinedBy: reviewer.id,
      reason: "Synthetic quarantine.", lockLevel: "workflow"
    });

    await expect(mountedModelInputWithheldEvidence({ events: await ledger.readAll(), evidenceIds: ["ev_selected"], derivativeRoot }))
      .rejects.toThrow("restricted evidence extraction is unreadable");
  });

  it("fails closed when a restricted evidence extraction is corrupt JSON and does not cache the failure", async () => {
    const ledger = new InMemoryEventLedger();
    const derivativeRoot = mkdtempSync(join(tmpdir(), "cestus-model-input-restriction-"));
    const store = new FileBlobStore(derivativeRoot);
    const corrupt = await store.put(Buffer.from("{not-valid-json", "utf8"));
    await ingest(ledger, "ev_restricted_corrupt", hashOf("corrupt source"));
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_restricted_corrupt",
      context: { actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" }, occurredAt,
        correlationId: "corr_parse_ev_restricted_corrupt", coreVersion: "0.1.0", packVersions: { core: "0.1.0" } },
      payload: { sourceCollectionId: "src_synthetic", importBatchId: "imp_synthetic", evidenceId: "ev_restricted_corrupt",
        parseJobId: "parse_ev_restricted_corrupt", lane: "local", parser: localExtractorIdentity,
        outputHash: corrupt.contentHash, outputMediaType: extractionMediaType, completedAt: occurredAt }
    });
    await ingest(ledger, "ev_selected", hashOf("selected source"));
    await extract(ledger, store, "ev_selected", hashOf("selected source"), restrictedText);
    await new GovernanceService({ ledger, actor: reviewer }).quarantineEvidence({
      evidenceId: "ev_restricted_corrupt", quarantineId: "quarantine_corrupt", quarantinedBy: reviewer.id,
      reason: "Synthetic quarantine.", lockLevel: "workflow"
    });
    const cache = createMountedModelInputRestrictionCache();
    const events = await ledger.readAll();

    await expect(mountedModelInputRestriction({ events, evidenceIds: ["ev_selected"], derivativeRoot, cache }))
      .rejects.toThrow("restricted evidence extraction is unreadable");
    await expect(mountedModelInputRestriction({ events, evidenceIds: ["ev_selected"], derivativeRoot, cache }))
      .rejects.toThrow("restricted evidence extraction is unreadable");
  });

  it("withholds near-duplicate 20KB documents differing in one header and whitespace-altered segments", async () => {
    const ledger = new InMemoryEventLedger();
    const derivativeRoot = mkdtempSync(join(tmpdir(), "cestus-model-input-restriction-"));
    const store = new FileBlobStore(derivativeRoot);
    const segmentsA = Array.from({ length: 20 }, (_, i) => syntheticSegment(i + 1, "NEAR"));
    const headerA = "Synthetic Audit Packet Alpha — Version 1.0 — Prepared for Internal Regional Logistics Review Board, Filing Ref 2026-A100.";
    const headerB = "Synthetic Audit Packet Bravo — Revised Copy — Prepared for External Municipal Archive Distribution, Filing Ref 2026-B200.";
    const docAPassages = [headerA, ...segmentsA.slice(1)];
    const docBPassages = [
      headerB,
      ...segmentsA.slice(1, 16),
      ...segmentsA.slice(16).map((segment) => `  ${segment.replace(/ /g, "   \n  ")}  `)
    ];
    expect(Buffer.byteLength(docAPassages.join("\n\n"), "utf8")).toBeGreaterThan(18_000);
    expect(Math.abs(headerA.length - headerB.length)).toBeLessThan(120);

    const hashA = hashOf("near-duplicate-doc-a");
    const hashB = hashOf("near-duplicate-doc-b");
    const hashOther = hashOf("unrelated-doc");
    await ingest(ledger, "ev_doc_a", hashA);
    await extractPassages(ledger, store, "ev_doc_a", hashA, docAPassages);
    await ingest(ledger, "ev_doc_b", hashB);
    await extractPassages(ledger, store, "ev_doc_b", hashB, docBPassages);
    await ingest(ledger, "ev_other", hashOther);
    await extractPassages(ledger, store, "ev_other", hashOther, [syntheticSegment(99, "CLEAN")]);

    await new GovernanceService({ ledger, actor: reviewer }).quarantineEvidence({
      evidenceId: "ev_doc_a", quarantineId: "quarantine_near_dup", quarantinedBy: reviewer.id,
      reason: "Synthetic near-duplicate quarantine.", lockLevel: "workflow"
    });
    const restriction = await mountedModelInputRestriction({
      events: await ledger.readAll(), evidenceIds: ["ev_doc_b", "ev_other"], derivativeRoot
    });

    expect(restriction.withheldEvidenceIds).toEqual(new Set(["ev_doc_b"]));
    expect(restriction.isWithheldPassage(docBPassages[1]!)).toBe(true);
    expect(restriction.isWithheldPassage(docBPassages[17]!)).toBe(true);
    expect(restriction.isWithheldPassage(syntheticSegment(99, "CLEAN"))).toBe(false);
  });

  it("withholds embedded restricted passages inside a 20-segment packet without withholding unrelated passages", async () => {
    const ledger = new InMemoryEventLedger();
    const derivativeRoot = mkdtempSync(join(tmpdir(), "cestus-model-input-restriction-"));
    const store = new FileBlobStore(derivativeRoot);
    const restrictedSeg1 = syntheticSegment(1, "EMBED");
    const restrictedSeg2 = syntheticSegment(2, "EMBED");
    const packetPassages = [
      restrictedSeg1,
      `  ${restrictedSeg2.replace(/ /g, "\n  ")}  `,
      ...Array.from({ length: 18 }, (_, i) => syntheticSegment(i + 1, "PACKET"))
    ];
    const hashRestricted = hashOf("restricted-2-seg");
    const hashPacket = hashOf("packet-20-seg");
    await ingest(ledger, "ev_small_restricted", hashRestricted);
    await extractPassages(ledger, store, "ev_small_restricted", hashRestricted, [restrictedSeg1, restrictedSeg2]);
    await ingest(ledger, "ev_packet", hashPacket);
    await extractPassages(ledger, store, "ev_packet", hashPacket, packetPassages);

    const beforeEvents = await ledger.readAll();
    const cache = createMountedModelInputRestrictionCache();
    const prepared = await mountedModelInputRestriction({ events: beforeEvents, evidenceIds: ["ev_packet"], derivativeRoot, cache });
    expect(prepared.withheldEvidenceIds).toEqual(new Set());
    expect(prepared.isWithheldPassage(packetPassages[0]!)).toBe(false);

    await new GovernanceService({ ledger, actor: reviewer }).quarantineEvidence({
      evidenceId: "ev_small_restricted", quarantineId: "quarantine_embedded", quarantinedBy: reviewer.id,
      reason: "Synthetic embedded-segment quarantine.", lockLevel: "workflow"
    });
    const afterEvents = await ledger.readAll();
    const current = await mountedModelInputRestriction({ events: afterEvents, evidenceIds: ["ev_packet"], derivativeRoot, cache });

    expect(current.withheldEvidenceIds).toEqual(new Set());
    expect(current.isWithheldPassage(packetPassages[0]!)).toBe(true);
    expect(current.isWithheldPassage(packetPassages[1]!)).toBe(true);
    expect(current.isWithheldPassage(packetPassages[2]!)).toBe(false);
    expect(hasNewModelInputRestrictionConflict(prepared, current, ["ev_packet"], [packetPassages[2]!])).toBe(true);
  });

  it("does not withhold unrelated evidence sharing short boilerplate under the 40-char floor, while still catching short whole-doc copies", async () => {
    const ledger = new InMemoryEventLedger();
    const derivativeRoot = mkdtempSync(join(tmpdir(), "cestus-model-input-restriction-"));
    const store = new FileBlobStore(derivativeRoot);
    const boilerplate = "Page 1 of 5";
    expect(boilerplate.length).toBeLessThan(modelInputSegmentMinNormalizedLength);
    const shortSecret = "Synthetic pin ALPHA-42";
    expect(shortSecret.length).toBeLessThan(modelInputSegmentMinNormalizedLength);

    await ingest(ledger, "ev_restricted_with_header", hashOf("restricted-with-header"));
    await extractPassages(ledger, store, "ev_restricted_with_header", hashOf("restricted-with-header"), [
      boilerplate,
      syntheticSegment(1, "RESTRICTED")
    ]);
    await ingest(ledger, "ev_unrelated_with_header", hashOf("unrelated-with-header"));
    await extractPassages(ledger, store, "ev_unrelated_with_header", hashOf("unrelated-with-header"), [
      boilerplate,
      syntheticSegment(1, "UNRELATED")
    ]);
    await ingest(ledger, "ev_short_restricted", hashOf("short-restricted"));
    await extractPassages(ledger, store, "ev_short_restricted", hashOf("short-restricted"), [shortSecret]);
    await ingest(ledger, "ev_short_copy", hashOf("short-copy"));
    await extractPassages(ledger, store, "ev_short_copy", hashOf("short-copy"), ["  Synthetic   pin\nALPHA-42  "]);

    const governance = new GovernanceService({ ledger, actor: reviewer });
    await governance.quarantineEvidence({
      evidenceId: "ev_restricted_with_header", quarantineId: "quarantine_header", quarantinedBy: reviewer.id,
      reason: "Synthetic quarantine.", lockLevel: "workflow"
    });
    await governance.quarantineEvidence({
      evidenceId: "ev_short_restricted", quarantineId: "quarantine_short", quarantinedBy: reviewer.id,
      reason: "Synthetic short file quarantine.", lockLevel: "workflow"
    });

    const revalidate = vi.fn(async () => {});
    const cache = createMountedModelInputRestrictionCache();
    const events = await ledger.readAll();
    const restriction = await mountedModelInputRestriction({
      events, evidenceIds: ["ev_unrelated_with_header", "ev_short_copy"], derivativeRoot, revalidate, cache
    });

    expect(restriction.withheldEvidenceIds).toEqual(new Set(["ev_short_copy"]));
    expect(restriction.isWithheldPassage(boilerplate)).toBe(false);
    expect(restriction.isWithheldPassage("Synthetic   pin\tALPHA-42")).toBe(true);
    const firstCalls = revalidate.mock.calls.length;
    await mountedModelInputRestriction({
      events, evidenceIds: ["ev_unrelated_with_header", "ev_short_copy"], derivativeRoot, revalidate, cache
    });
    expect(revalidate.mock.calls.length).toBe(firstCalls + 1);
  });
});
