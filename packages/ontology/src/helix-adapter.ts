import {
  AppendOnlyHelixWriter,
  HELIX_MAX_FILTER_POINT_READS,
  HelixAppendOnlyError,
  WATERMARK_NODE_LABEL,
  extractElementProvenance,
  f32ArraysEqual,
  helixNodeLookupKey,
  latestStoredWatermark,
  prepareTextSpanNode,
  provenanceRecordsEqual,
  sha256ContentHash,
  type ContentHash,
  type HelixEdgeKeySelector,
  type HelixGraphTransport,
  type HelixPropertyFilter,
  type NodeTextIndexSpec,
  type NodeVectorIndexSpec,
  type RebuildFingerprint,
  type RebuildOptions,
  type ReplayLogEntry,
  type ScalarPropertyValue,
  type StoredHelixEdge,
  type StoredHelixNode,
  type WatermarkRecordInput
} from "../../helix-contrib/src/index.js";
import {
  validateKnowledgeEvent,
  type KnowledgeEvent,
  type KnowledgeEventOf
} from "./contracts.js";
import type { EventLedger, LedgerTail } from "./event-ledger.js";
import { containsCredentialShapedEvidenceText } from "./credential-text.js";
import { evaluateEvidenceProposalEligibility } from "./evidence-service.js";
import {
  extractionArtifactSchema,
  extractionMediaType,
  type ExtractionArtifact
} from "./extraction-contracts.js";
import { buildGovernanceProjection } from "./governance-projection.js";
import { buildGraphProjection } from "./graph-projection.js";
import {
  HELIX_IDENTIFIER_HUBS_VERSION,
  dateFieldGroupForLabel,
  entityTypeToHubKind,
  extractIdentifierHubsFromTableCells,
  extractIdentifierHubsFromText,
  extractStructuredMetricsFromTableCells,
  hubKindForPredicate,
  identifierHubLabel,
  identifierHubStableKey,
  investigativeBridgeLabel,
  investigativeProjectionKey,
  investigativeProjectionLabel,
  linkedToHubEdgeLabel,
  normalizeIdentifierHubValue,
  normalizeMetricUnit,
  quantitativeFieldGroupForLabel
} from "./helix-bridge.js";
import {
  HELIX_STRUCTURED_PROPERTIES_VERSION,
  HubReplayCollector,
  applyVersion2KnowledgeProjection,
  canonicalIsoDate,
  canonicalNumericAmount,
  helixPassageStableKey,
  passageBlindspotKind
} from "./helix-knowledge-replay.js";
import { readHelixKnowledgePrefix } from "./helix-knowledge-tail.js";
import {
  CESTUS_EQUALITY_INDEXES,
  CESTUS_HELIX_ALLOWLIST,
  CESTUS_PASSAGE_VECTOR_PROPERTY,
  CESTUS_RANGE_INDEXES,
  cestusPassageVectorIndexSpec,
  helixEntityLabel,
  helixEntityLabels
} from "./helix-schema.js";
import {
  mergeTabularRowCellsLossless,
  tabularRowChunkGroupKey
} from "./knowledge-table.js";
import {
  computePassageEmbeddingCacheKey,
  embedBatchValidated,
  validateEmbeddingProviderIdentity,
  type ContentAddressedEmbeddingCache,
  type LocalEmbeddingProvider
} from "./helix-embeddings.js";
import {
  isWithheldModelInputDocumentText,
  isWithheldModelInputPassageText,
  modelInputRestrictedEvidenceIds,
  modelInputSegmentHashesForText,
  normalizedTextContentHash,
  textContentHash
} from "./model-input-restriction.js";
import { acquireWorkspaceHelixWriteLock } from "./helix-workspace-lock.js";
import { projectIngestionProducers } from "./ingestion-producer.js";
import {
  assertHelixWatermarkCurrent,
  ledgerLogDigest,
  ledgerWatermarkFromEvents
} from "./helix-watermark.js";
import {
  buildOntologyWorkspaceReadDto,
  type OntologyAssertionReadDto,
  type OntologyDocumentReadDto,
  type OntologyEntityReadDto,
  type OntologyPackVersionDto,
  type OntologyPassageReadDto,
  type OntologyRelationshipReadDto,
  type OntologyWorkspaceReadDto
} from "./ontology-workspace-read.js";

export interface ReadOnlyBlobStore {
  get(contentHash: ContentHash): Promise<Buffer>;
}

export const CESTUS_PASSAGE_TEXT_INDEX: NodeTextIndexSpec = Object.freeze({
  label: "Passage",
  property: "text",
  tenantProperty: "_db"
});

const EVIDENCE_DERIVED_NODE_LABELS = Object.freeze([
  "Document",
  "ExtractionRecord",
  "Passage",
  "EvidenceProducer",
  "Mention",
  "Assertion",
  investigativeBridgeLabel,
  "Date",
  "Occurrence",
  "Hypothesis"
] as const);

export { CESTUS_HELIX_ALLOWLIST } from "./helix-schema.js";

export class HelixUnavailableError extends Error {
  readonly code = "HELIX_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "HelixUnavailableError";
  }
}

export { HelixProjectionLagError } from "./helix-watermark.js";

export interface HelixDocumentSummary {
  readonly evidenceId: string;
  readonly contentHash: ContentHash;
  readonly mediaType: string;
  readonly extractionStatus: "extracted" | "partial" | "unextracted" | "parse-failed";
  readonly unextracted: boolean;
  readonly passageCount: number;
  readonly authorityEventId: string;
  readonly sourceCollectionId?: string;
  readonly agencyName?: string;
  readonly importBatchId?: string;
  readonly parseFailureMessage?: string;
}

export interface HelixReplayPlan {
  readonly entries: readonly ReplayLogEntry[];
  readonly watermark: WatermarkRecordInput;
  readonly ledgerEventCount: number;
  readonly lastEventId: string | null;
  readonly documents: readonly HelixDocumentSummary[];
  readonly hiddenEvidenceIds: readonly string[];
}

export interface HelixSyncResult {
  readonly databaseName: string;
  readonly endpoint: string;
  readonly ledgerEventCount: number;
  readonly lastEventId: string | null;
  readonly nodesInserted: number;
  readonly nodesSuperseded: number;
  readonly edgesInserted: number;
  readonly documents: readonly HelixDocumentSummary[];
}

export interface HelixRebuildResult {
  readonly databaseName: string;
  readonly endpoint: string;
  readonly ledgerEventCount: number;
  readonly lastEventId: string | null;
  readonly fingerprint: RebuildFingerprint;
  readonly documents: readonly HelixDocumentSummary[];
  readonly hiddenEvidenceIds: readonly string[];
  readonly embeddingModelId?: string;
  readonly embeddingDimensions?: number;
  readonly embeddingMaxInputChars?: number;
}

export interface PlanHelixReplayInput {
  readonly events: readonly unknown[];
  readonly databaseName: string;
  readonly blobStore?: ReadOnlyBlobStore;
  readonly derivativeStore?: ReadOnlyBlobStore;
  readonly embeddingProvider?: LocalEmbeddingProvider;
  readonly embeddingCache?: ContentAddressedEmbeddingCache;
}

interface HelixWriteTarget {
  readonly transport: HelixGraphTransport;
  readonly databaseName: string;
}

export interface HelixReplayInput extends PlanHelixReplayInput, HelixWriteTarget {
  readonly incrementalOnly?: boolean;
}

export type SyncHelixInput = (HelixReplayInput | (Omit<HelixReplayInput, "events"> & { readonly ledger: EventLedger })) &
  { readonly projectionRoot?: string };

export const DEFAULT_ONTOLOGY_WORKSPACE_PAGE_SIZE = HELIX_MAX_FILTER_POINT_READS;
export const DEFAULT_ONTOLOGY_WORKSPACE_MAX_PASSAGES = 2_000;
const MAX_DOCUMENT_PASSAGE_PAGE_SIZE = 1_000;

export interface ReadOntologyFromHelixInput {
  readonly transport: HelixGraphTransport;
  readonly databaseName: string;
  readonly ledger: EventLedger;
  readonly includePassages?: boolean;
  readonly passagePageSize?: number;
  readonly maxPassages?: number;
  readonly maxPassagesPerDocument?: number;
}

export interface ReadDocumentPassagesFromHelixInput {
  readonly transport: HelixGraphTransport;
  readonly databaseName: string;
  readonly ledger: EventLedger;
  readonly evidenceId: string;
  readonly extractionId?: string;
  readonly afterStableKey?: string;
  readonly limit?: number;
}

export interface OntologyDocumentPassagePageDto {
  readonly evidenceId: string;
  readonly extractionId?: string;
  readonly passages: readonly OntologyPassageReadDto[];
  readonly truncated: boolean;
  readonly nextCursor?: string;
}

export function createCestusHelixWriter(
  transport: HelixGraphTransport,
  databaseName: string,
  options?: { readonly vectorIndexes?: readonly NodeVectorIndexSpec[] }
): AppendOnlyHelixWriter {
  return new AppendOnlyHelixWriter({
    transport,
    databaseName,
    allowlist: CESTUS_HELIX_ALLOWLIST,
    textIndexes: [CESTUS_PASSAGE_TEXT_INDEX],
    equalityIndexes: CESTUS_EQUALITY_INDEXES,
    rangeIndexes: CESTUS_RANGE_INDEXES,
    ...(options?.vectorIndexes === undefined ? {} : { vectorIndexes: options.vectorIndexes })
  });
}

export function computeLedgerLogDigest(events: readonly KnowledgeEvent[]): ContentHash {
  return ledgerLogDigest(events);
}

export async function assertHelixProjectionVersion(writer: AppendOnlyHelixWriter, revision: number): Promise<void> {
  if (revision > 0) {
    const marker = await writer.findNodeByStableKey(investigativeProjectionLabel, investigativeProjectionKey);
    if (marker === undefined || marker.properties.identifierHubsVersion !== HELIX_IDENTIFIER_HUBS_VERSION) {
      throw new HelixAppendOnlyError("Helix investigative projection schema requires an explicit ledger rebuild.");
    }
  }
}

