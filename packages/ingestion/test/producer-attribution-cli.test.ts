import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { runIngestionCli } from "../src/cli-runner.js";
import { runProducerAttributionCli } from "../src/producer-attribution-cli.js";
import { IngestionSourceRegistry } from "../src/source-registry.js";

it("waits for backpressured stdout before returning the producer CLI exit code", async () => {
  let flush: (() => void) | undefined;
  let delivered = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string, callback?: () => void) => {
    flush = () => {
      delivered = chunk;
      callback?.();
    };
    return false;
  }) as typeof process.stdout.write);
  let exitCode: number | undefined;
  const finished = runIngestionCli(["ingest", "attribute-producer"]).then(code => { exitCode = code; });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(flush).toBeDefined();
    expect(exitCode).toBeUndefined();
  } finally {
    flush?.();
    write.mockRestore();
    await finished;
  }
  expect(exitCode).toBe(1);
  expect(JSON.parse(delivered)).toMatchObject({ ok: false, error: { code: "INGESTION_PRODUCER_ATTRIBUTION_REFUSED" } });
});

it("previews, applies, and replays one guarded SQLite producer decision without a Helix connection", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "producer-attribution-"));
  try {
    createPortableWorkspace({ rootDir, workspaceId: "ws_attribution", label: "Attribution", createdBy: "test",
      createdAt: "2026-01-01T00:00:00.000Z" });
    const ledgerPath = join(rootDir, "ledger", "ontology.sqlite");
    const ledger = new SQLiteEventLedger(ledgerPath);
    const actor = { id: "actor_operator", kind: "human" as const, label: "Operator" };
    try {
      const registry = new IngestionSourceRegistry({ ledger, actor });
      for (const sourceCollectionId of ["src_a", "src_b"]) {
        await registry.registerLocalSource({ sourceCollectionId, label: sourceCollectionId, rootUri: "file:///source",
          workspaceUri: "file:///workspace" });
      }
    } finally {
      ledger.close();
    }
    const producer = { agencyId: "agency_canonical", name: "Canonical Agency" };
    const base = ["--workspace", rootDir, "--workspace-id", "ws_attribution", "--actor-id", actor.id, "--actor-label", actor.label,
      "--decision-id", "decision_operator", "--rationale", "Matched official production", "--assignments"];
    const assignments = ["src_b", "src_a"].map(sourceCollectionId => ({ sourceCollectionId, producer }));
    const args = [...base, JSON.stringify(assignments)];
    await expect(runProducerAttributionCli([...args, "--dry-run"])).resolves.toMatchObject({ revision: 2, revisionAfter: 2, eventIds: [] });
    await expect(runProducerAttributionCli([...base, JSON.stringify([...assignments, { sourceCollectionId: "src_missing", producer }]),
      "--apply", "--expected-revision", "2"])).rejects.toThrow(/not registered/);
    await expect(runProducerAttributionCli([...args, "--apply", "--expected-revision", "1"])).rejects.toThrow(/revision changed/);
    const applied = await runProducerAttributionCli([...args, "--apply", "--expected-revision", "2"]);
    expect(applied).toMatchObject({ revision: 2, revisionAfter: 4, helixRebuildRequired: true });
    expect(applied.eventIds).toHaveLength(2);
    const competing = [...args];
    competing[competing.indexOf("--decision-id") + 1] = "decision_other_operator";
    await expect(runProducerAttributionCli([...competing, "--apply", "--expected-revision", "2"]))
      .rejects.toThrow(/revision changed/);
    await expect(runProducerAttributionCli([...competing, "--dry-run"]))
      .resolves.toMatchObject({ revision: 4, eventIds: [], helixRebuildRequired: true });
    await expect(runProducerAttributionCli([...competing, "--apply", "--expected-revision", "4"]))
      .resolves.toMatchObject({ revision: 4, revisionAfter: 4, eventIds: [], helixRebuildRequired: true });
    await expect(runProducerAttributionCli([...base, JSON.stringify(assignments.toReversed()), "--apply", "--expected-revision", "2"]))
      .resolves.toMatchObject({ revision: 4, revisionAfter: 4, eventIds: applied.eventIds });
    const reopened = new SQLiteEventLedger(ledgerPath, { readOnly: true });
    try {
      expect((await reopened.readAll()).slice(2).map(event => [event.id, event.context.actor])).toEqual(
        applied.eventIds.map(id => [id, actor]));
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

it("keeps producer receipts separate from ontology decisions with the same ID", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "producer-receipt-"));
  try {
    const ledger = new SQLiteEventLedger(join(rootDir, "ledger.sqlite"));
    try {
      const actor = { id: "actor_operator", kind: "human" as const, label: "Operator" };
      const registry = new IngestionSourceRegistry({ ledger, actor });
      const sourceCollectionId = "src_legacy";
      const registered = await registry.registerLocalSource({
        sourceCollectionId, label: "Legacy collection", rootUri: "file:///source", workspaceUri: "file:///workspace"
      });
      const decisionId = "shared_decision";
      const ontologyEvents = [{
        type: "evidence.ingested" as const, version: 1 as const, streamId: "evidence_ev_example", context: registered.context,
        payload: { evidenceId: "ev_example", contentHash: `sha256:${"a".repeat(64)}`, sizeBytes: 1,
          mediaType: "text/plain", source: { kind: "file" as const, label: "Example" } }
      }];
      const ontologyDecision = await ledger.appendBatch(ontologyEvents, { decisionId, expectedGlobalEventCount: 1 });
      const request = { decisionId, rationale: "Verified source", assignments: [
        { sourceCollectionId, producer: { agencyId: "agency_example", name: "Example Agency" } }
      ] };
      await expect(registry.attributeProducers(request, { dryRun: true })).resolves.toMatchObject({ revision: 2, eventIds: [] });
      const attributed = await registry.attributeProducers(request, { expectedRevision: 2 });
      expect(attributed).toMatchObject({ decisionId, revisionAfter: 3 });
      expect(attributed.eventIds).not.toContain(ontologyDecision[0]!.id);
      await expect(registry.attributeProducers(request)).resolves.toMatchObject({ eventIds: attributed.eventIds });
      await expect(ledger.appendBatch(ontologyEvents, { decisionId, expectedGlobalEventCount: 1 })).resolves.toEqual(ontologyDecision);
    } finally {
      ledger.close();
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
