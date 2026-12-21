import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import { extractionMediaType, localExtractorIdentity } from "../../ontology/src/extraction-contracts.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { textContentHash } from "../../ontology/src/model-input-restriction.js";
import { mountedModelInputWithheldEvidence } from "../src/mounted-model-input-restriction.js";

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
});