export async function planHelixReplayFromLedger(
  input: PlanHelixReplayInput,
  checkpoint?: {
    readonly revision: number;
    readonly extractions: ReadonlyMap<string, StoredHelixNode>;
    readonly verifyOriginals: boolean;
    readonly scoped?: boolean;
    readonly ordinals?: ReadonlyMap<string, number>;
    readonly checkpointLag?: boolean;
    readonly extraRestrictionEvents?: readonly KnowledgeEvent[];
  }
): Promise<HelixReplayPlan> {
  const events: KnowledgeEvent[] = [];
  for (const candidate of input.events) {
    const parsed = validateKnowledgeEvent(candidate);
    if (!parsed.success) {
      throw new Error("Stored knowledge event failed contract validation during Helix replay planning.");
    }
    events.push(parsed.data);
  }

  const governance = buildGovernanceProjection(events);
  const hiddenEvidenceIds = new Set<string>();
  const hubExcludedEvidenceIds = new Set<string>();
  for (const [evidenceId, state] of governance.evidenceGovernance.entries()) {
    if (state.tombstoned || state.quarantined) {
      hiddenEvidenceIds.add(evidenceId);
      hubExcludedEvidenceIds.add(evidenceId);
    }
    if (state.currentTags.get("credential_risk")?.status === "active") {
      hubExcludedEvidenceIds.add(evidenceId);
    }
  }

  const importApprovalByBatchKey = new Map<string, KnowledgeEventOf<"ingestion.import.approved">>();
  const firstLinkByBatchKey = new Map<string, KnowledgeEventOf<"ingestion.evidence.linked">>();
  const linksByEvidenceId = new Map<string, KnowledgeEventOf<"ingestion.evidence.linked">[]>();
  const { agencies, byLink } = projectIngestionProducers(events);
  const ingestedByEvidenceId = new Map<string, KnowledgeEventOf<"evidence.ingested">>();
  const jobTerminalById = new Map<string, {
    readonly ordinal: number;
    readonly event: KnowledgeEventOf<"ingestion.parse.completed"> | KnowledgeEventOf<"ingestion.parse.failed">;
  }>();
  const failuresByEvidenceId = new Map<string, { readonly ordinal: number; readonly event: KnowledgeEventOf<"ingestion.parse.failed"> }[]>();
  const jobIdsByEvidenceId = new Map<string, string[]>();

  for (const [index, event] of events.entries()) {
    const ordinal = checkpoint?.ordinals?.get(event.id) ?? index;
    if (event.type === "ingestion.import.approved") {
      const batchKey = `${event.payload.sourceCollectionId}\u0000${event.payload.importBatchId}`;
      if (!importApprovalByBatchKey.has(batchKey)) {
        importApprovalByBatchKey.set(batchKey, event);
      }
    } else if (event.type === "ingestion.evidence.linked") {
      const links = linksByEvidenceId.get(event.payload.evidenceId) ?? [];
      links.push(event);
      linksByEvidenceId.set(event.payload.evidenceId, links);
      const batchKey = `${event.payload.sourceCollectionId}\u0000${event.payload.importBatchId}`;
      if (!firstLinkByBatchKey.has(batchKey)) {
        firstLinkByBatchKey.set(batchKey, event);
      }
    } else if (event.type === "evidence.ingested") {
      ingestedByEvidenceId.set(event.payload.evidenceId, event);
      if (event.payload.derivation && !evaluateEvidenceProposalEligibility(events, event.payload.evidenceId).selectable) {
        hiddenEvidenceIds.add(event.payload.evidenceId);
        hubExcludedEvidenceIds.add(event.payload.evidenceId);
      }
    } else if (event.type === "ingestion.parse.completed" || event.type === "ingestion.parse.failed") {
      if (event.type === "ingestion.parse.failed") {
        const failures = failuresByEvidenceId.get(event.payload.evidenceId) ?? [];
        failures.push({ ordinal, event });
        failuresByEvidenceId.set(event.payload.evidenceId, failures);
      }
      const previous = jobTerminalById.get(event.payload.parseJobId);
      if (previous === undefined || ordinal >= previous.ordinal) {
        jobTerminalById.set(event.payload.parseJobId, { ordinal, event });
        const ids = jobIdsByEvidenceId.get(event.payload.evidenceId) ?? [];
        if (!ids.includes(event.payload.parseJobId)) {
          ids.push(event.payload.parseJobId);
          jobIdsByEvidenceId.set(event.payload.evidenceId, ids);
        }
      }
    }
  }

  const embeddingProvider = input.embeddingProvider;
  if (embeddingProvider !== undefined) {
    validateEmbeddingProviderIdentity(embeddingProvider);
  }
  const embeddingRestrictions =
    embeddingProvider === undefined
      ? undefined
      : await buildEmbeddingRestrictionSet(
          events,
          hiddenEvidenceIds,
          input.derivativeStore,
          checkpoint?.extraRestrictionEvents
        );
  const pendingPassageEmbeddings: Array<{
    readonly entryIndex: number;
    readonly cacheKey: string;
    readonly text: string;
  }> = [];

  const entries: ReplayLogEntry[] = [];
  const hubCollector = new HubReplayCollector(hubExcludedEvidenceIds);
  const documents: HelixDocumentSummary[] = [];
  const emittedProductions = new Set<string>();
  const emittedInclusions = new Set<string>();
  for (const { producer, registration } of agencies.values()) {
    const agencyStableKey = `agency:${producer.agencyId}`;
    const agencyProvenance = {
      sourceId: producer.agencyId,
      sourceEventId: registration.id,
      authorityId: registration.id
    };
    entries.push({
      kind: "node",
      label: "Agency",
      stableKey: agencyStableKey,
      provenance: agencyProvenance,
      properties: {
        role: "producer",
        producerAgencyId: producer.agencyId,
        name: producer.name
      }
    });
    const agencyHubNorm = normalizeIdentifierHubValue("agency", producer.name);
    if (agencyHubNorm.length > 0) {
      const agencyHubKey = identifierHubStableKey("agency", agencyHubNorm);
      hubCollector.linkNodeToHub({
        edgeStableKey: `link:hub:agency:${producer.agencyId}:${agencyHubKey}`,
        from: { label: "Agency", stableKey: agencyStableKey },
        hubKind: "agency",
        rawValue: producer.name,
        provenance: agencyProvenance,
        properties: {
          sourceKind: "agency",
          producerAgencyId: producer.agencyId
        }
      });
    }
  }

  const passageStableKeys = new Set<string>();
  const passageCounts = new Map<string, number>();
  const checkpointEvents = checkpoint && !checkpoint.ordinals
    ? new Set(events.slice(0, checkpoint.revision).map(event => event.id)) : undefined;
  const contentHashByEvidenceId = new Map<string, ContentHash>();
  const orderedEvidenceIds = [...ingestedByEvidenceId.keys()].sort((a, b) => a.localeCompare(b));
  for (const evidenceId of orderedEvidenceIds) {
    if (hiddenEvidenceIds.has(evidenceId)) {
      continue;
    }
    const ingested = ingestedByEvidenceId.get(evidenceId)!;
    const contentHash = ingested.payload.contentHash as ContentHash;
    contentHashByEvidenceId.set(evidenceId, contentHash);

    // Verify canonical evidence bytes match the ledger contentHash when blobStore is provided.
    const ordinal = checkpoint?.ordinals?.get(ingested.id);
    if (input.blobStore !== undefined && (!checkpoint ||
      (checkpoint.verifyOriginals && (ordinal === undefined
        ? !checkpointEvents?.has(ingested.id) : ordinal >= checkpoint.revision)))) {
      await input.blobStore.get(contentHash);
    }

    const links = (linksByEvidenceId.get(evidenceId) ?? []).filter(link => link.payload.contentHash === contentHash);
    const link = links[0];
    const documentProducer = link === undefined ? undefined : byLink.get(link.id);
    const sourceCollectionId = link?.payload.sourceCollectionId;
    const importBatchId = link?.payload.importBatchId;

    const docStableKey = `doc:${evidenceId}`;
    const docProvenance = {
      sourceId: evidenceId,
      contentHash,
      authorityId: ingested.id
    };

    const docProps: Record<string, ScalarPropertyValue> = {
      evidenceId,
      mediaType: ingested.payload.mediaType,
      sizeBytes: ingested.payload.sizeBytes,
      sourceLabel: ingested.payload.source.label
    };
    if (sourceCollectionId !== undefined) {
      docProps.sourceCollectionId = sourceCollectionId;
    }
    if (importBatchId !== undefined) {
      docProps.importBatchId = importBatchId;
    }
    if (documentProducer) docProps.producerAgencyId = documentProducer.agencyId;

    entries.push({
      kind: "node",
      label: "Document",
      stableKey: docStableKey,
      provenance: docProvenance,
      properties: docProps
    });

    for (const link of links) {
      const { sourceCollectionId, importBatchId } = link.payload;
      const linkedProducer = byLink.get(link.id);
      if (linkedProducer) entries.push({
        kind: "node",
        label: "EvidenceProducer",
        stableKey: `evidence-producer:${link.id}`,
        provenance: { sourceId: evidenceId, contentHash, authorityId: link.id },
        properties: { evidenceId, sourceCollectionId, producerAgencyId: linkedProducer.agencyId }
      });
      const productionStableKey = `production:${sourceCollectionId}:${importBatchId}`;
      if (!emittedProductions.has(productionStableKey)) {
        emittedProductions.add(productionStableKey);
        const batchKey = `${sourceCollectionId}\u0000${importBatchId}`;
        const firstLink = firstLinkByBatchKey.get(batchKey) ?? link;
        const producer = byLink.get(firstLink.id);
        const batchAuthorityId =
          importApprovalByBatchKey.get(batchKey)?.id ??
          firstLink.id;
        const batchProvenance = {
          sourceId: importBatchId,
          sourceEventId: batchAuthorityId,
          authorityId: batchAuthorityId
        };
        entries.push({
          kind: "node",
          label: "Production",
          stableKey: productionStableKey,
          provenance: batchProvenance,
          properties: {
            importBatchId,
            sourceCollectionId,
            ...(producer === undefined ? {} : { producerAgencyId: producer.agencyId })
          }
        });
        if (producer) entries.push({
          kind: "edge",
          edgeLabel: "PRODUCED",
          stableKey: `produced:${sourceCollectionId}:${importBatchId}`,
          from: { label: "Agency", stableKey: `agency:${producer.agencyId}` },
          to: { label: "Production", stableKey: productionStableKey },
          provenance: batchProvenance
        });
      }

      const inclusionKey = `includes:${sourceCollectionId}:${importBatchId}:${evidenceId}`;
      if (emittedInclusions.has(inclusionKey)) continue;
      emittedInclusions.add(inclusionKey);
      entries.push({
        kind: "edge",
        edgeLabel: "INCLUDES",
        stableKey: inclusionKey,
        from: { label: "Production", stableKey: productionStableKey },
        to: { label: "Document", stableKey: docStableKey },
        provenance: {
          sourceId: evidenceId,
          contentHash,
          authorityId: link.id
        }
      });
    }

    const completed: { readonly ordinal: number; readonly event: KnowledgeEventOf<"ingestion.parse.completed"> }[] = [];
    for (const jobId of jobIdsByEvidenceId.get(evidenceId) ?? []) {
      const terminal = jobTerminalById.get(jobId);
      if (terminal === undefined) continue;
      if (terminal.event.type === "ingestion.parse.completed") {
        completed.push({ ordinal: terminal.ordinal, event: terminal.event });
      }
    }

    let extractionStatus: HelixDocumentSummary["extractionStatus"] = "unextracted";
    let unextracted = true;
    let passageCount = 0;
    let parseFailureMessage: string | undefined;

    // Historical passages remain canonical citation targets; the workspace shows the latest completion.
    completed.sort((a, b) => a.ordinal - b.ordinal);
    const latestCompletedJobId = completed.at(-1)?.event.payload.parseJobId;
    for (const extraction of completed) {
      const isLatestExtraction = extraction.event.payload.parseJobId === latestCompletedJobId;
      const extractionStableKey = `extraction:${evidenceId}:${extraction.event.payload.parseJobId}`;
      const stored = checkpoint && extraction.ordinal < checkpoint.revision
        ? checkpoint.extractions.get(extractionStableKey) : undefined;
      if (checkpoint && extraction.ordinal < checkpoint.revision) {
        const props = stored?.properties;
        const count = props?.passageCount;
        const status = props?.extractionStatus;
        if (props?.authorityId !== extraction.event.id || props.contentHash !== contentHash ||
          props.extractionHash !== extraction.event.payload.outputHash || props.ordinal !== extraction.ordinal || typeof count !== "number" ||
          !Number.isSafeInteger(count) || count < 0 ||
          (status !== "unextracted" && status !== "extracted" && status !== "partial") ||
          props.unextracted !== (count === 0) || (status === "unextracted") !== (count === 0)) {
          throw new HelixAppendOnlyError("Watermarked extraction metadata is missing or inconsistent; rebuild the projection.");
        }
        passageCount = count;
        extractionStatus = status;
        unextracted = count === 0;
        passageCounts.set(extractionStableKey, count);
        entries.push({
          kind: "node", label: "ExtractionRecord", stableKey: extractionStableKey,
          provenance: { sourceId: evidenceId, contentHash, authorityId: extraction.event.id },
          properties: { evidenceId, extractionId: extraction.event.payload.parseJobId,
            extractionHash: extraction.event.payload.outputHash, extractionStatus, unextracted, passageCount,
            ordinal: extraction.ordinal }
        });
        continue;
      }
      let artifact: ExtractionArtifact | undefined;
      if (
        extraction.event.payload.outputMediaType === extractionMediaType &&
        input.derivativeStore !== undefined
      ) {
        const rawBytes = await input.derivativeStore.get(
          extraction.event.payload.outputHash as ContentHash
        );
        artifact = extractionArtifactSchema.parse(JSON.parse(rawBytes.toString("utf8")));
        if (
          artifact.evidenceId !== evidenceId ||
          artifact.sourceContentHash !== contentHash ||
          artifact.extractionId !== extraction.event.payload.parseJobId
        ) {
          throw new Error(
            `Extraction derivative provenance mismatch for evidence ${evidenceId}.`
          );
        }
      }

      const passages = artifact?.passages ?? [];
      passageCount = passages.length;
      if (passageCount > 0) {
        extractionStatus =
          artifact?.pdfCoverage?.status === "partial" ? "partial" : "extracted";
        unextracted = false;
      } else {
        extractionStatus = "unextracted";
        unextracted = true;
      }

      entries.push({
        kind: "node",
        label: "ExtractionRecord",
        stableKey: extractionStableKey,
        provenance: {
          sourceId: evidenceId,
          contentHash,
          authorityId: extraction.event.id
        },
        properties: {
          evidenceId,
          extractionId: extraction.event.payload.parseJobId,
          extractionHash: extraction.event.payload.outputHash,
          extractionStatus,
          unextracted,
          passageCount,
          ordinal: extraction.ordinal
        }
      });
      entries.push({
        kind: "edge",
        edgeLabel: "HAS_EXTRACTION",
        stableKey: `has_extraction:${evidenceId}:${extraction.event.payload.parseJobId}`,
        from: { label: "Document", stableKey: docStableKey },
        to: { label: "ExtractionRecord", stableKey: extractionStableKey },
        provenance: {
          sourceId: evidenceId,
          contentHash,
          authorityId: extraction.event.id
        }
      });

      const multiChunkRowInfoByKey = new Map<
        string,
        {
          readonly hasCredential: boolean;
          readonly rowHubs: readonly ReturnType<typeof extractIdentifierHubsFromTableCells>[number][];
        }
      >();
      let artifactHasReassembledCredential = false;
      if (artifact !== undefined) {
        const groupedChunks = new Map<
          string,
          {
            readonly chunkIndex?: number | undefined;
            readonly cells: readonly { readonly column: number; readonly header: string; readonly value: string }[];
            readonly text: string;
          }[]
        >();
        for (const passage of passages) {
          const groupKey = tabularRowChunkGroupKey(passage.locator);
          if (groupKey === undefined || !("cells" in passage.locator)) continue;
          const list = groupedChunks.get(groupKey) ?? [];
          list.push({
            chunkIndex: passage.locator.chunkIndex,
            cells: passage.locator.cells,
            text: passage.text
          });
          groupedChunks.set(groupKey, list);
        }
        for (const [groupKey, chunks] of groupedChunks) {
          const mergedCells = mergeTabularRowCellsLossless(chunks);
          const reassembledLines = mergedCells.map((cell) => `${cell.header}: ${cell.value}`).join("\n");
          const reassembledValues = mergedCells.map((cell) => cell.value).join(" ");
          const hasCredential =
            containsCredentialShapedEvidenceText(reassembledLines) ||
            containsCredentialShapedEvidenceText(reassembledValues) ||
            chunks.some((chunk) => containsCredentialShapedEvidenceText(chunk.text));
          if (hasCredential) {
            artifactHasReassembledCredential = true;
            multiChunkRowInfoByKey.set(groupKey, { hasCredential: true, rowHubs: [] });
            continue;
          }
          const combinedHubs = new Map<
            string,
            ReturnType<typeof extractIdentifierHubsFromTableCells>[number]
          >();
          for (const hub of extractIdentifierHubsFromTableCells(mergedCells)) {
            if (!combinedHubs.has(hub.stableKey)) combinedHubs.set(hub.stableKey, hub);
          }
          for (const chunk of chunks) {
            for (const hub of extractIdentifierHubsFromText(chunk.text)) {
              if (!combinedHubs.has(hub.stableKey)) combinedHubs.set(hub.stableKey, hub);
            }
          }
          multiChunkRowInfoByKey.set(groupKey, {
            hasCredential: false,
            rowHubs: [...combinedHubs.values()]
          });
        }
      }

      const artifactSafeForHubs =
        artifact !== undefined &&
        !hubExcludedEvidenceIds.has(evidenceId) &&
        !artifactHasReassembledCredential &&
        !containsCredentialShapedEvidenceText(artifact.text);
      const artifactSafeForEmbedding =
        isLatestExtraction &&
        embeddingProvider !== undefined &&
        embeddingRestrictions !== undefined &&
        artifact !== undefined &&
        !artifactHasReassembledCredential &&
        !embeddingRestrictions.restrictedEvidenceIds.has(evidenceId) &&
        !embeddingRestrictions.restrictedSourceContentHashes.has(contentHash) &&
        !containsCredentialShapedEvidenceText(artifact.text) &&
        !isWithheldModelInputDocumentText(artifact.text, embeddingRestrictions);

      for (let passageIndex = 0; passageIndex < passages.length; passageIndex += 1) {
        const passage = passages[passageIndex]!;
        const locatorText = JSON.stringify(passage.locator);
        const passageStableKey = helixPassageStableKey(evidenceId, extraction.event.payload.parseJobId, passageIndex);
        passageStableKeys.add(passageStableKey);
        const blindspotKind = passageBlindspotKind(passage.locator);
        const passageProvenance = {
          sourceId: evidenceId,
          contentHash,
          locator: locatorText,
          authorityId: extraction.event.id
        };
        const passageEntryIndex = entries.length;
        entries.push({
          kind: "text-span",
          label: "Passage",
          stableKey: passageStableKey,
          locator: locatorText,
          text: passage.text,
          provenance: passageProvenance,
          properties: {
            evidenceId,
            extractionId: extraction.event.payload.parseJobId,
            extractionContentHash: extraction.event.payload.outputHash,
            passageIndex,
            locatorKind: passage.locator.kind,
            ...(blindspotKind === undefined ? {} : { blindspotKind })
          }
        });
        if (
          artifactSafeForEmbedding &&
          embeddingProvider !== undefined &&
          embeddingRestrictions !== undefined &&
          passage.text.trim().length > 0 &&
          !containsCredentialShapedEvidenceText(passage.text) &&
          !isWithheldModelInputPassageText(passage.text, embeddingRestrictions)
        ) {
          pendingPassageEmbeddings.push({
            entryIndex: passageEntryIndex,
            cacheKey: computePassageEmbeddingCacheKey({
              modelId: embeddingProvider.modelId,
              dimensions: embeddingProvider.dimensions,
              extractionContentHash: extraction.event.payload.outputHash,
              passageIndex,
              text: passage.text,
              ...(embeddingProvider.maxInputChars === undefined
                ? {}
                : { maxInputChars: embeddingProvider.maxInputChars })
            }),
            text: passage.text
          });
        }
        entries.push({
          kind: "edge",
          edgeLabel: "HAS_PASSAGE",
          stableKey: `has_passage:${evidenceId}:${extraction.event.payload.parseJobId}:${passageIndex}`,
          from: { label: "Document", stableKey: docStableKey },
          to: { label: "Passage", stableKey: passageStableKey },
          provenance: passageProvenance
        });

        if (artifactSafeForHubs && !containsCredentialShapedEvidenceText(passage.text)) {
          const tabularCells =
            (passage.locator.kind === "csv" || passage.locator.kind === "xlsx") &&
            "cells" in passage.locator
              ? passage.locator.cells
              : undefined;
          const isTabularRow = tabularCells !== undefined;
          const tabularMetrics =
            tabularCells !== undefined ? extractStructuredMetricsFromTableCells(tabularCells) : [];
          const tableHubs = tabularCells !== undefined ? extractIdentifierHubsFromTableCells(tabularCells) : [];
          const textHubs = extractIdentifierHubsFromText(passage.text);
          const mergedHubs = new Map<string, (typeof tableHubs)[number]>();
          for (const hub of [...tableHubs, ...textHubs]) {
            if (!mergedHubs.has(hub.stableKey)) mergedHubs.set(hub.stableKey, hub);
          }
          const groupKey = tabularRowChunkGroupKey(passage.locator);
          const rowInfo = groupKey === undefined ? undefined : multiChunkRowInfoByKey.get(groupKey);
          if (rowInfo !== undefined && !rowInfo.hasCredential && tabularMetrics.length > 0) {
            for (const hub of rowInfo.rowHubs) {
              if (!mergedHubs.has(hub.stableKey)) mergedHubs.set(hub.stableKey, hub);
            }
          }
          if (mergedHubs.size > 0) {
            const firstNumeric = tabularMetrics.find((metric) => metric.kind === "numeric");
            const firstDate = tabularMetrics.find((metric) => metric.kind === "date");
            const passageEdgeProps: Record<string, ScalarPropertyValue> = {
              sourceKind: isTabularRow ? "tabular-row" : "passage",
              extractionId: extraction.event.payload.parseJobId,
              extractionContentHash: extraction.event.payload.outputHash,
              passageIndex,
              ...(tabularMetrics.length === 0 ? {} : { tabularMetricsJson: JSON.stringify(tabularMetrics) }),
              ...(firstNumeric?.numericAmount === undefined
                ? {}
                : {
                    numericAmount: firstNumeric.numericAmount,
                    numericFieldGroup: firstNumeric.fieldGroup,
                    ...(firstNumeric.unit === undefined ? {} : { numericUnit: firstNumeric.unit })
                  }),
              ...(firstDate?.isoDate === undefined
                ? {}
                : {
                    isoDate: firstDate.isoDate,
                    dateFieldGroup: firstDate.fieldGroup
                  })
            };
            for (const hub of mergedHubs.values()) {
              hubCollector.linkNodeToHub({
                edgeStableKey: `link:hub:passage:${passageStableKey}:${hub.stableKey}`,
                from: { label: "Passage", stableKey: passageStableKey },
                hubKind: hub.hubKind,
                rawValue: hub.rawValue,
                evidenceId,
                provenance: passageProvenance,
                properties: passageEdgeProps
              });
              hubCollector.linkNodeToHub({
                edgeStableKey: `link:hub:doc:${evidenceId}:${hub.stableKey}`,
                from: { label: "Document", stableKey: docStableKey },
                hubKind: hub.hubKind,
                rawValue: hub.rawValue,
                evidenceId,
                provenance: docProvenance,
                properties: {
                  sourceKind: "document"
                }
              });
            }
          }
        }
      }
    }
    for (const failed of failuresByEvidenceId.get(evidenceId) ?? []) {
      if (completed.length === 0) {
        extractionStatus = "parse-failed";
        parseFailureMessage = failed.event.payload.message;
      }
      const extractionStableKey = `extraction_failed:${evidenceId}:${failed.event.payload.parseJobId}:${failed.ordinal}`;
      entries.push({
        kind: "node",
        label: "ExtractionRecord",
        stableKey: extractionStableKey,
        provenance: {
          sourceId: evidenceId,
          contentHash,
          authorityId: failed.event.id
        },
        properties: {
          evidenceId,
          extractionId: failed.event.payload.parseJobId,
          extractionStatus: "parse-failed",
          unextracted: true,
          passageCount: 0,
          parseFailureMessage: failed.event.payload.message,
          ordinal: failed.ordinal
        }
      });
      entries.push({
        kind: "edge",
        edgeLabel: "HAS_EXTRACTION",
        stableKey: `has_extraction_failed:${evidenceId}:${failed.event.payload.parseJobId}:${failed.ordinal}`,
        from: { label: "Document", stableKey: docStableKey },
        to: { label: "ExtractionRecord", stableKey: extractionStableKey },
        provenance: {
          sourceId: evidenceId,
          contentHash,
          authorityId: failed.event.id
        }
      });
    }

    const agencyName = documentProducer?.name;
    documents.push(
      Object.freeze({
        evidenceId,
        contentHash,
        mediaType: ingested.payload.mediaType,
        extractionStatus,
        unextracted,
        passageCount,
        authorityEventId: ingested.id,
        ...(sourceCollectionId === undefined ? {} : { sourceCollectionId }),
        ...(agencyName === undefined ? {} : { agencyName }),
        ...(importBatchId === undefined ? {} : { importBatchId }),
        ...(parseFailureMessage === undefined ? {} : { parseFailureMessage })
      })
    );
  }

  // Project v1/v2 entities, assertions, and relationships from the pure specification
  // so Helix-backed reads preserve ontology DTO parity for non-hidden evidence.
  const hiddenAssertions = new Set(events.flatMap((event) =>
    event.type === "knowledge.proposed" && event.payload.evidence.some((citation) => hiddenEvidenceIds.has(citation.evidenceId))
      ? [event.payload.assertionId] : []));
  const pureDto = buildOntologyWorkspaceReadDto(events, checkpoint?.checkpointLag);
  if (pureDto.status === "ready") {
    for (const assertion of pureDto.assertions) {
      if (hiddenEvidenceIds.has(assertion.evidenceId) || hiddenAssertions.has(assertion.assertionId)) {
        continue;
      }
      // Version-2 proposals stay in the ledger until a human accepts them.
      // Version-1 proposed assertions remain so old ledgers keep their replay.
      if (
        assertion.reviewState !== "accepted" &&
        assertion.citationScope === "passage" &&
        assertion.packVersions.some((pack) => pack.name === "knowledge")
      ) {
        continue;
      }
      const evidenceEvent = ingestedByEvidenceId.get(assertion.evidenceId);
      if (evidenceEvent === undefined) {
        continue;
      }
      const isV2Knowledge = assertion.packVersions.some((pack) => pack.name === "knowledge");
      const v1IsoDate = isV2Knowledge ? undefined : canonicalIsoDate(assertion.object);
      const v1NumericAmount = isV2Knowledge ? undefined : canonicalNumericAmount(assertion.object, assertion.predicate);
      entries.push({
        kind: "node",
        label: "Assertion",
        stableKey: `assertion:${assertion.assertionId}:${assertion.reviewState}:${assertion.eventIds.join(",")}`,
        provenance: {
          sourceId: assertion.evidenceId,
          contentHash: evidenceEvent.payload.contentHash as ContentHash,
          authorityId: assertion.eventIds.at(-1) ?? evidenceEvent.id
        },
        properties: {
          assertionId: assertion.assertionId,
          reviewState: assertion.reviewState,
          ...(assertion.subjectRef === undefined ? {} : { subjectRef: assertion.subjectRef }),
          predicate: assertion.predicate,
          confidence: assertion.confidence,
          objectJson: JSON.stringify(assertion.object ?? null),
          ...(assertion.citationScope === undefined ? {} : { citationScope: assertion.citationScope }),
          evidenceId: assertion.evidenceId,
          eventIdsJson: JSON.stringify(assertion.eventIds),
          packVersionsJson: JSON.stringify(assertion.packVersions),
          ...(v1IsoDate === undefined ? {} : { isoDate: v1IsoDate }),
          ...(v1NumericAmount === undefined ? {} : { numericAmount: v1NumericAmount })
        }
      });
    }

    const entityLabels = new Map<string, string>();
    const entityTypes = new Map<string, string>();
    const eventOrder = new Map(events.map((event, index) => [event.id, index]));
    const knowledgeProjection = buildGraphProjection(events).knowledge;
    const knowledgeProposalsByAssertionId = new Map(
      knowledgeProjection.proposals.map((proposal) => [proposal.assertionId, proposal])
    );
    const bindingAssertionIdsByEntityId = new Map<string, Set<string>>();
    for (const binding of knowledgeProjection.bindings) {
      let set = bindingAssertionIdsByEntityId.get(binding.entityId);
      if (set === undefined) {
        set = new Set();
        bindingAssertionIdsByEntityId.set(binding.entityId, set);
      }
      set.add(binding.assertionId);
    }
    const proposalEstablishOrder = (proposal: {
      readonly proposalEventId: string;
      readonly history: readonly { readonly action: string; readonly eventId: string }[];
    }): number => {
      const acceptEventId = proposal.history.find((entry) => entry.action === "accept")?.eventId;
      return (
        eventOrder.get(acceptEventId ?? proposal.proposalEventId) ??
        eventOrder.get(proposal.proposalEventId) ??
        Number.MAX_SAFE_INTEGER
      );
    };
    for (const entity of pureDto.entities) {
      if (entity.evidenceIds.some((id) => hiddenEvidenceIds.has(id)) ||
          entity.supportingAssertionIds.some((id) => hiddenAssertions.has(id))) {
        continue;
      }
      const bindingIds = bindingAssertionIdsByEntityId.get(entity.entityId);
      const supportingProposals = entity.supportingAssertionIds
        .map((id) => knowledgeProposalsByAssertionId.get(id))
        .filter((proposal): proposal is NonNullable<typeof proposal> => proposal !== undefined);
      const bindingProposals = supportingProposals.filter(
        (proposal) => bindingIds?.has(proposal.assertionId) || proposal.kind === "entity"
      );
      const establishingCandidates = bindingProposals.length > 0 ? bindingProposals : supportingProposals;
      const establishingProposal = [...establishingCandidates].sort(
        (left, right) =>
          proposalEstablishOrder(left) - proposalEstablishOrder(right) ||
          left.assertionId.localeCompare(right.assertionId)
      )[0];
      const earliestEvidenceId = [...entity.evidenceIds].sort((left, right) => {
        const leftOrder = eventOrder.get(ingestedByEvidenceId.get(left)?.id ?? "") ?? Number.MAX_SAFE_INTEGER;
        const rightOrder = eventOrder.get(ingestedByEvidenceId.get(right)?.id ?? "") ?? Number.MAX_SAFE_INTEGER;
        return leftOrder - rightOrder || left.localeCompare(right);
      })[0];
      const primaryEvidenceId = establishingProposal?.evidence[0]?.evidenceId ?? earliestEvidenceId;
      const evidenceEvent =
        primaryEvidenceId === undefined ? undefined : ingestedByEvidenceId.get(primaryEvidenceId);
      if (evidenceEvent === undefined || primaryEvidenceId === undefined) {
        continue;
      }
      const label = helixEntityLabel(entity.entityType);
      entityLabels.set(entity.entityId, label);
      entityTypes.set(entity.entityId, entity.entityType);
      const authorityHistory = entity.eventIds.filter((id) => eventOrder.has(id))
        .sort((left, right) => eventOrder.get(left)! - eventOrder.get(right)!);
      const earliestAuthorityId = authorityHistory[0] ?? evidenceEvent.id;
      const authorityId = authorityHistory.pop() ?? evidenceEvent.id;
      const entityStableKey = `entity:${entity.entityId}`;
      const entityProvenance = {
        sourceId: primaryEvidenceId,
        contentHash: evidenceEvent.payload.contentHash as ContentHash,
        authorityId
      };
      entries.push({
        kind: "node",
        label,
        stableKey: entityStableKey,
        provenance: entityProvenance,
        supersedesAuthorityIds: authorityHistory,
        properties: {
          entityId: entity.entityId,
          canonicalLabel: entity.canonicalLabel,
          entityType: entity.entityType,
          reviewState: entity.reviewState,
          supportingAssertionIdsJson: JSON.stringify(entity.supportingAssertionIds),
          evidenceIdsJson: JSON.stringify(entity.evidenceIds),
          eventIdsJson: JSON.stringify(entity.eventIds),
          packVersionsJson: JSON.stringify(entity.packVersions)
        }
      });
      const linkEvidenceId = establishingProposal?.evidence[0]?.evidenceId ?? primaryEvidenceId;
      const linkEvidenceEvent = ingestedByEvidenceId.get(linkEvidenceId) ?? evidenceEvent;
      const linkAuthorityId =
        establishingProposal === undefined
          ? earliestAuthorityId
          : (establishingProposal.history.find((entry) => entry.action === "accept")?.eventId ??
              establishingProposal.proposalEventId);
      const linkProvenance = {
        sourceId: linkEvidenceId,
        contentHash: linkEvidenceEvent.payload.contentHash as ContentHash,
        authorityId: linkAuthorityId
      };
      const entityHubKind = entityTypeToHubKind(entity.entityType);
      if (
        entityHubKind !== undefined &&
        !hubExcludedEvidenceIds.has(linkEvidenceId) &&
        !containsCredentialShapedEvidenceText(entity.canonicalLabel)
      ) {
        const normalized = normalizeIdentifierHubValue(entityHubKind, entity.canonicalLabel);
        if (normalized.length > 0) {
          const hubKey = identifierHubStableKey(entityHubKind, normalized);
          const linked = hubCollector.linkNodeToHub({
            edgeStableKey: `link:hub:entity:${entity.entityId}:${hubKey}`,
            from: { label, stableKey: entityStableKey },
            hubKind: entityHubKind,
            rawValue: entity.canonicalLabel,
            evidenceId: linkEvidenceId,
            provenance: linkProvenance,
            properties: {
              sourceKind: "entity",
              entityId: entity.entityId,
              entityType: entity.entityType
            }
          });
          if (linked !== undefined) {
            hubCollector.recordEntityHub(entity.entityId, linked);
          }
        }
      }
    }

    for (const assertion of pureDto.assertions) {
      if (
        assertion.reviewState !== "accepted" ||
        assertion.packVersions.some((pack) => pack.name === "knowledge") ||
        hubExcludedEvidenceIds.has(assertion.evidenceId) ||
        hiddenAssertions.has(assertion.assertionId)
      ) {
        continue;
      }
      const evidenceEvent = ingestedByEvidenceId.get(assertion.evidenceId);
      if (evidenceEvent === undefined) continue;
      if (typeof assertion.object === "string" && containsCredentialShapedEvidenceText(assertion.object)) continue;
      const assertionStableKey = `assertion:${assertion.assertionId}:${assertion.reviewState}:${assertion.eventIds.join(",")}`;
      const assertionProvenance = {
        sourceId: assertion.evidenceId,
        contentHash: evidenceEvent.payload.contentHash as ContentHash,
        authorityId: assertion.eventIds.at(-1) ?? evidenceEvent.id
      };
      const v1IsoDate = canonicalIsoDate(assertion.object);
      const v1NumericAmount = canonicalNumericAmount(assertion.object, assertion.predicate);
      const v1NumericUnit =
        v1NumericAmount === undefined
          ? undefined
          : normalizeMetricUnit(
              undefined,
              assertion.predicate,
              typeof assertion.object === "string"
                ? assertion.object.match(/[$€£]|USD|EUR|GBP/i)?.[0]
                : undefined
            );
      const subjectEntityId =
        assertion.subjectRef?.startsWith("entity:") ? assertion.subjectRef.slice("entity:".length) : assertion.subjectRef;
      const v1Hubs = new Map<string, { hubKind: ReturnType<typeof entityTypeToHubKind> & string; rawValue: string }>();
      if (subjectEntityId !== undefined) {
        for (const hub of hubCollector.getEntityHubs(subjectEntityId)) {
          v1Hubs.set(hub.stableKey, { hubKind: hub.hubKind, rawValue: hub.normalizedValue });
        }
      }
      if (typeof assertion.object === "string") {
        const directKind = hubKindForPredicate(
          assertion.predicate,
          subjectEntityId === undefined ? undefined : entityTypes.get(subjectEntityId)
        );
        if (directKind !== undefined) {
          const normalized = normalizeIdentifierHubValue(directKind, assertion.object);
          if (normalized.length > 0) {
            v1Hubs.set(identifierHubStableKey(directKind, normalized), { hubKind: directKind, rawValue: assertion.object });
          }
        }
        for (const extracted of extractIdentifierHubsFromText(assertion.object)) {
          if (!v1Hubs.has(extracted.stableKey)) {
            v1Hubs.set(extracted.stableKey, { hubKind: extracted.hubKind, rawValue: extracted.rawValue });
          }
        }
      }
      for (const [hubKey, ref] of v1Hubs.entries()) {
        hubCollector.linkNodeToHub({
          edgeStableKey: `link:hub:assertion:${assertion.assertionId}:${hubKey}`,
          from: { label: "Assertion", stableKey: assertionStableKey },
          hubKind: ref.hubKind,
          rawValue: ref.rawValue,
          evidenceId: assertion.evidenceId,
          provenance: assertionProvenance,
          properties: {
            sourceKind: "assertion",
            assertionId: assertion.assertionId,
            predicate: assertion.predicate,
            ...(v1NumericAmount === undefined
              ? {}
              : {
                  numericAmount: v1NumericAmount,
                  numericFieldGroup: quantitativeFieldGroupForLabel(assertion.predicate, v1NumericUnit),
                  ...(v1NumericUnit === undefined ? {} : { numericUnit: v1NumericUnit })
                }),
            ...(v1IsoDate === undefined
              ? {}
              : {
                  isoDate: v1IsoDate,
                  dateFieldGroup: dateFieldGroupForLabel(assertion.predicate)
                })
          }
        });
      }
    }

    for (const relationship of pureDto.relationships) {
      const fromLabel = entityLabels.get(relationship.fromEntityId);
      const toLabel = entityLabels.get(relationship.toEntityId);
      if (fromLabel === undefined || toLabel === undefined) continue;
      if (relationship.evidenceIds.some((id) => hiddenEvidenceIds.has(id)) ||
          [...relationship.supportingAssertionIds, ...relationship.contradictingAssertionIds].some((id) => hiddenAssertions.has(id))) {
        continue;
      }
      const primaryEvidenceId = relationship.evidenceIds[0];
      const evidenceEvent =
        primaryEvidenceId === undefined ? undefined : ingestedByEvidenceId.get(primaryEvidenceId);
      if (evidenceEvent === undefined || primaryEvidenceId === undefined) {
        continue;
      }
      entries.push({
        kind: "edge",
        edgeLabel: "RELATES_TO",
        stableKey: `relationship:${relationship.relationshipId}`,
        from: { label: fromLabel, stableKey: `entity:${relationship.fromEntityId}` },
        to: { label: toLabel, stableKey: `entity:${relationship.toEntityId}` },
        provenance: {
          sourceId: primaryEvidenceId,
          contentHash: evidenceEvent.payload.contentHash as ContentHash,
          authorityId: relationship.eventIds.at(-1) ?? evidenceEvent.id
        },
        properties: {
          relationshipId: relationship.relationshipId,
          fromEntityId: relationship.fromEntityId,
          toEntityId: relationship.toEntityId,
          relationshipType: relationship.relationshipType,
          reviewState: relationship.reviewState,
          supportingAssertionIdsJson: JSON.stringify(relationship.supportingAssertionIds),
          contradictingAssertionIdsJson: JSON.stringify(relationship.contradictingAssertionIds),
          evidenceIdsJson: JSON.stringify(relationship.evidenceIds),
          eventIdsJson: JSON.stringify(relationship.eventIds),
          packVersionsJson: JSON.stringify(relationship.packVersions)
        }
      });
      if (
        relationship.relationshipType !== "RELATES_TO" &&
        CESTUS_HELIX_ALLOWLIST.isAllowed(fromLabel, relationship.relationshipType, toLabel)
      ) {
        entries.push({
          kind: "edge",
          edgeLabel: relationship.relationshipType,
          stableKey: `${relationship.relationshipType}:${relationship.relationshipId}`,
          from: { label: fromLabel, stableKey: `entity:${relationship.fromEntityId}` },
          to: { label: toLabel, stableKey: `entity:${relationship.toEntityId}` },
          provenance: {
            sourceId: primaryEvidenceId,
            contentHash: evidenceEvent.payload.contentHash as ContentHash,
            authorityId: relationship.eventIds.at(-1) ?? evidenceEvent.id
          },
          properties: {
            relationshipId: relationship.relationshipId,
            fromEntityId: relationship.fromEntityId,
            toEntityId: relationship.toEntityId,
            relationshipType: relationship.relationshipType,
            reviewState: relationship.reviewState,
            supportingAssertionIdsJson: JSON.stringify(relationship.supportingAssertionIds),
            contradictingAssertionIdsJson: JSON.stringify(relationship.contradictingAssertionIds),
            evidenceIdsJson: JSON.stringify(relationship.evidenceIds),
            eventIdsJson: JSON.stringify(relationship.eventIds),
            packVersionsJson: JSON.stringify(relationship.packVersions)
          }
        });
      }
    }
    applyVersion2KnowledgeProjection({
      entries,
      events,
      passageExists: (evidenceId, extractionId, passageIndex) =>
        passageStableKeys.has(helixPassageStableKey(evidenceId, extractionId, passageIndex)) ||
        passageIndex < (passageCounts.get(`extraction:${evidenceId}:${extractionId}`) ?? 0),
      contentHashByEvidenceId,
      entityLabels,
      entityTypes,
      hubExcludedEvidenceIds,
      hubCollector
    });
  }

  if (embeddingProvider !== undefined && pendingPassageEmbeddings.length > 0) {
    await attachPassageEmbeddings(
      entries,
      pendingPassageEmbeddings,
      embeddingProvider,
      input.embeddingCache
    );
  }

  hubCollector.flush(entries);

  const firstEventId = events[0]?.id;
  if (firstEventId !== undefined && !checkpoint?.scoped) entries.push({
    kind: "node",
    label: investigativeProjectionLabel,
    stableKey: investigativeProjectionKey,
    provenance: { sourceId: input.databaseName, sourceEventId: firstEventId, authorityId: firstEventId },
    properties: {
      structuredPropertiesVersion: HELIX_STRUCTURED_PROPERTIES_VERSION,
      identifierHubsVersion: HELIX_IDENTIFIER_HUBS_VERSION,
      ...(embeddingProvider === undefined
        ? {}
        : {
            embeddingModelId: embeddingProvider.modelId,
            embeddingDimensions: embeddingProvider.dimensions,
            ...(embeddingProvider.maxInputChars === undefined
              ? {}
              : { embeddingMaxInputChars: embeddingProvider.maxInputChars })
          })
    }
  });
  const lastEventId = events.at(-1)?.id ?? null;
  const logDigest = computeLedgerLogDigest(events);
  const watermark: WatermarkRecordInput = {
    revision: events.length,
    lastAuthorityId: lastEventId ?? "empty",
    logDigest,
    provenance: {
      sourceId: input.databaseName,
      sourceEventId: lastEventId ?? "empty",
      authorityId: lastEventId ?? "empty"
    }
  };

  return Object.freeze({
    entries: Object.freeze(entries.map((entry) => {
      const { sourceId, contentHash, authorityId } = entry.provenance;
      if (contentHash === undefined) return entry;
      if (contentHashByEvidenceId.get(sourceId) !== contentHash) {
        throw new Error("Helix evidence provenance does not match visible canonical evidence.");
      }
      return { ...entry, properties: { ...entry.properties, evidenceId: sourceId, sourceEventId: authorityId } };
    })),
    watermark,
    ledgerEventCount: events.length,
    lastEventId,
    documents: Object.freeze(documents),
    hiddenEvidenceIds: Object.freeze([...hiddenEvidenceIds].sort((a, b) => a.localeCompare(b)))
  });
}

