export {
  EndpointAllowlist,
  HelixAllowlistError,
  type EndpointAllowlistRule
} from "./allowlist.js";
export {
  AppendOnlyHelixWriter,
  HelixAppendOnlyError,
  HelixWatermarkReadError,
  PROVENANCE_PROPERTY_KEYS,
  WATERMARK_NODE_LABEL,
  extractElementProvenance,
  latestStoredWatermark,
  type AppendEdgeInput,
  type AppendNodeInput,
  type AppendOnlyHelixWriterOptions,
  type AppendWriteResult,
  type RebuildFingerprint,
  type ReplayLogEntry,
  type StoredWatermarkRecord,
  type WatermarkRecordInput
} from "./append-only-writer.js";
export {
  HelixClient,
  HelixClientError,
  HelixTelemetryPreconditionError,
  HttpHelixGraphTransport,
  InMemoryHelixGraphTransport,
  assertTelemetryDisabled,
  isTelemetryDisabledEnv,
  storedNodesFromReadRows,
  type HelixClientOptions,
  type HelixDiagnosticCheck,
  type HelixDiagnosticsReport,
  type HelixEnv,
  type HelixGraphTransport,
  type HelixHealthStatus,
  type HelixRawReadClient,
  type HelixRetryOptions,
  type InsertHelixEdgeInput,
  type StoredHelixEdge,
  type StoredHelixNode
} from "./client.js";
export {
  HELIX_HYBRID_DEFAULT_RRF_K,
  HELIX_HYBRID_MAX_ARM_K,
  HELIX_HYBRID_MAX_RRF_K,
  HelixHybridSearchError,
  buildHybridSearchRequest,
  executeHybridSearch,
  parseHybridSearchRows,
  type HelixHybridSearchErrorCode,
  type HybridSearchHit,
  type HybridSearchQuery,
  type HybridSearchRawQueryRequest,
  type HybridSearchRootAst,
  type HybridSearchSourceAst,
  type HybridSearchStepPayload,
  type HybridSearchTarget,
  type HybridTextArmAst,
  type HybridTextArmInput,
  type HybridVectorArmAst,
  type HybridVectorArmInput
} from "./hybrid-search.js";
export {
  HelixRangeIndexError,
  assertRangeIndexSpec,
  buildCreateRangeIndexBatch,
  buildDropRangeIndexBatch,
  buildRangePaginationBatch,
  createRangeIndex,
  dropRangeIndex,
  normalizeRangeIndexSpecs,
  queryEdgeRangePage,
  queryNodeRangePage,
  rangeIndexKey,
  recreateRangeIndex,
  type HelixRangeIndexErrorCode,
  type NormalizedRangeIndexSpec,
  type RangeEdgePageResult,
  type RangeIndexDirectionValue,
  type RangeIndexKind,
  type RangeIndexSpec,
  type RangeNodePageResult,
  type RangePaginationCursor,
  type RangePaginationQuery
} from "./range-index.js";
export {
  HELIX_MAX_FILTER_POINT_READS,
  HelixPointReadError,
  buildChunkedPointIdsReadBatches,
  buildPointIdsReadBatch,
  buildShortestPathBatch,
  chunkPointIds,
  normalizePointId,
  parseShortestPathResult,
  readEdgesByPointIds,
  readNodesByPointIds,
  readShortestPath,
  type HelixPointReadErrorCode,
  type PointIdInput,
  type PointIdsReadQuery,
  type ShortestPathDirectionValue,
  type ShortestPathQuery,
  type ShortestPathResult
} from "./point-ids.js";
export {
  buildPropertyContainsAnyBatch,
  readNodesByLabel,
  readNodesContainingAny,
  type HelixReadClient,
  type PropertyContainsAnyQuery
} from "./read-query.js";
export {
  HelixEqualityIndexError,
  assertStableKeyEqualityIndexSpec,
  buildCreateStableKeyEqualityIndexBatch,
  buildDropStableKeyEqualityIndexBatch,
  createStableKeyEqualityIndex,
  dropStableKeyEqualityIndex,
  normalizeStableKeyEqualityIndexSpecs,
  recreateStableKeyEqualityIndex,
  stableKeyEqualityIndexKey,
  type HelixEqualityIndexErrorCode,
  type StableKeyEqualityIndexSpec
} from "./equality-index.js";
export {
  HELIX_TEXT_SEARCH_LIMIT,
  HelixTextIndexError,
  InMemoryTextIndexRegistry,
  assertNodeTextIndexSpec,
  buildCreateNodeTextIndexBatch,
  buildDropNodeTextIndexBatch,
  buildNodeTextSearchBatch,
  buildNodeTextSearchMultiBatch,
  createNodeTextIndex,
  dropNodeTextIndex,
  helixTextQueryTokens,
  helixTextTokens,
  normalizeNodeTextIndexSpecs,
  recreateNodeTextIndex,
  searchNodeTextIndex,
  searchNodeTextIndexBatch,
  type HelixTextIndexErrorCode,
  type HelixTextIndexReader,
  type HelixTextIndexWriter,
  type NodeTextIndexSpec,
  type NodeTextSearchQuery,
  type RankedTextHit,
  type RankedTextNode
} from "./text-index.js";
export {
  HelixProvenanceError,
  isValidContentHash,
  provenanceRecordsEqual,
  sha256ContentHash,
  validateProvenanceRecord,
  type ContentHash,
  type ElementProvenance,
  type ProvenanceRecord
} from "./provenance.js";
export {
  HelixTextSpanError,
  prepareTextSpanNode,
  type PreparedTextSpanNode,
  type ScalarPropertyValue,
  type TextSpanNodeInput
} from "./text-span.js";
export { buildCitationEdge, type CitationEdgeInput } from "./citation-edge.js";
