import type { ContentHash, HelixReadClient } from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { KnowledgeEvent } from "../../ontology/src/contracts.js";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import { restrictedExportTags } from "../../ontology/src/governance-policy.js";
import { findCrossAgencyBridges, findInvestigativeGaps, type InvestigativeReadScope } from "../../ontology/src/helix-investigation.js";
import { ledgerWatermarkFromEvents } from "../../ontology/src/helix-watermark.js";
import type { LocalRuntimeHandle } from "./runtime-factory.js";

export interface MountedSpecialistGraph {
  readonly client: HelixReadClient;
  readonly databaseName?: string | undefined;
}

export interface SpecialistGraphFindingSummary {
  readonly narrative: string;
  readonly sourceEventIds: readonly string[];
  readonly missingGroundedDate: boolean;
}

export interface MountedSpecialistGraphContext {
  readonly findings: ReadonlyMap<string, SpecialistGraphFindingSummary>;
  readonly assertCurrent: (events: readonly KnowledgeEvent[]) => void;
}

export async function readMountedSpecialistGraph(input: {
  readonly graph: MountedSpecialistGraph;
  readonly handle: Pick<LocalRuntimeHandle, "ledger"> & {
    readonly mountedWorkspace?: {
      readonly workspaceId: string;
      readonly paths: { readonly derivativeRoot: string };
    };
  };
  readonly evidence: readonly { evidenceId: string; contentHash: ContentHash }[];
  readonly revalidate: () => Promise<void>;
  readonly readSourceArtifact: (contentHash: ContentHash) => Promise<Buffer>;
  readonly exportableOnly: boolean;
  readonly planner: boolean;
}): Promise<MountedSpecialistGraphContext> {
  const workspace = input.handle.mountedWorkspace;
  if (!workspace) throw new Error("Specialist graph requires a mounted workspace.");
  const events = await input.handle.ledger.readAll();
  const source = ledgerWatermarkFromEvents(events);
  const assertCurrent = (current: readonly KnowledgeEvent[]) => {
    const prefix = ledgerWatermarkFromEvents(current.slice(0, source.revision));
    if (prefix.revision !== source.revision || prefix.logDigest !== source.logDigest ||
        current.slice(source.revision).some(event => !event.type.startsWith("agent."))) {
      throw new Error("Specialist graph source revision changed.");
    }
  };
  const eligible = (snapshot: readonly KnowledgeEvent[]) => {
    const governance = buildGovernanceProjection(snapshot);
    return input.evidence.filter(({ evidenceId }) => {
      const state = governance.evidenceGovernance.get(evidenceId);
      if (state?.tombstoned || state?.quarantined ||
          snapshot.some(event => event.type === "evidence.redaction.applied" && event.payload.evidenceId === evidenceId) ||
          state?.currentTags.get("credential_risk")?.status === "active") return false;
      if (!input.exportableOnly) return true;
      const tag = state?.currentTags.get("public_safe");
      return tag?.status === "active" && tag.source === "human" &&
        snapshot.some(event => event.id === tag.eventId && event.type === "evidence.governance.reviewed") &&
        !restrictedExportTags.some(tag => state?.currentTags.get(tag)?.status === "active");
    }).map(({ evidenceId }) => evidenceId);
  };
  const evidenceIds = eligible(events);
  if (evidenceIds.length > 100) throw new Error("Specialist graph evidence scope exceeds its bound.");
  const scope: InvestigativeReadScope = {
    client: input.graph.client,
    databaseName: input.graph.databaseName ?? workspace.workspaceId,
    workspaceId: workspace.workspaceId,
    readEvents: () => input.handle.ledger.readAll(),
    blobStore: { get: input.readSourceArtifact },
    derivativeStore: { async get(contentHash) {
      await input.revalidate();
      const bytes = await new FileBlobStore(workspace.paths.derivativeRoot).get(contentHash);
      await input.revalidate();
      return bytes;
    } },
    evidenceIds,
    allowAgentLedgerTail: true,
    authorizeLocalRead: async current => {
      await input.revalidate();
      if (current.length !== events.length || current.at(-1)?.id !== events.at(-1)?.id)
        throw new Error("Specialist graph source revision changed.");
    }
  };
  const [bridges, gaps] = await Promise.all([
    findCrossAgencyBridges(scope, { kinds: ["person", "organization", "facility", "contract", "date"], limit: 8 }),
    input.planner ? findInvestigativeGaps(scope, { kind: "missing-grounded-date", limit: 8 }) : undefined
  ]);
  const selected = new Map(input.evidence.map(binding => [binding.evidenceId, binding.contentHash]));
  const findings = new Map<string, { messages: Set<string>; sourceEventIds: Set<string>; missingGroundedDate: boolean }>();
  const record = (evidenceId: string, contentHash: ContentHash, finding: string, sourceEventIds: readonly string[], missingGroundedDate = false) => {
    if (!evidenceIds.includes(evidenceId) || selected.get(evidenceId) !== contentHash)
      throw new Error("Specialist graph result is outside its exact evidence scope.");
    const values = findings.get(evidenceId) ?? { messages: new Set<string>(), sourceEventIds: new Set<string>(), missingGroundedDate: false };
    values.messages.add(finding);
    for (const id of sourceEventIds) values.sourceEventIds.add(id);
    values.missingGroundedDate ||= missingGroundedDate;
    findings.set(evidenceId, values);
  };
  for (const hit of bridges.hits) {
    const sources = hit.sources.filter(item => item.reviewState === "accepted");
    if (new Set(sources.map(item => item.agencyId)).size < 2) continue;
    const sourceEventIds = sources.flatMap(source => source.sourceEventIds);
    for (const source of sources) {
      record(source.evidenceId, source.contentHash, hit.kind === "date"
        ? "A grounded date is shared across producing agencies."
        : `An accepted ${hit.kind} value is shared across producing agencies; this does not establish identity.`, sourceEventIds);
    }
  }
  for (const gap of gaps?.gaps ?? []) {
    await scope.blobStore.get(gap.contentHash);
    record(gap.evidenceId, gap.contentHash, "The graph has no grounded date for this document; review the source before drawing conclusions.", [gap.sourceEventId], true);
  }
  await scope.authorizeLocalRead(await scope.readEvents());
  return { assertCurrent, findings: new Map([...findings].map(([id, finding]) => [id, Object.freeze({
    narrative: [...finding.messages].sort().join(" "),
    sourceEventIds: Object.freeze([...finding.sourceEventIds].sort()),
    missingGroundedDate: finding.missingGroundedDate
  })])) };
}