const applyLocks = new Map<string, Promise<unknown>>();

async function serializeProjectionWrite<T>(input: HelixWriteTarget, apply: () => Promise<T>): Promise<T> {
  const target = JSON.stringify([input.transport.endpoint, input.databaseName]);
  const pending = (applyLocks.get(target) ?? Promise.resolve()).catch(() => {}).then(apply);
  applyLocks.set(target, pending);
  try {
    return await pending;
  } finally {
    if (applyLocks.get(target) === pending) applyLocks.delete(target);
  }
}

export function syncLedgerToHelix(input: SyncHelixInput): Promise<HelixSyncResult> {
  return serializeProjectionWrite(input, async () => {
    if (input.projectionRoot === undefined) return applyLedgerToHelix(input);
    let release: () => Promise<void>;
    try {
      release = await acquireWorkspaceHelixWriteLock(input.projectionRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error("Another Helix projection write holds this workspace lock. Retry after it finishes.");
      }
      throw new Error("Projection root is not available for a Helix sync.", { cause: error });
    }
    try {
      return await applyLedgerToHelix(input);
    } finally {
      await release();
    }
  });
}

async function applyLedgerToHelix(input: SyncHelixInput): Promise<HelixSyncResult> {
  const vectorIndexes = vectorIndexesForProvider(input.embeddingProvider);
  const writer = createCestusHelixWriter(input.transport, input.databaseName, { vectorIndexes });
  const [watermarks, marker] = await writer.findNodeGroups([
    { label: WATERMARK_NODE_LABEL },
    { label: investigativeProjectionLabel, stableKey: investigativeProjectionKey }
  ]);
  const current = latestStoredWatermark(watermarks!);
  if (current) {
    const heads = watermarks!.filter(node => node.stableKey === current.stableKey);
    if (heads.some(node => {
      const provenance = extractElementProvenance(node.properties);
      return provenance?.sourceId !== input.databaseName || !("sourceEventId" in provenance) ||
        provenance.sourceEventId !== current.lastAuthorityId || provenance.authorityId !== current.lastAuthorityId;
    })) {
      throw new HelixAppendOnlyError("Stored Helix watermark provenance does not match its ledger authority.");
    }
    if (
      current.revision > 0 &&
      (marker?.length !== 1 || marker[0]!.properties.identifierHubsVersion !== HELIX_IDENTIFIER_HUBS_VERSION)
    ) {
      throw new HelixAppendOnlyError("Helix investigative projection schema requires an explicit ledger rebuild.");
    }
    if (current.revision > 0 && input.embeddingProvider !== undefined && marker?.[0] !== undefined) {
      const storedModelId = stringProp(marker[0].properties.embeddingModelId);
      const storedDimensions = numberProp(marker[0].properties.embeddingDimensions);
      const storedMaxInputChars = numberProp(marker[0].properties.embeddingMaxInputChars);
      if (storedModelId === undefined || storedDimensions === undefined) {
        throw new HelixAppendOnlyError(
          "Helix embedding activation on an existing projection requires an explicit ledger rebuild."
        );
      }
      if (
        storedModelId !== input.embeddingProvider.modelId ||
        storedDimensions !== input.embeddingProvider.dimensions ||
        storedMaxInputChars !== input.embeddingProvider.maxInputChars
      ) {
        throw new HelixAppendOnlyError(
          "Helix embedding model, dimensions, or input truncation limit changed; run an explicit ledger rebuild."
        );
      }
    }
  }
  let scopedTargetedDropDeclined = false;
  if ("ledger" in input && current && input.ledger.readTail) {
    const tail = await input.ledger.readTail(current.revision, { lastEventId: current.lastAuthorityId, logDigest: current.logDigest });
    if (tail.events.every(event => event.type === "ingestion.source.label.updated" || event.type.startsWith("agent."))) {
      await writer.ensureEqualityIndexes();
      await writer.ensureRangeIndexes();
      await writer.ensureVectorIndexes();
      if (tail.events.length > 0) {
        await writer.appendWatermark({
          revision: tail.revision, lastAuthorityId: tail.lastEventId, logDigest: tail.logDigest,
          provenance: { sourceId: input.databaseName, sourceEventId: tail.lastEventId, authorityId: tail.lastEventId }
        });
        await writer.pruneSupersededWatermarks(tail.revision);
      }
      return Object.freeze({
        databaseName: input.databaseName, endpoint: input.transport.endpoint, ledgerEventCount: tail.revision,
        lastEventId: tail.revision ? tail.lastEventId : null, nodesInserted: 0, nodesSuperseded: 0, edgesInserted: 0, documents: []
      });
    }
    if (current.revision > 0) {
      const needsWorkspaceRestrictions =
        input.embeddingProvider !== undefined &&
        tail.events.some(event => event.type === "ingestion.parse.completed");
      const prefix = await readHelixKnowledgePrefix(
        input.ledger,
        current.lastAuthorityId,
        tail.events,
        current.revision,
        needsWorkspaceRestrictions ? { includeAllRestrictedEvidence: true } : undefined
      );
      if (prefix) {
        const scoped = await applyScopedTail(input, writer, prefix, tail);
        if (scoped !== undefined) return scoped;
        scopedTargetedDropDeclined = true;
      }
    }
  }
  const events = "ledger" in input ? await input.ledger.readAll() : input.events as readonly KnowledgeEvent[];
  const prefix = current ? events.slice(0, current.revision) : [];
  if (current !== undefined) {
    if (current.revision > events.length) throw new HelixAppendOnlyError("Helix watermark is ahead of the ledger.");
    assertHelixWatermarkCurrent(input.databaseName, ledgerWatermarkFromEvents(prefix), current);
  }
  if (current?.revision === events.length) {
    await writer.ensureEqualityIndexes();
    await writer.ensureRangeIndexes();
    await writer.ensureVectorIndexes();
    return Object.freeze({
      databaseName: input.databaseName, endpoint: input.transport.endpoint, ledgerEventCount: events.length,
      lastEventId: events.at(-1)?.id ?? null, nodesInserted: 0, nodesSuperseded: 0, edgesInserted: 0, documents: []
    });
  }
  const tailEvents = events.slice(prefix.length);
  const tailVisibilityIds = collectVisibilityChangedEvidenceIds(tailEvents);
  const tailCredentialRiskIds = collectCredentialRiskChangedEvidenceIds(tailEvents);
  const visibilityChanged = tailVisibilityIds.length > 0;
  if (input.incrementalOnly && visibilityChanged)
    throw new HelixAppendOnlyError("Helix visibility changes require an explicit ledger rebuild.");
  const revision = current?.revision ?? 0;

  if (current !== undefined && (visibilityChanged || tailCredentialRiskIds.length > 0)) {
    if (!scopedTargetedDropDeclined) {
      const targeted = await tryTargetedFullHistoryVisibilityDrop(
        input,
        writer,
        events,
        prefix,
        revision,
        tailVisibilityIds,
        tailCredentialRiskIds
      );
      if (targeted !== undefined) return targeted;
    }
    if (input.incrementalOnly) {
      throw new HelixAppendOnlyError("Helix visibility changes require an explicit ledger rebuild.");
    }
    const fullPlan = await planHelixReplayFromLedger({ ...input, events });
    return rebuildSyncResult(input, writer, fullPlan);
  }

  const checkpoint = current ? {
    revision,
    extractions: new Map(prefix.some(event => event.type === "ingestion.parse.completed")
      ? (await writer.findNodesByLabel("ExtractionRecord")).map(node => [node.stableKey, node] as const) : [])
  } : undefined;
  const plan = await planHelixReplayFromLedger({ ...input, events }, checkpoint && { ...checkpoint, verifyOriginals: true });
  const previous = checkpoint && await planHelixReplayFromLedger({ ...input, events: prefix }, { ...checkpoint, verifyOriginals: false });
  if (previous !== undefined && await replayRequiresRebuild(writer, previous, plan)) {
    throw new HelixAppendOnlyError("Helix projection changes require an explicit ledger rebuild.");
  }
  if (plan.hiddenEvidenceIds.length > 0 && current === undefined) {
    if (input.incrementalOnly) {
      throw new HelixAppendOnlyError("Helix visibility changes require an explicit ledger rebuild.");
    }
    return rebuildSyncResult(input, writer, plan);
  }

  return writeReplayDelta(input, writer, plan, previous, current !== undefined);
}

