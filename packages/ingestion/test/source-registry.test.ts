import { describe, expect, it } from "vitest";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import { projectIngestionProducers } from "../../ontology/src/ingestion-producer.js";
import { InMemoryHelixGraphTransport } from "../../helix-contrib/src/index.js";
import { planHelixReplayFromLedger, rebuildHelixFromLedger, syncLedgerToHelix } from "../../ontology/src/helix-adapter.js";
import { IngestionSourceRegistry } from "../src/source-registry.js";

const actor = { id: "actor_investigator", kind: "human" as const, label: "Investigator" };

describe("IngestionSourceRegistry", () => {
  it("records one guarded human decision for legacy production links and replays it into Helix", async () => {
    const ledger = new InMemoryEventLedger();
    const registry = new IngestionSourceRegistry({ ledger, actor });
    const sourceCollectionId = "src_legacy";
    const producer = { agencyId: "agency_osceola", name: "Osceola County" };
    const registered = await registry.registerLocalSource({
      sourceCollectionId, label: "Old label", rootUri: "file:///mnt/source", workspaceUri: "file:///mnt/workspace"
    });
    const contentHash = `sha256:${"a".repeat(64)}`;
    await ledger.append({
      type: "evidence.ingested", version: 1, streamId: "evidence_ev_old", context: registered.context,
      payload: { evidenceId: "ev_old", contentHash, mediaType: "text/plain", sizeBytes: 10, source: { kind: "file", label: "Original" } }
    });
    const link = await ledger.append({
      type: "ingestion.evidence.linked", version: 1, streamId: "ingestion_evidence_link_src_legacy_scan_old_imp_old",
      context: registered.context, payload: { sourceCollectionId, importBatchId: "imp_old", evidenceId: "ev_old", contentHash, occurrenceIds: ["occ_old"] }
    });
    const before = await ledger.readAll();
    const helix = { databaseName: "ws_producer_attribution", transport: new InMemoryHelixGraphTransport() };
    await syncLedgerToHelix({ ...helix, events: before });
    expect(projectIngestionProducers(before).byLink.size).toBe(0);
    const request = { decisionId: "decision_old_producer", rationale: "Matched production invoice", assignments: [{ sourceCollectionId, producer }] };
    const preview = await registry.attributeProducers(request, { dryRun: true });
    expect(preview).toMatchObject({ revision: 3, eventIds: [], assignments: [{ sourceCollectionId, historicalLinks: 1, status: "pending" }] });
    expect(await ledger.readAll()).toEqual(before);
    const committed = await registry.attributeProducers(request);
    const after = await ledger.readAll();
    expect(after.slice(0, 3)).toEqual(before);
    expect(after.at(-1)).toMatchObject({ type: "ingestion.source.producer.attributed", context: { actor, causationId: registered.id }, payload: { producer, decisionId: request.decisionId } });
    expect((await registry.attributeProducers(request)).eventIds).toEqual(committed.eventIds);
    expect(await ledger.readAll()).toEqual(after);
    await expect(registry.attributeProducers({ ...request, rationale: "Changed explanation" })).rejects.toThrow(/different content/);
    await expect(registry.attributeProducers({ ...request, decisionId: "decision_change", assignments: [{ sourceCollectionId, producer: { ...producer, agencyId: "agency_other" } }] })).rejects.toThrow(/already has/);
    await expect(new IngestionSourceRegistry({ ledger, actor: { ...actor, kind: "agent" } }).attributeProducers(request)).rejects.toThrow(/human/);
    const projection = projectIngestionProducers(after);
    expect(projection.byLink.get(link.id)).toEqual(producer);
    const replay = await planHelixReplayFromLedger({ ...helix, events: after });
    expect(replay.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Agency", provenance: expect.objectContaining({ authorityId: after.at(-1)?.id }) }),
      expect.objectContaining({ label: "EvidenceProducer", stableKey: `evidence-producer:${link.id}`, properties: expect.objectContaining({ producerAgencyId: producer.agencyId }) }),
      expect.objectContaining({ edgeLabel: "PRODUCED", from: { label: "Agency", stableKey: `agency:${producer.agencyId}` } })
    ]));
    await expect(syncLedgerToHelix({ ...helix, events: after })).rejects.toThrow(/explicit ledger rebuild/);
    const rebuilt = await rebuildHelixFromLedger({ ...helix, events: after });
    expect(rebuilt.ledgerEventCount).toBe(4);
    expect((await rebuildHelixFromLedger({ ...helix, events: await ledger.readAll() })).fingerprint).toEqual(rebuilt.fingerprint);
  });
  it("registers a read-only local source collection", async () => {
    const ledger = new InMemoryEventLedger();
    const registry = new IngestionSourceRegistry({ ledger, actor });

    const event = await registry.registerLocalSource({
      sourceCollectionId: "src_drive_001",
      label: "External investigation archive",
      rootUri: "file:///mnt/source",
      workspaceUri: "file:///mnt/cestus-workspace"
    });

    expect(event.type).toBe("ingestion.source.registered");
    expect(event.payload.mode).toBe("read-only");
    expect(event.payload.adapter).toEqual({ name: "local-filesystem", version: "0.1.0" });
    expect(await ledger.readStream("ingestion_source_src_drive_001")).toHaveLength(1);
  });

  it("rejects duplicate source collection registration before appending", async () => {
    const ledger = new InMemoryEventLedger();
    const registry = new IngestionSourceRegistry({ ledger, actor });
    const input = {
      sourceCollectionId: "src_drive_001",
      label: "External investigation archive",
      rootUri: "file:///mnt/source",
      workspaceUri: "file:///mnt/cestus-workspace"
    };

    await registry.registerLocalSource(input);

    await expect(registry.registerLocalSource(input)).rejects.toThrow(
      "Source collection src_drive_001 is already registered"
    );
    expect(await ledger.readStream("ingestion_source_src_drive_001")).toHaveLength(1);
  });

  it("appends ingestion.source.label.updated at next sequence without rewriting registration", async () => {
    const ledger = new InMemoryEventLedger();
    const registry = new IngestionSourceRegistry({ ledger, actor });

    const registered = await registry.registerLocalSource({
      sourceCollectionId: "src_osceola_county",
      label: "Osceola County",
      rootUri: "file:///mnt/osceola",
      workspaceUri: "file:///mnt/cestus-workspace"
    });

    const updated = await registry.updateSourceLabel({
      sourceCollectionId: "src_osceola_county",
      label: "Osceola County Sheriff's Office",
      rationale: "Correct agency name from county shorthand"
    });

    expect(updated.type).toBe("ingestion.source.label.updated");
    expect(updated.sequence).toBe(2);
    expect(updated.streamId).toBe("ingestion_source_src_osceola_county");
    expect(updated.context.causationId).toBe(registered.id);
    expect(updated.payload).toEqual({
      sourceCollectionId: "src_osceola_county",
      label: "Osceola County Sheriff's Office",
      previousLabel: "Osceola County",
      rationale: "Correct agency name from county shorthand",
      actor
    });

    const updatedAgain = await registry.updateSourceLabel({
      sourceCollectionId: "src_osceola_county",
      label: "Osceola County Sheriff's Office (FL)"
    });
    expect(updatedAgain.sequence).toBe(3);
    expect(updatedAgain.context.causationId).toBe(updated.id);
    expect(updatedAgain.payload.previousLabel).toBe("Osceola County Sheriff's Office");
    expect(updatedAgain.payload.rationale).toBeUndefined();

    const stream = await ledger.readStream("ingestion_source_src_osceola_county");
    expect(stream).toHaveLength(3);
    expect(stream[0]).toEqual(registered);
  });

  it("refuses label updates for unregistered sources or unchanged labels", async () => {
    const ledger = new InMemoryEventLedger();
    const registry = new IngestionSourceRegistry({ ledger, actor });

    await expect(
      registry.updateSourceLabel({
        sourceCollectionId: "src_missing",
        label: "Missing Agency"
      })
    ).rejects.toThrow("Source collection src_missing is not registered");

    await registry.registerLocalSource({
      sourceCollectionId: "src_osceola_county",
      label: "Osceola County Sheriff's Office",
      rootUri: "file:///mnt/osceola",
      workspaceUri: "file:///mnt/cestus-workspace"
    });

    await expect(
      registry.updateSourceLabel({
        sourceCollectionId: "src_osceola_county",
        label: "Osceola County Sheriff's Office"
      })
    ).rejects.toThrow("already has that label");
    expect(await ledger.readStream("ingestion_source_src_osceola_county")).toHaveLength(1);
  });

  it("projects byLink producer attribution when collection registration carries producer and evidence link omits optional producer", async () => {
    const ledger = new InMemoryEventLedger();
    const registry = new IngestionSourceRegistry({ ledger, actor });
    const producer = { agencyId: "agency_lake_county_sheriff", name: "Lake County Sheriff" };
    await registry.registerLocalSource({
      sourceCollectionId: "src_lake_county",
      label: "Lake County Sheriff",
      rootUri: "file:///mnt/lake",
      workspaceUri: "file:///mnt/cestus-workspace",
      producer
    });
    const link = await ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: "ingestion_batch_imp_lake_01",
      context: { actor, occurredAt: "2026-06-15T12:00:00.000Z", correlationId: "corr_lake_01", coreVersion: "0.1.0", packVersions: { core: "0.1.0", ingestion: "0.1.0" } },
      payload: {
        sourceCollectionId: "src_lake_county",
        importBatchId: "imp_lake_01",
        evidenceId: "ev_lake_01",
        contentHash: `sha256:${"a".repeat(64)}`,
        occurrenceIds: ["occ_lake_01"]
      }
    });

    const events = await ledger.readAll();
    const projection = projectIngestionProducers(events);
    expect(projection.byCollection.get("src_lake_county")).toEqual(producer);
    expect(projection.byLink.get(link.id)).toEqual(producer);

    const outOfOrderProjection = projectIngestionProducers([...events].reverse());
    expect(outOfOrderProjection.byLink.get(link.id)).toEqual(producer);
  });
});