async function rebuildSyncResult(
  input: SyncHelixInput,
  writer: AppendOnlyHelixWriter,
  plan: HelixReplayPlan
): Promise<HelixSyncResult> {
  const rebuildOptions = await resolveVectorIndexRebuildOptions(writer, input.embeddingProvider);
  const rebuilt = await writer.rebuild(input.databaseName, plan.entries, plan.watermark, rebuildOptions);
  return Object.freeze({
    databaseName: input.databaseName,
    endpoint: input.transport.endpoint,
    ledgerEventCount: plan.ledgerEventCount,
    lastEventId: plan.lastEventId,
    nodesInserted: rebuilt.nodeCount,
    nodesSuperseded: 0,
    edgesInserted: rebuilt.edgeCount,
    documents: plan.documents
  });
}

async function tryTargetedFullHistoryVisibilityDrop(
  input: SyncHelixInput,
  writer: AppendOnlyHelixWriter,
  events: readonly KnowledgeEvent[],
  prefix: readonly KnowledgeEvent[],
  revision: number,
  tailVisibilityIds: readonly string[],
  tailCredentialRiskIds: readonly string[]
): Promise<HelixSyncResult | undefined> {
  let plan: HelixReplayPlan;
  let previous: HelixReplayPlan;
  try {
    const checkpoint = {
      revision,
      extractions: new Map(prefix.some(event => event.type === "ingestion.parse.completed")
        ? (await writer.findNodesByLabel("ExtractionRecord")).map(node => [node.stableKey, node] as const) : [])
    };
    plan = await planHelixReplayFromLedger({ ...input, events }, { ...checkpoint, verifyOriginals: true });
    previous = await planHelixReplayFromLedger({ ...input, events: prefix }, { ...checkpoint, verifyOriginals: false });
  } catch (error) {
    if (error instanceof HelixAppendOnlyError) return undefined;
    throw error;
  }
  const newlyHidden = plan.hiddenEvidenceIds.filter((id) => !previous.hiddenEvidenceIds.includes(id));
  const unhidden = previous.hiddenEvidenceIds.filter((id) => !plan.hiddenEvidenceIds.includes(id));
  if (unhidden.length > 0) return undefined;
  const prevGov = buildGovernanceProjection(prefix);
  const nextGov = buildGovernanceProjection(events);
  const activeCredRisk = new Set<string>();
  for (const id of tailCredentialRiskIds) {
    const wasActive = prevGov.evidenceGovernance.get(id)?.currentTags.get("credential_risk")?.status === "active";
    const isActive = nextGov.evidenceGovernance.get(id)?.currentTags.get("credential_risk")?.status === "active";
    if (wasActive && !isActive) return undefined;
    if (isActive) activeCredRisk.add(id);
  }
  const restrictedEvidenceIds = [...new Set([...newlyHidden, ...tailVisibilityIds])];
  const hubOnlyRestrictedIds = [...activeCredRisk].filter((id) => !restrictedEvidenceIds.includes(id));
  return applyTargetedVisibilityDrop(input, writer, previous, plan, {
    restrictedEvidenceIds,
    hubOnlyRestrictedIds
  });
}

async function applyScopedTail(
  input: SyncHelixInput, writer: AppendOnlyHelixWriter,
  prefix: NonNullable<Awaited<ReturnType<typeof readHelixKnowledgePrefix>>>, tail: LedgerTail
): Promise<HelixSyncResult | undefined> {
  if (prefix.previousLag !== prefix.nextLag) {
    throw new HelixAppendOnlyError("Helix ontology checkpoint changes require an explicit ledger rebuild.");
  }
  const before = prefix.records.map(({ event }) => event);
  const tailVisibilityIds = collectVisibilityChangedEvidenceIds(tail.events);
  const tailCredentialRiskIds = collectCredentialRiskChangedEvidenceIds(tail.events);
  if (input.incrementalOnly && tailVisibilityIds.length > 0) {
    throw new HelixAppendOnlyError("Helix visibility changes require an explicit ledger rebuild.");
  }
  const keys = [...new Set(before.flatMap(event => event.type === "ingestion.parse.completed"
    ? [`extraction:${event.payload.evidenceId}:${event.payload.parseJobId}`] : []))];
  const extractions = new Map<string, StoredHelixNode>();
  const extractionGroups = await writer.findNodeGroups(keys.map(stableKey => ({ label: "ExtractionRecord", stableKey })));
  for (const [index, group] of extractionGroups.entries()) {
    if (group[0]) extractions.set(keys[index]!, group[0]);
  }
  const revision = tail.revision - tail.events.length;
  const ordinals = new Map(prefix.records.map(({ event, ordinal }) => [event.id, ordinal]));
  for (const [index, event] of tail.events.entries()) ordinals.set(event.id, revision + index);
  const checkpoint = {
    revision,
    extractions,
    ordinals,
    verifyOriginals: false,
    scoped: true,
    checkpointLag: prefix.nextLag,
    ...(prefix.restrictionEvents === undefined ? {} : { extraRestrictionEvents: prefix.restrictionEvents })
  };
  let previous: HelixReplayPlan;
  let next: HelixReplayPlan;
  try {
    previous = await planHelixReplayFromLedger({ ...input, events: before }, checkpoint);
    next = await planHelixReplayFromLedger({ ...input, events: [...before, ...tail.events] }, { ...checkpoint, verifyOriginals: true });
  } catch (error) {
    if (
      error instanceof HelixAppendOnlyError &&
      (tailVisibilityIds.length > 0 || tailCredentialRiskIds.length > 0) &&
      !input.incrementalOnly
    ) {
      return undefined;
    }
    throw error;
  }
  const newlyHidden = next.hiddenEvidenceIds.filter((id) => !previous.hiddenEvidenceIds.includes(id));
  const newlyHiddenExisting = newlyHidden.filter((id) =>
    before.some((event) => event.type === "evidence.ingested" && event.payload.evidenceId === id)
  );
  const unhidden = previous.hiddenEvidenceIds.filter((id) => !next.hiddenEvidenceIds.includes(id));
  const hasVisibilityChange =
    newlyHiddenExisting.length > 0 ||
    unhidden.length > 0 ||
    tailVisibilityIds.length > 0 ||
    tailCredentialRiskIds.length > 0;
  const scopedPlan: HelixReplayPlan = {
    ...next,
    ledgerEventCount: tail.revision,
    lastEventId: tail.lastEventId,
    watermark: {
      revision: tail.revision, lastAuthorityId: tail.lastEventId, logDigest: tail.logDigest,
      provenance: { sourceId: input.databaseName, sourceEventId: tail.lastEventId, authorityId: tail.lastEventId }
    }
  };
  if (hasVisibilityChange) {
    const hasHardVisibilityChange =
      newlyHiddenExisting.length > 0 || unhidden.length > 0 || tailVisibilityIds.length > 0;
    if (input.incrementalOnly && hasHardVisibilityChange) {
      throw new HelixAppendOnlyError("Helix visibility changes require an explicit ledger rebuild.");
    }
    if (unhidden.length > 0) return undefined;
    const prevGov = buildGovernanceProjection(before);
    const nextGov = buildGovernanceProjection([...before, ...tail.events]);
    const activeCredRisk = new Set<string>();
    for (const id of tailCredentialRiskIds) {
      const wasActive = prevGov.evidenceGovernance.get(id)?.currentTags.get("credential_risk")?.status === "active";
      const isActive = nextGov.evidenceGovernance.get(id)?.currentTags.get("credential_risk")?.status === "active";
      if (wasActive && !isActive) return undefined;
      if (isActive) activeCredRisk.add(id);
    }
    const restrictedEvidenceIds = [...new Set([...newlyHidden, ...tailVisibilityIds])];
    const hubOnlyRestrictedIds = [...activeCredRisk].filter((id) => !restrictedEvidenceIds.includes(id));
    return applyTargetedVisibilityDrop(input, writer, previous, scopedPlan, {
      restrictedEvidenceIds,
      hubOnlyRestrictedIds,
      scopedEvents: [...before, ...tail.events]
    });
  }
  if (await replayRequiresRebuild(writer, previous, next)) {
    throw new HelixAppendOnlyError("Helix projection changes require an explicit ledger rebuild.");
  }
  return writeReplayDelta(input, writer, scopedPlan, previous, true);
}

function collectVisibilityChangedEvidenceIds(events: readonly KnowledgeEvent[]): readonly string[] {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.type === "evidence.quarantined" || event.type === "evidence.tombstoned") {
      ids.add(event.payload.evidenceId);
    }
  }
  return [...ids];
}

function collectCredentialRiskChangedEvidenceIds(events: readonly KnowledgeEvent[]): readonly string[] {
  const ids = new Set<string>();
  for (const event of events) {
    if (
      event.type === "evidence.governance.classified" &&
      event.payload.tags.some((entry) => entry.tag === "credential_risk")
    ) {
      ids.add(event.payload.evidenceId);
    } else if (
      event.type === "evidence.governance.reviewed" &&
      event.payload.decisions.some((decision) => decision.tag === "credential_risk")
    ) {
      ids.add(event.payload.evidenceId);
    }
  }
  return [...ids];
}

async function applyTargetedVisibilityDrop(
  input: SyncHelixInput,
  writer: AppendOnlyHelixWriter,
  previous: HelixReplayPlan,
  plan: HelixReplayPlan,
  context: {
    readonly restrictedEvidenceIds: readonly string[];
    readonly hubOnlyRestrictedIds?: readonly string[];
    readonly scopedEvents?: readonly KnowledgeEvent[];
  }
): Promise<HelixSyncResult | undefined> {
  const prevByKey = new Map(previous.entries.map((entry) => [replayKey(entry), entry]));
  const nextByKey = new Map(plan.entries.map((entry) => [replayKey(entry), entry]));
  const restrictedSet = new Set(context.restrictedEvidenceIds);
  const hubOnlyRestrictedIds = context.hubOnlyRestrictedIds ?? [];
  const hubRestrictedSet = new Set([...context.restrictedEvidenceIds, ...hubOnlyRestrictedIds]);
  const hiddenSet = new Set(plan.hiddenEvidenceIds);

  if (
    input.embeddingCache !== undefined &&
    input.embeddingProvider !== undefined &&
    input.derivativeStore !== undefined &&
    hubRestrictedSet.size > 0
  ) {
    const eventsForEviction =
      context.scopedEvents ??
      ("ledger" in input ? await input.ledger.readAll() : (input.events as readonly KnowledgeEvent[]));
    await evictRestrictedEmbeddingCacheEntries(
      eventsForEviction,
      hubRestrictedSet,
      input.derivativeStore,
      input.embeddingProvider,
      input.embeddingCache
    );
  }

  if (input.embeddingProvider !== undefined && hubOnlyRestrictedIds.length > 0) {
    return undefined;
  }

  const removedNodes: { label: string; stableKey: string }[] = [];
  const removedNodeLookupKeys = new Set<string>();
  const removedNodeStableKeys = new Set<string>();
  const candidatePrunedHubKeys = new Set<string>();
  const preservedProductionKeys = new Set<string>();
  const removedEdges: { edgeLabel: string; stableKey: string; fromLookupKey: string; toLookupKey: string; toStableKey: string }[] = [];
  const supersededNodes: ReplayLogEntry[] = [];

  for (const before of previous.entries) {
    const key = replayKey(before);
    const after = nextByKey.get(key);
    if (after !== undefined && JSON.stringify(before) === JSON.stringify(after)) continue;

    if (after === undefined) {
      if (before.kind === "edge") {
        removedEdges.push({
          edgeLabel: before.edgeLabel,
          stableKey: before.stableKey,
          fromLookupKey: helixNodeLookupKey(before.from.label, before.from.stableKey),
          toLookupKey: helixNodeLookupKey(before.to.label, before.to.stableKey),
          toStableKey: before.to.stableKey
        });
        continue;
      }
      const label = before.kind === "text-span" ? (before.label ?? "TextSpan") : before.label;
      if (label === investigativeProjectionLabel || label === WATERMARK_NODE_LABEL) {
        return undefined;
      }
      if (label === identifierHubLabel) {
        candidatePrunedHubKeys.add(before.stableKey);
        continue;
      }
      if (context.scopedEvents !== undefined && label === "Production") {
        const sourceCollectionId = stringProp(before.properties?.sourceCollectionId);
        const importBatchId = stringProp(before.properties?.importBatchId);
        if (sourceCollectionId !== undefined && importBatchId !== undefined) {
          const otherEvidenceIds = [...new Set(
            context.scopedEvents.flatMap((event) =>
              event.type === "ingestion.evidence.linked" &&
              event.payload.sourceCollectionId === sourceCollectionId &&
              event.payload.importBatchId === importBatchId &&
              !hiddenSet.has(event.payload.evidenceId) &&
              !restrictedSet.has(event.payload.evidenceId)
                ? [event.payload.evidenceId]
                : []
            )
          )];
          if (otherEvidenceIds.length > 0) {
            let hasSurvivingDocument = false;
            for (let start = 0; start < otherEvidenceIds.length; start += 64) {
              const slice = otherEvidenceIds.slice(start, start + 64);
              const docGroups = await writer.findNodeGroups(
                slice.map((id) => ({ label: "Document", stableKey: `doc:${id}` }))
              );
              if (docGroups.some((group) => group.length > 0)) {
                hasSurvivingDocument = true;
                break;
              }
            }
            if (hasSurvivingDocument) {
              preservedProductionKeys.add(before.stableKey);
              continue;
            }
          }
        }
      }
      removedNodes.push({ label, stableKey: before.stableKey });
      removedNodeLookupKeys.add(helixNodeLookupKey(label, before.stableKey));
      removedNodeStableKeys.add(before.stableKey);
      continue;
    }

    if (
      after.kind === "node" &&
      before.kind === "node" &&
      after.provenance.sourceId === before.provenance.sourceId &&
      after.supersedesAuthorityIds?.includes(before.provenance.authorityId)
    ) {
      const stored = await writer.findNodeByStableKey(before.label, before.stableKey);
      if (
        stored !== undefined &&
        !replayPropertiesMatch(before, stored) &&
        !replayPropertiesMatch(after, stored)
      ) {
        return undefined;
      }
      supersededNodes.push(after);
      continue;
    }

    return undefined;
  }

  const standaloneRemovedEdges: HelixEdgeKeySelector[] = [];
  const droppedHubEdgeKeys = new Set<string>();
  const affectedHubKeys = new Set<string>();
  for (const edge of removedEdges) {
    if (edge.edgeLabel === linkedToHubEdgeLabel) {
      affectedHubKeys.add(edge.toStableKey);
      droppedHubEdgeKeys.add(edge.stableKey);
    }
    if (removedNodeLookupKeys.has(edge.fromLookupKey) || removedNodeLookupKeys.has(edge.toLookupKey)) {
      continue;
    }
    if (edge.edgeLabel === "PRODUCED" && preservedProductionKeys.has(edge.toStableKey)) {
      continue;
    }
    standaloneRemovedEdges.push({ edgeLabel: edge.edgeLabel, stableKey: edge.stableKey });
  }

  if (hubRestrictedSet.size > 0 || candidatePrunedHubKeys.size > 0 || removedNodeStableKeys.size > 0) {
    const existingHubEdges = await readAllEdgesByLabelPaginated(
      input.transport,
      input.databaseName,
      linkedToHubEdgeLabel,
      DEFAULT_ONTOLOGY_WORKSPACE_PAGE_SIZE
    );
    for (const edge of existingHubEdges) {
      const edgeEvidenceId = stringProp(edge.properties.evidenceId);
      const edgeSourceId = stringProp(edge.properties.sourceId);
      const fromRemoved = edge.fromStableKey !== undefined && removedNodeStableKeys.has(edge.fromStableKey);
      const matchesRestricted =
        (edgeEvidenceId !== undefined && hubRestrictedSet.has(edgeEvidenceId)) ||
        (edgeSourceId !== undefined && hubRestrictedSet.has(edgeSourceId));
      if (!matchesRestricted && !fromRemoved) continue;
      if (edge.toStableKey !== undefined) {
        affectedHubKeys.add(edge.toStableKey);
      }
      if (!droppedHubEdgeKeys.has(edge.stableKey)) {
        droppedHubEdgeKeys.add(edge.stableKey);
        standaloneRemovedEdges.push({ edgeLabel: linkedToHubEdgeLabel, stableKey: edge.stableKey });
      }
    }
  }

  const nodeFilters: HelixPropertyFilter[] = [];
  if (context.restrictedEvidenceIds.length > 0) {
    for (const label of EVIDENCE_DERIVED_NODE_LABELS) {
      nodeFilters.push({ label, property: "evidenceId", values: context.restrictedEvidenceIds });
      nodeFilters.push({ label, property: "sourceId", values: context.restrictedEvidenceIds });
    }
  }
  const removedKeysByLabel = new Map<string, string[]>();
  for (const { label, stableKey } of removedNodes) {
    const list = removedKeysByLabel.get(label);
    if (list) list.push(stableKey);
    else removedKeysByLabel.set(label, [stableKey]);
  }
  for (const [label, values] of removedKeysByLabel.entries()) {
    nodeFilters.push({ label, property: "stableKey", values });
  }

  await writer.ensureEqualityIndexes();
  await writer.ensureRangeIndexes();
  if (nodeFilters.length > 0 || standaloneRemovedEdges.length > 0) {
    const dropResult = await writer.dropDerivedElements({
      databaseName: input.databaseName,
      nodeFilters,
      edgeSelectors: standaloneRemovedEdges,
      verifyZeroNodeFilters: nodeFilters
    });
    if (!dropResult.verifiedClean) {
      return undefined;
    }
  }

  const additions = plan.entries.filter((entry) => !prevByKey.has(replayKey(entry)));

  if (hubRestrictedSet.size > 0 || affectedHubKeys.size > 0 || candidatePrunedHubKeys.size > 0) {
    const remainingHubEdges = await readAllEdgesByLabelPaginated(
      input.transport,
      input.databaseName,
      linkedToHubEdgeLabel,
      DEFAULT_ONTOLOGY_WORKSPACE_PAGE_SIZE
    );
    const stillReferencedHubKeys = new Set<string>();
    for (const edge of remainingHubEdges) {
      const edgeEvidenceId = stringProp(edge.properties.evidenceId);
      const edgeSourceId = stringProp(edge.properties.sourceId);
      if (
        droppedHubEdgeKeys.has(edge.stableKey) ||
        (edgeEvidenceId !== undefined && hubRestrictedSet.has(edgeEvidenceId)) ||
        (edgeSourceId !== undefined && hubRestrictedSet.has(edgeSourceId))
      ) {
        return undefined;
      }
      if (edge.toStableKey !== undefined) {
        stillReferencedHubKeys.add(edge.toStableKey);
      }
    }
    for (const addition of additions) {
      if (addition.kind === "edge" && addition.edgeLabel === linkedToHubEdgeLabel) {
        stillReferencedHubKeys.add(addition.to.stableKey);
      }
    }
    const orphanedHubKeys = [...new Set([...affectedHubKeys, ...candidatePrunedHubKeys])].filter(
      (hubKey) => !stillReferencedHubKeys.has(hubKey)
    );
    if (orphanedHubKeys.length > 0) {
      const hubFilters: HelixPropertyFilter[] = [
        { label: identifierHubLabel, property: "stableKey", values: orphanedHubKeys }
      ];
      const hubDropResult = await writer.dropDerivedElements({
        databaseName: input.databaseName,
        nodeFilters: hubFilters,
        verifyZeroNodeFilters: hubFilters
      });
      if (!hubDropResult.verifiedClean) {
        return undefined;
      }
    }
  }

  const updated = supersededNodes.length > 0 ? await writer.writeBatch(supersededNodes) : [];
  const added = additions.length > 0 ? await writer.writeDelta(additions) : [];
  if (additions.some((entry) => entry.kind === "text-span")) {
    await writer.ensureTextIndexes();
  }
  await writer.ensureVectorIndexes();
  await writer.appendWatermark(plan.watermark);
  await writer.pruneSupersededWatermarks(plan.watermark.revision);

  const nodesInserted =
    updated.filter((write, i) => write.inserted && supersededNodes[i]?.kind !== "edge").length +
    added.filter((write, i) => write.inserted && additions[i]?.kind !== "edge").length;
  const nodesSuperseded =
    updated.filter((write) => write.superseded).length +
    added.filter((write) => write.superseded).length;
  const edgesInserted =
    updated.filter((write, i) => write.inserted && supersededNodes[i]?.kind === "edge").length +
    added.filter((write, i) => write.inserted && additions[i]?.kind === "edge").length;

  return Object.freeze({
    databaseName: input.databaseName,
    endpoint: input.transport.endpoint,
    ledgerEventCount: plan.ledgerEventCount,
    lastEventId: plan.lastEventId,
    nodesInserted,
    nodesSuperseded,
    edgesInserted,
    documents: plan.documents
  });
}

async function writeReplayDelta(
  input: SyncHelixInput, writer: AppendOnlyHelixWriter, plan: HelixReplayPlan,
  previous: HelixReplayPlan | undefined, hasWatermark: boolean
): Promise<HelixSyncResult> {
  await writer.ensureEqualityIndexes();
  await writer.ensureRangeIndexes();
  const priorEntries = new Map(previous?.entries.map(entry => [replayKey(entry), JSON.stringify(entry)]));
  const delta = plan.entries.filter(entry => priorEntries.get(replayKey(entry)) !== JSON.stringify(entry));
  const needsIndex = !hasWatermark || delta.some(entry => entry.kind === "text-span");
  const updates = delta.filter(entry => priorEntries.has(replayKey(entry)));
  const additions = delta.filter(entry => !priorEntries.has(replayKey(entry)));
  const updated = updates.length > 0 ? await writer.writeBatch(updates) : [];
  const added = additions.length > 0 ? await writer.writeDelta(additions) : [];
  let updateIndex = 0;
  let additionIndex = 0;
  const writes = delta.map(entry => priorEntries.has(replayKey(entry))
    ? updated[updateIndex++]! : added[additionIndex++]!);
  const nodesInserted = writes.filter((write, i) => write.inserted && delta[i]?.kind !== "edge").length;
  const nodesSuperseded = writes.filter(write => write.superseded).length;
  const edgesInserted = writes.filter((write, i) => write.inserted && delta[i]?.kind === "edge").length;
  if (needsIndex) {
    await writer.ensureTextIndexes();
    await writer.ensureVectorIndexes();
  } else {
    await writer.ensureVectorIndexes();
  }
  await writer.appendWatermark(plan.watermark);
  await writer.pruneSupersededWatermarks(plan.watermark.revision);

  return Object.freeze({
    databaseName: input.databaseName,
    endpoint: input.transport.endpoint,
    ledgerEventCount: plan.ledgerEventCount,
    lastEventId: plan.lastEventId,
    nodesInserted,
    nodesSuperseded,
    edgesInserted,
    documents: plan.documents
  });
}

function replayKey(entry: ReplayLogEntry): string {
  return JSON.stringify(entry.kind === "edge"
    ? ["edge", entry.edgeLabel, entry.stableKey]
    : ["node", entry.label ?? "TextSpan", entry.stableKey]);
}

function replayPropertiesMatch(entry: ReplayLogEntry, stored: StoredHelixNode | StoredHelixEdge): boolean {
  const prepared = entry.kind === "text-span" ? prepareTextSpanNode(entry) : entry;
  const provenance = extractElementProvenance(stored.properties);
  if (provenance === undefined || !provenanceRecordsEqual(provenance, prepared.provenance)) {
    return false;
  }
  if (!Object.entries(prepared.properties ?? {}).every(([key, value]) => stored.properties[key] === value)) {
    return false;
  }
  if (entry.kind !== "edge" && "vectors" in prepared && prepared.vectors !== undefined) {
    const storedVectors = "vectors" in stored ? stored.vectors : undefined;
    for (const [key, value] of Object.entries(prepared.vectors)) {
      const actual = storedVectors?.[key];
      if (actual === undefined || !f32ArraysEqual(actual, value)) {
        return false;
      }
    }
  }
  return true;
}

async function replayRequiresRebuild(
  writer: AppendOnlyHelixWriter, previous: HelixReplayPlan, next: HelixReplayPlan
): Promise<boolean> {
  const nextByKey = new Map(next.entries.map((entry) => [replayKey(entry), entry]));
  let rebuild = false;
  for (const before of previous.entries) {
    const after = nextByKey.get(replayKey(before));
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    const stored = before.kind === "edge"
      ? await writer.findEdgeByStableKey(before.edgeLabel, before.stableKey)
      : await writer.findNodeByStableKey(before.label ?? "TextSpan", before.stableKey);
    if (stored !== undefined && !replayPropertiesMatch(before, stored) &&
        (after === undefined || !replayPropertiesMatch(after, stored))) {
      throw new HelixAppendOnlyError("Refusing to advance the Helix watermark past conflicting replay provenance or properties.");
    }
    if (after?.kind === "node" && before.kind === "node" &&
        after.provenance.sourceId === before.provenance.sourceId &&
        after.supersedesAuthorityIds?.includes(before.provenance.authorityId)) continue;
    rebuild = true;
  }
  return rebuild;
}

export function rebuildHelixFromLedger(input: HelixReplayInput): Promise<HelixRebuildResult> {
  return serializeProjectionWrite(input, () => rebuildProjection(input));
}

async function rebuildProjection(input: HelixReplayInput): Promise<HelixRebuildResult> {
  const vectorIndexes = vectorIndexesForProvider(input.embeddingProvider);
  const writer = createCestusHelixWriter(input.transport, input.databaseName, { vectorIndexes });
  const rebuildOptions = await resolveVectorIndexRebuildOptions(writer, input.embeddingProvider);
  const plan = await planHelixReplayFromLedger(input);
  if (
    input.embeddingCache !== undefined &&
    input.embeddingProvider !== undefined &&
    input.derivativeStore !== undefined
  ) {
    const parsedEvents: KnowledgeEvent[] = [];
    for (const candidate of input.events) {
      const parsed = validateKnowledgeEvent(candidate);
      if (parsed.success) parsedEvents.push(parsed.data);
    }
    const restrictedIds = new Set<string>([
      ...modelInputRestrictedEvidenceIds(parsedEvents),
      ...plan.hiddenEvidenceIds
    ]);
    if (restrictedIds.size > 0) {
      await evictRestrictedEmbeddingCacheEntries(
        parsedEvents,
        restrictedIds,
        input.derivativeStore,
        input.embeddingProvider,
        input.embeddingCache
      );
    }
  }
  const fingerprint = await writer.rebuild(input.databaseName, plan.entries, plan.watermark, rebuildOptions);

  return Object.freeze({
    databaseName: input.databaseName,
    endpoint: input.transport.endpoint,
    ledgerEventCount: plan.ledgerEventCount,
    lastEventId: plan.lastEventId,
    fingerprint,
    documents: plan.documents,
    hiddenEvidenceIds: plan.hiddenEvidenceIds,
    ...(input.embeddingProvider === undefined
      ? {}
      : {
          embeddingModelId: input.embeddingProvider.modelId,
          embeddingDimensions: input.embeddingProvider.dimensions,
          ...(input.embeddingProvider.maxInputChars === undefined
            ? {}
            : { embeddingMaxInputChars: input.embeddingProvider.maxInputChars })
        })
  });
}

function vectorIndexesForProvider(
  provider: LocalEmbeddingProvider | undefined
): readonly NodeVectorIndexSpec[] {
  if (provider === undefined) return Object.freeze([]);
  validateEmbeddingProviderIdentity(provider);
  return Object.freeze([cestusPassageVectorIndexSpec(provider.dimensions)]);
}

async function resolveVectorIndexRebuildOptions(
  writer: AppendOnlyHelixWriter,
  provider: LocalEmbeddingProvider | undefined
): Promise<RebuildOptions | undefined> {
  const priorMarker = await writer.findNodeByStableKey(investigativeProjectionLabel, investigativeProjectionKey);
  if (priorMarker === undefined) return undefined;
  const priorModelId = stringProp(priorMarker.properties.embeddingModelId);
  const priorDimensions = numberProp(priorMarker.properties.embeddingDimensions);
  if (priorDimensions === undefined) return undefined;
  if (provider === undefined) {
    return {
      dropUnusedVectorIndexes: [cestusPassageVectorIndexSpec(priorDimensions)]
    };
  }
  const modelChanged = priorModelId !== undefined && priorModelId !== provider.modelId;
  const dimensionsChanged = priorDimensions !== provider.dimensions;
  if (!modelChanged && !dimensionsChanged) return undefined;
  return {
    recreateVectorIndexes: true,
    previousVectorIndexes: [cestusPassageVectorIndexSpec(priorDimensions)]
  };
}

interface EmbeddingRestrictionSet {
  readonly restrictedEvidenceIds: ReadonlySet<string>;
  readonly restrictedSourceContentHashes: ReadonlySet<string>;
  readonly restrictedTextHashes: ReadonlySet<string>;
  readonly restrictedSegmentHashes: ReadonlySet<string>;
}

async function buildEmbeddingRestrictionSet(
  events: readonly KnowledgeEvent[],
  hiddenEvidenceIds: ReadonlySet<string>,
  derivativeStore: ReadOnlyBlobStore | undefined,
  extraRestrictionEvents?: readonly KnowledgeEvent[]
): Promise<EmbeddingRestrictionSet> {
  let restrictionEvents: readonly KnowledgeEvent[] = events;
  if (extraRestrictionEvents !== undefined && extraRestrictionEvents.length > 0) {
    const merged: KnowledgeEvent[] = [];
    const seenIds = new Set<string>();
    for (const event of extraRestrictionEvents) {
      if (seenIds.has(event.id)) continue;
      seenIds.add(event.id);
      merged.push(event);
    }
    for (const event of events) {
      if (seenIds.has(event.id)) continue;
      seenIds.add(event.id);
      merged.push(event);
    }
    restrictionEvents = merged;
  }
  const restrictedEvidenceIds = new Set<string>([
    ...modelInputRestrictedEvidenceIds(restrictionEvents),
    ...hiddenEvidenceIds
  ]);
  const restrictionGovernance = buildGovernanceProjection(restrictionEvents);
  for (const [evidenceId, state] of restrictionGovernance.evidenceGovernance.entries()) {
    if (state.tombstoned || state.quarantined || state.currentTags.get("credential_risk")?.status === "active") {
      restrictedEvidenceIds.add(evidenceId);
    }
  }
  const restrictedSourceContentHashes = new Set<string>();
  const restrictedExtractionHashes = new Set<ContentHash>();
  for (const event of restrictionEvents) {
    if (event.type === "evidence.ingested" && restrictedEvidenceIds.has(event.payload.evidenceId)) {
      restrictedSourceContentHashes.add(event.payload.contentHash);
    } else if (
      event.type === "ingestion.parse.completed" &&
      event.payload.outputMediaType === extractionMediaType &&
      restrictedEvidenceIds.has(event.payload.evidenceId)
    ) {
      restrictedExtractionHashes.add(event.payload.outputHash as ContentHash);
    }
  }
  const restrictedTextHashes = new Set<string>();
  const restrictedSegmentHashes = new Set<string>();
  if (derivativeStore !== undefined) {
    for (const outputHash of restrictedExtractionHashes) {
      let artifact: ExtractionArtifact;
      try {
        const rawBytes = await derivativeStore.get(outputHash);
        artifact = extractionArtifactSchema.parse(JSON.parse(rawBytes.toString("utf8")));
      } catch (error) {
        throw new Error(
          "Restricted evidence extraction could not be read or parsed; failing closed before embedding.",
          { cause: error }
        );
      }
      if (artifact.text.length > 0) {
        restrictedTextHashes.add(textContentHash(artifact.text));
        const normalized = normalizedTextContentHash(artifact.text);
        if (normalized !== undefined) restrictedTextHashes.add(normalized);
        for (const hash of modelInputSegmentHashesForText(artifact.text)) {
          restrictedSegmentHashes.add(hash);
        }
      }
      for (const passage of artifact.passages) {
        if (passage.text.length === 0) continue;
        restrictedTextHashes.add(textContentHash(passage.text));
        const normalized = normalizedTextContentHash(passage.text);
        if (normalized !== undefined) restrictedTextHashes.add(normalized);
        for (const hash of modelInputSegmentHashesForText(passage.text)) {
          restrictedSegmentHashes.add(hash);
        }
      }
    }
  }
  return {
    restrictedEvidenceIds,
    restrictedSourceContentHashes,
    restrictedTextHashes,
    restrictedSegmentHashes
  };
}

async function attachPassageEmbeddings(
  entries: ReplayLogEntry[],
  pending: readonly { readonly entryIndex: number; readonly cacheKey: string; readonly text: string }[],
  provider: LocalEmbeddingProvider,
  cache: ContentAddressedEmbeddingCache | undefined
): Promise<void> {
  const vectorsByKey = new Map<string, readonly number[]>();
  const missOrder: Array<{ readonly cacheKey: string; readonly text: string }> = [];
  const missSeen = new Set<string>();

  for (const item of pending) {
    if (vectorsByKey.has(item.cacheKey) || missSeen.has(item.cacheKey)) continue;
    if (cache !== undefined) {
      const cached = await cache.get(item.cacheKey, provider.dimensions);
      if (cached !== undefined) {
        vectorsByKey.set(item.cacheKey, Object.freeze(Array.from(cached)));
        continue;
      }
    }
    missSeen.add(item.cacheKey);
    missOrder.push({ cacheKey: item.cacheKey, text: item.text });
  }

  if (missOrder.length > 0) {
    const embedded = await embedBatchValidated(
      provider,
      missOrder.map((item) => item.text)
    );
    for (let index = 0; index < missOrder.length; index += 1) {
      const item = missOrder[index]!;
      const vector = embedded[index]!;
      if (cache !== undefined) {
        await cache.set(item.cacheKey, vector);
      }
      vectorsByKey.set(item.cacheKey, Object.freeze(Array.from(vector)));
    }
  }

  for (const item of pending) {
    const vector = vectorsByKey.get(item.cacheKey);
    const entry = entries[item.entryIndex];
    if (vector === undefined || entry === undefined || entry.kind !== "text-span") continue;
    entries[item.entryIndex] = {
      ...entry,
      vectors: {
        ...(entry.vectors ?? {}),
        [CESTUS_PASSAGE_VECTOR_PROPERTY]: vector
      }
    };
  }
}

async function evictRestrictedEmbeddingCacheEntries(
  events: readonly KnowledgeEvent[],
  restrictedEvidenceIds: ReadonlySet<string>,
  derivativeStore: ReadOnlyBlobStore,
  provider: LocalEmbeddingProvider,
  cache: ContentAddressedEmbeddingCache
): Promise<void> {
  const keysToEvict = new Set<string>();
  for (const event of events) {
    if (
      event.type !== "ingestion.parse.completed" ||
      event.payload.outputMediaType !== extractionMediaType ||
      !restrictedEvidenceIds.has(event.payload.evidenceId)
    ) {
      continue;
    }
    try {
      const rawBytes = await derivativeStore.get(event.payload.outputHash as ContentHash);
      const artifact = extractionArtifactSchema.parse(JSON.parse(rawBytes.toString("utf8")));
      for (let passageIndex = 0; passageIndex < artifact.passages.length; passageIndex += 1) {
        const passage = artifact.passages[passageIndex]!;
        keysToEvict.add(
          computePassageEmbeddingCacheKey({
            modelId: provider.modelId,
            dimensions: provider.dimensions,
            extractionContentHash: event.payload.outputHash,
            passageIndex,
            text: passage.text
          })
        );
        if (provider.maxInputChars !== undefined) {
          keysToEvict.add(
            computePassageEmbeddingCacheKey({
              modelId: provider.modelId,
              dimensions: provider.dimensions,
              extractionContentHash: event.payload.outputHash,
              passageIndex,
              text: passage.text,
              maxInputChars: provider.maxInputChars
            })
          );
        }
      }
    } catch {
      continue;
    }
  }
  if (keysToEvict.size > 0) {
    await cache.deleteMany(keysToEvict);
  }
}

async function readAllNodesByLabelPaginated(
  transport: HelixGraphTransport,
  databaseName: string,
  label: string,
  pageSize: number
): Promise<readonly StoredHelixNode[]> {
  if (!transport.findNodesByLabelPage) {
    return await transport.findNodesByLabel(databaseName, label);
  }
  const collected: StoredHelixNode[] = [];
  let afterStableKey: string | undefined;
  while (true) {
    const page = await transport.findNodesByLabelPage(databaseName, label, {
      limit: pageSize,
      ...(afterStableKey === undefined ? {} : { afterStableKey })
    });
    if (page.length === 0) break;
    collected.push(...page);
    if (page.length < pageSize) break;
    const nextCursor = page.at(-1)!.stableKey;
    if (afterStableKey !== undefined && nextCursor <= afterStableKey) break;
    afterStableKey = nextCursor;
  }
  return collected;
}

async function readAllEdgesByLabelPaginated(
  transport: HelixGraphTransport,
  databaseName: string,
  edgeLabel: string,
  pageSize: number
): Promise<readonly StoredHelixEdge[]> {
  if (!transport.findEdgesByLabelPage) {
    return await transport.findEdgesByLabel(databaseName, edgeLabel);
  }
  const collected: StoredHelixEdge[] = [];
  let afterStableKey: string | undefined;
  while (true) {
    const page = await transport.findEdgesByLabelPage(databaseName, edgeLabel, {
      limit: pageSize,
      ...(afterStableKey === undefined ? {} : { afterStableKey })
    });
    if (page.length === 0) break;
    collected.push(...page);
    if (page.length < pageSize) break;
    const nextCursor = page.at(-1)!.stableKey;
    if (afterStableKey !== undefined && nextCursor <= afterStableKey) break;
    afterStableKey = nextCursor;
  }
  return collected;
}

function decodeOntologyPassageNode(passageNode: StoredHelixNode): OntologyPassageReadDto | undefined {
  const evidenceId = stringProp(passageNode.properties.evidenceId) ?? stringProp(passageNode.properties.sourceId);
  const contentHash = hashProp(passageNode.properties.contentHash);
  const locator = stringProp(passageNode.properties.locator);
  const text = stringProp(passageNode.properties.text);
  const spanHash = hashProp(passageNode.properties.spanHash);
  const extractionId = stringProp(passageNode.properties.extractionId);
  const authorityEventId = stringProp(passageNode.properties.authorityId);
  const passageIndex = numberProp(passageNode.properties.passageIndex) ?? 0;

  if (
    evidenceId === undefined ||
    contentHash === undefined ||
    locator === undefined ||
    text === undefined ||
    spanHash === undefined ||
    extractionId === undefined ||
    authorityEventId === undefined
  ) {
    return undefined;
  }

  return {
    evidenceId,
    contentHash,
    locator,
    text,
    spanHash,
    passageIndex,
    extractionId,
    authorityEventId
  };
}

export async function readOntologyWorkspaceFromHelix(
  input: ReadOntologyFromHelixInput
): Promise<OntologyWorkspaceReadDto> {
  const includePassages = input.includePassages !== false;
  const passagePageSize = input.passagePageSize ?? DEFAULT_ONTOLOGY_WORKSPACE_PAGE_SIZE;
  const maxPassages = input.maxPassages ?? DEFAULT_ONTOLOGY_WORKSPACE_MAX_PASSAGES;
  const maxPassagesPerDocument = input.maxPassagesPerDocument;
  if (!Number.isSafeInteger(passagePageSize) || passagePageSize < 1) {
    throw new Error("passagePageSize must be a positive safe integer.");
  }
  if (!Number.isSafeInteger(maxPassages) || maxPassages < 0) {
    throw new Error("maxPassages must be a non-negative safe integer.");
  }
  if (
    maxPassagesPerDocument !== undefined &&
    (!Number.isSafeInteger(maxPassagesPerDocument) || maxPassagesPerDocument < 0)
  ) {
    throw new Error("maxPassagesPerDocument must be a non-negative safe integer.");
  }

  const health = await input.transport.healthCheck();
  if (!health.ok || !health.ready) {
    throw new HelixUnavailableError(
      `HelixDB at ${input.transport.endpoint} is unavailable (${health.detail ?? `status=${health.statusCode}`}).`
    );
  }

  const ledgerEvents = await input.ledger.readAll();

  const writer = createCestusHelixWriter(input.transport, input.databaseName);
  const watermark = await writer.readLatestWatermark();
  assertHelixWatermarkCurrent(input.databaseName, ledgerWatermarkFromEvents(ledgerEvents), watermark);
  await assertHelixProjectionVersion(writer, watermark?.revision ?? 0);

  const labelPageSize = DEFAULT_ONTOLOGY_WORKSPACE_PAGE_SIZE;
  const [agencyNodes, documentNodes, extractionNodes, entityNodes, assertionNodes, relationshipEdges] =
    await Promise.all([
      readAllNodesByLabelPaginated(input.transport, input.databaseName, "Agency", labelPageSize),
      readAllNodesByLabelPaginated(input.transport, input.databaseName, "Document", labelPageSize),
      readAllNodesByLabelPaginated(input.transport, input.databaseName, "ExtractionRecord", labelPageSize),
      Promise.all(
        helixEntityLabels.map((label) =>
          readAllNodesByLabelPaginated(input.transport, input.databaseName, label, labelPageSize)
        )
      ).then((rows) => rows.flat()),
      readAllNodesByLabelPaginated(input.transport, input.databaseName, "Assertion", labelPageSize),
      readAllEdgesByLabelPaginated(input.transport, input.databaseName, "RELATES_TO", labelPageSize)
    ]);

  const latestExtractionByEvidence = new Map<string, StoredHelixNode>();
  for (const extractionNode of extractionNodes) {
    const evidenceId = stringProp(extractionNode.properties.evidenceId);
    if (evidenceId === undefined) continue;
    const ordinal = numberProp(extractionNode.properties.ordinal) ?? 0;
    const prev = latestExtractionByEvidence.get(evidenceId);
    const prevOrdinal = prev === undefined ? -1 : (numberProp(prev.properties.ordinal) ?? 0);
    const failed = extractionNode.properties.extractionStatus === "parse-failed";
    const prevFailed = prev?.properties.extractionStatus === "parse-failed";
    if (prev === undefined || (failed === prevFailed ? ordinal >= prevOrdinal : !failed)) {
      latestExtractionByEvidence.set(evidenceId, extractionNode);
    }
  }

  const orderedDocEntries = documentNodes
    .map((docNode) => {
      const evidenceId = stringProp(docNode.properties.evidenceId) ?? stringProp(docNode.properties.sourceId);
      const contentHash = hashProp(docNode.properties.contentHash);
      const authorityEventId = stringProp(docNode.properties.authorityId);
      if (evidenceId === undefined || contentHash === undefined || authorityEventId === undefined) {
        return undefined;
      }
      return { docNode, evidenceId, contentHash, authorityEventId };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    .sort((left, right) => left.evidenceId.localeCompare(right.evidenceId));

  const passagesByEvidence = new Map<string, OntologyPassageReadDto[]>();
  const truncatedDocumentIds = new Set<string>();
  let anyPassagesTruncated = false;

  if (includePassages && maxPassages > 0 && (maxPassagesPerDocument === undefined || maxPassagesPerDocument > 0)) {
    if (input.transport.findNodesByPropertyPage !== undefined) {
      let totalKept = 0;
      for (const { evidenceId } of orderedDocEntries) {
        const latestExtraction = latestExtractionByEvidence.get(evidenceId);
        const latestExtractionId =
          latestExtraction === undefined ? undefined : stringProp(latestExtraction.properties.extractionId);
        const storedPassageCount =
          latestExtraction === undefined ? undefined : numberProp(latestExtraction.properties.passageCount);
        const statusFromNode =
          latestExtraction === undefined ? undefined : stringProp(latestExtraction.properties.extractionStatus);
        if (
          statusFromNode === "parse-failed" ||
          (storedPassageCount === 0 && latestExtraction?.properties.unextracted === true)
        ) {
          continue;
        }
        const remainingGlobal = maxPassages - totalKept;
        const docCap =
          maxPassagesPerDocument === undefined
            ? remainingGlobal
            : Math.min(maxPassagesPerDocument, remainingGlobal);
        if (docCap <= 0) {
          if (storedPassageCount === undefined || storedPassageCount > 0) {
            truncatedDocumentIds.add(evidenceId);
            anyPassagesTruncated = true;
          }
          continue;
        }
        const list: OntologyPassageReadDto[] = [];
        const property = latestExtractionId !== undefined ? "extractionId" : "evidenceId";
        const value = latestExtractionId !== undefined ? latestExtractionId : evidenceId;
        let afterStableKey: string | undefined;
        while (true) {
          const docRemaining = docCap - list.length;
          if (docRemaining <= 0) break;
          const fetchLimit = Math.min(passagePageSize, docRemaining + 1);
          const page = await input.transport.findNodesByPropertyPage(input.databaseName, "Passage", {
            property,
            value,
            limit: fetchLimit,
            ...(afterStableKey === undefined ? {} : { afterStableKey })
          });
          if (page.length === 0) break;
          let hitCap = false;
          for (const node of page) {
            const decoded = decodeOntologyPassageNode(node);
            if (decoded === undefined || decoded.evidenceId !== evidenceId) continue;
            if (latestExtractionId !== undefined && decoded.extractionId !== latestExtractionId) continue;
            if (list.length >= docCap) {
              hitCap = true;
              break;
            }
            list.push(decoded);
          }
          if (hitCap) {
            truncatedDocumentIds.add(evidenceId);
            anyPassagesTruncated = true;
            break;
          }
          if (page.length < fetchLimit) break;
          const nextCursor = page.at(-1)!.stableKey;
          if (afterStableKey !== undefined && nextCursor <= afterStableKey) {
            truncatedDocumentIds.add(evidenceId);
            anyPassagesTruncated = true;
            break;
          }
          afterStableKey = nextCursor;
        }
        totalKept += list.length;
        if (list.length > 0) {
          passagesByEvidence.set(evidenceId, list);
        }
      }
    } else if (input.transport.findNodesByLabelPage !== undefined) {
      const maxScan = Math.max(maxPassages * 4, 10_000);
      let totalKept = 0;
      let totalScanned = 0;
      let afterStableKey: string | undefined;
      while (true) {
        const page = await input.transport.findNodesByLabelPage(input.databaseName, "Passage", {
          limit: passagePageSize,
          ...(afterStableKey === undefined ? {} : { afterStableKey })
        });
        if (page.length === 0) break;
        for (const node of page) {
          totalScanned += 1;
          const decoded = decodeOntologyPassageNode(node);
          if (decoded === undefined) continue;
          const latestExtraction = latestExtractionByEvidence.get(decoded.evidenceId);
          const latestExtractionId =
            latestExtraction === undefined ? undefined : stringProp(latestExtraction.properties.extractionId);
          if (latestExtractionId !== undefined && decoded.extractionId !== latestExtractionId) continue;
          const list = passagesByEvidence.get(decoded.evidenceId) ?? [];
          if (
            totalKept >= maxPassages ||
            (maxPassagesPerDocument !== undefined && list.length >= maxPassagesPerDocument)
          ) {
            truncatedDocumentIds.add(decoded.evidenceId);
            anyPassagesTruncated = true;
            continue;
          }
          list.push(decoded);
          passagesByEvidence.set(decoded.evidenceId, list);
          totalKept += 1;
        }
        if (totalKept >= maxPassages || totalScanned >= maxScan) {
          if (page.length === passagePageSize) {
            anyPassagesTruncated = true;
          }
          break;
        }
        if (page.length < passagePageSize) break;
        const nextCursor = page.at(-1)!.stableKey;
        if (afterStableKey !== undefined && nextCursor <= afterStableKey) {
          anyPassagesTruncated = true;
          break;
        }
        afterStableKey = nextCursor;
      }
    } else {
      const allPassageNodes = await writer.findNodesByLabel("Passage");
      let totalKept = 0;
      for (const passageNode of allPassageNodes) {
        const decoded = decodeOntologyPassageNode(passageNode);
        if (decoded === undefined) continue;
        const latestExtraction = latestExtractionByEvidence.get(decoded.evidenceId);
        const latestExtractionId =
          latestExtraction === undefined ? undefined : stringProp(latestExtraction.properties.extractionId);
        if (latestExtractionId !== undefined && decoded.extractionId !== latestExtractionId) continue;
        const list = passagesByEvidence.get(decoded.evidenceId) ?? [];
        if (
          totalKept >= maxPassages ||
          (maxPassagesPerDocument !== undefined && list.length >= maxPassagesPerDocument)
        ) {
          truncatedDocumentIds.add(decoded.evidenceId);
          anyPassagesTruncated = true;
          continue;
        }
        list.push(decoded);
        passagesByEvidence.set(decoded.evidenceId, list);
        totalKept += 1;
      }
    }
  }

  const finalWatermark = await writer.readLatestWatermark();
  assertHelixWatermarkCurrent(input.databaseName, ledgerWatermarkFromEvents(await input.ledger.readAll()), watermark);
  assertHelixWatermarkCurrent(input.databaseName, ledgerWatermarkFromEvents(ledgerEvents), finalWatermark);
  if (entityNodes.some((node) => typeof node.properties.entityType === "string" &&
      node.label !== helixEntityLabel(node.properties.entityType)) ||
      agencyNodes.some((node) => node.properties.role === "producer" && typeof node.properties.producerAgencyId !== "string")) {
    throw new HelixUnavailableError("The Helix ontology uses an older schema and requires a ledger rebuild.");
  }

  const agencyNameById = new Map<string, string>();
  for (const agencyNode of agencyNodes) {
    const agencyId = stringProp(agencyNode.properties.producerAgencyId);
    const name = stringProp(agencyNode.properties.name);
    if (agencyId !== undefined && name !== undefined) {
      agencyNameById.set(agencyId, name);
    }
  }

  const documents: OntologyDocumentReadDto[] = [];
  for (const { docNode, evidenceId, contentHash, authorityEventId } of orderedDocEntries) {
    const mediaType = stringProp(docNode.properties.mediaType) ?? "application/octet-stream";
    const latestExtraction = latestExtractionByEvidence.get(evidenceId);
    const latestExtractionId = latestExtraction === undefined ? undefined : stringProp(latestExtraction.properties.extractionId);
    const rawPassages = (passagesByEvidence.get(evidenceId) ?? [])
      .filter((p) => latestExtractionId === undefined || p.extractionId === latestExtractionId)
      .sort((a, b) => a.passageIndex - b.passageIndex);

    const storedPassageCount =
      latestExtraction === undefined ? undefined : numberProp(latestExtraction.properties.passageCount);
    const passageCount =
      storedPassageCount !== undefined && storedPassageCount >= rawPassages.length
        ? storedPassageCount
        : rawPassages.length;
    const docPassagesTruncated =
      truncatedDocumentIds.has(evidenceId) || rawPassages.length < passageCount;
    if (docPassagesTruncated) {
      anyPassagesTruncated = true;
    }

    const statusFromNode = latestExtraction === undefined
      ? undefined
      : stringProp(latestExtraction.properties.extractionStatus);
    const extractionStatus: OntologyDocumentReadDto["extractionStatus"] =
      statusFromNode === "extracted" ||
      statusFromNode === "partial" ||
      statusFromNode === "unextracted" ||
      statusFromNode === "parse-failed"
        ? statusFromNode
        : passageCount > 0
          ? "extracted"
          : "unextracted";
    const unextracted =
      latestExtraction !== undefined && typeof latestExtraction.properties.unextracted === "boolean"
        ? latestExtraction.properties.unextracted
        : passageCount === 0;
    const sourceCollectionId = stringProp(docNode.properties.sourceCollectionId);
    const agencyId = stringProp(docNode.properties.producerAgencyId);
    const agencyName = agencyId === undefined ? undefined : agencyNameById.get(agencyId);
    const importBatchId = stringProp(docNode.properties.importBatchId);
    const parseFailureMessage =
      latestExtraction === undefined ? undefined : stringProp(latestExtraction.properties.parseFailureMessage);

    documents.push({
      evidenceId,
      contentHash,
      mediaType,
      extractionStatus,
      unextracted,
      passageCount,
      passages: rawPassages,
      ...(docPassagesTruncated ? { passagesTruncated: true } : {}),
      authorityEventId,
      ...(sourceCollectionId === undefined ? {} : { sourceCollectionId }),
      ...(agencyName === undefined ? {} : { agencyName }),
      ...(importBatchId === undefined ? {} : { importBatchId }),
      ...(parseFailureMessage === undefined ? {} : { parseFailureMessage })
    });
  }

  const entities: OntologyEntityReadDto[] = [];
  for (const node of entityNodes) {
    const entityId = stringProp(node.properties.entityId);
    const canonicalLabel = stringProp(node.properties.canonicalLabel);
    const entityType = stringProp(node.properties.entityType);
    if (entityId === undefined || canonicalLabel === undefined || entityType === undefined) {
      continue;
    }
    entities.push({
      entityId,
      canonicalLabel,
      entityType,
      reviewState: "accepted",
      supportingAssertionIds: jsonStringArrayProp(node.properties.supportingAssertionIdsJson),
      evidenceIds: jsonStringArrayProp(node.properties.evidenceIdsJson),
      eventIds: jsonStringArrayProp(node.properties.eventIdsJson),
      packVersions: jsonPackVersionsProp(node.properties.packVersionsJson)
    });
  }
  entities.sort((left, right) => left.entityId.localeCompare(right.entityId));

  const assertionsById = new Map<string, OntologyAssertionReadDto>();
  for (const node of assertionNodes) {
    const assertionId = stringProp(node.properties.assertionId);
    const reviewState = stringProp(node.properties.reviewState);
    const predicate = stringProp(node.properties.predicate);
    const evidenceId = stringProp(node.properties.evidenceId);
    const confidence = numberProp(node.properties.confidence) ?? 0;
    if (
      assertionId === undefined ||
      (reviewState !== "proposed" && reviewState !== "accepted") ||
      predicate === undefined ||
      evidenceId === undefined
    ) {
      continue;
    }
    const subjectRef = stringProp(node.properties.subjectRef);
    const citationScope = stringProp(node.properties.citationScope);
    const objectRaw = stringProp(node.properties.objectJson);
    let parsedObject: string | number | boolean | null | undefined;
    if (objectRaw !== undefined) {
      try {
        parsedObject = JSON.parse(objectRaw) as string | number | boolean | null;
      } catch {
        parsedObject = undefined;
      }
    }
    const dto: OntologyAssertionReadDto = {
      assertionId,
      reviewState,
      ...(subjectRef === undefined ? {} : { subjectRef }),
      predicate,
      confidence,
      ...(parsedObject === undefined ? {} : { object: parsedObject }),
      ...(citationScope === "whole-document" || citationScope === "passage"
        ? { citationScope }
        : {}),
      evidenceId,
      eventIds: jsonStringArrayProp(node.properties.eventIdsJson),
      packVersions: jsonPackVersionsProp(node.properties.packVersionsJson)
    };
    const existing = assertionsById.get(assertionId);
    if (existing === undefined || (existing.reviewState === "proposed" && dto.reviewState === "accepted")) {
      assertionsById.set(assertionId, dto);
    }
  }
  const assertions = [...assertionsById.values()].sort((left, right) =>
    left.assertionId.localeCompare(right.assertionId)
  );

  const relationships: OntologyRelationshipReadDto[] = [];
  for (const edge of relationshipEdges) {
    const relationshipId = stringProp(edge.properties.relationshipId);
    const fromEntityId = stringProp(edge.properties.fromEntityId);
    const toEntityId = stringProp(edge.properties.toEntityId);
    const relationshipType = stringProp(edge.properties.relationshipType);
    if (
      relationshipId === undefined ||
      fromEntityId === undefined ||
      toEntityId === undefined ||
      relationshipType === undefined
    ) {
      continue;
    }
    relationships.push({
      relationshipId,
      fromEntityId,
      toEntityId,
      relationshipType,
      reviewState: "accepted",
      supportingAssertionIds: jsonStringArrayProp(edge.properties.supportingAssertionIdsJson),
      contradictingAssertionIds: jsonStringArrayProp(edge.properties.contradictingAssertionIdsJson),
      evidenceIds: jsonStringArrayProp(edge.properties.evidenceIdsJson),
      eventIds: jsonStringArrayProp(edge.properties.eventIdsJson),
      packVersions: jsonPackVersionsProp(edge.properties.packVersionsJson)
    });
  }
  relationships.sort((left, right) => left.relationshipId.localeCompare(right.relationshipId));

  return {
    schemaVersion: "ontology-workspace.v1",
    status: "ready",
    sourceHighWaterMark: watermark?.revision ?? 0,
    entities,
    relationships,
    assertions,
    documents,
    ...(anyPassagesTruncated ? { passagesTruncated: true } : {}),
    diagnostics: []
  };
}

export async function readDocumentPassagesFromHelix(
  input: ReadDocumentPassagesFromHelixInput
): Promise<OntologyDocumentPassagePageDto> {
  if (input.evidenceId.trim().length === 0) {
    throw new Error("evidenceId must be a non-empty string.");
  }
  const limit = input.limit ?? DEFAULT_ONTOLOGY_WORKSPACE_PAGE_SIZE;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DOCUMENT_PASSAGE_PAGE_SIZE) {
    throw new Error(`limit must be a safe integer between 1 and ${MAX_DOCUMENT_PASSAGE_PAGE_SIZE}.`);
  }

  const health = await input.transport.healthCheck();
  if (!health.ok || !health.ready) {
    throw new HelixUnavailableError(
      `HelixDB at ${input.transport.endpoint} is unavailable (${health.detail ?? `status=${health.statusCode}`}).`
    );
  }

  const ledgerEvents = await input.ledger.readAll();
  const writer = createCestusHelixWriter(input.transport, input.databaseName);
  const watermark = await writer.readLatestWatermark();
  assertHelixWatermarkCurrent(input.databaseName, ledgerWatermarkFromEvents(ledgerEvents), watermark);
  await assertHelixProjectionVersion(writer, watermark?.revision ?? 0);

  let targetExtractionId = input.extractionId;
  if (targetExtractionId === undefined) {
    const extractionNodes = input.transport.findNodesByPropertyPage !== undefined
      ? await input.transport.findNodesByPropertyPage(input.databaseName, "ExtractionRecord", {
          property: "evidenceId",
          value: input.evidenceId,
          limit: DEFAULT_ONTOLOGY_WORKSPACE_PAGE_SIZE
        })
      : (await readAllNodesByLabelPaginated(
          input.transport,
          input.databaseName,
          "ExtractionRecord",
          DEFAULT_ONTOLOGY_WORKSPACE_PAGE_SIZE
        )).filter((node) => stringProp(node.properties.evidenceId) === input.evidenceId);
    let best: StoredHelixNode | undefined;
    for (const node of extractionNodes) {
      const ordinal = numberProp(node.properties.ordinal) ?? 0;
      const bestOrdinal = best === undefined ? -1 : (numberProp(best.properties.ordinal) ?? 0);
      const failed = node.properties.extractionStatus === "parse-failed";
      const bestFailed = best?.properties.extractionStatus === "parse-failed";
      if (best === undefined || (failed === bestFailed ? ordinal >= bestOrdinal : !failed)) {
        best = node;
      }
    }
    if (best !== undefined && best.properties.extractionStatus === "parse-failed") {
      const finalWatermark = await writer.readLatestWatermark();
      assertHelixWatermarkCurrent(input.databaseName, ledgerWatermarkFromEvents(await input.ledger.readAll()), watermark);
      assertHelixWatermarkCurrent(input.databaseName, ledgerWatermarkFromEvents(ledgerEvents), finalWatermark);
      return { evidenceId: input.evidenceId, passages: [], truncated: false };
    }
    targetExtractionId = best === undefined ? undefined : stringProp(best.properties.extractionId);
  }

  let rawNodes: readonly StoredHelixNode[];
  if (input.transport.findNodesByPropertyPage !== undefined) {
    const property = targetExtractionId !== undefined ? "extractionId" : "evidenceId";
    const value = targetExtractionId !== undefined ? targetExtractionId : input.evidenceId;
    rawNodes = await input.transport.findNodesByPropertyPage(input.databaseName, "Passage", {
      property,
      value,
      limit: limit + 1,
      ...(input.afterStableKey === undefined ? {} : { afterStableKey: input.afterStableKey })
    });
  } else {
    const all = await readAllNodesByLabelPaginated(
      input.transport,
      input.databaseName,
      "Passage",
      DEFAULT_ONTOLOGY_WORKSPACE_PAGE_SIZE
    );
    rawNodes = all
      .filter((node) => {
        if (input.afterStableKey !== undefined && node.stableKey <= input.afterStableKey) return false;
        const ev = stringProp(node.properties.evidenceId) ?? stringProp(node.properties.sourceId);
        if (ev !== input.evidenceId) return false;
        if (targetExtractionId !== undefined && stringProp(node.properties.extractionId) !== targetExtractionId) {
          return false;
        }
        return true;
      })
      .sort((left, right) => left.stableKey < right.stableKey ? -1 : left.stableKey > right.stableKey ? 1 : 0)
      .slice(0, limit + 1);
  }

  const finalWatermark = await writer.readLatestWatermark();
  assertHelixWatermarkCurrent(input.databaseName, ledgerWatermarkFromEvents(await input.ledger.readAll()), watermark);
  assertHelixWatermarkCurrent(input.databaseName, ledgerWatermarkFromEvents(ledgerEvents), finalWatermark);

  const matchedNodes = rawNodes.filter((node) => {
    const ev = stringProp(node.properties.evidenceId) ?? stringProp(node.properties.sourceId);
    if (ev !== input.evidenceId) return false;
    if (targetExtractionId !== undefined && stringProp(node.properties.extractionId) !== targetExtractionId) {
      return false;
    }
    return true;
  });
  const truncated = matchedNodes.length > limit;
  const pageNodes = truncated ? matchedNodes.slice(0, limit) : matchedNodes;
  const passages = pageNodes
    .map(decodeOntologyPassageNode)
    .filter((item): item is OntologyPassageReadDto => item !== undefined);
  const nextCursor = truncated ? pageNodes.at(-1)?.stableKey : undefined;

  return {
    evidenceId: input.evidenceId,
    ...(targetExtractionId === undefined ? {} : { extractionId: targetExtractionId }),
    passages,
    truncated,
    ...(nextCursor === undefined ? {} : { nextCursor })
  };
}

function stringProp(value: ScalarPropertyValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberProp(value: ScalarPropertyValue | undefined): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function hashProp(value: ScalarPropertyValue | undefined): ContentHash | undefined {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value)
    ? (value as ContentHash)
    : undefined;
}

function jsonStringArrayProp(value: ScalarPropertyValue | undefined): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function jsonPackVersionsProp(value: ScalarPropertyValue | undefined): OntologyPackVersionDto[] {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is OntologyPackVersionDto =>
          item !== null &&
          typeof item === "object" &&
          typeof (item as { name?: unknown }).name === "string" &&
          typeof (item as { version?: unknown }).version === "string"
      )
      .map((item) => ({ name: item.name, version: item.version }));
  } catch {
    return [];
  }
}
