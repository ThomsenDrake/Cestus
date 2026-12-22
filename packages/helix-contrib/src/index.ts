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
  type InsertHelixEdgeInput,
  type StoredHelixEdge,
  type StoredHelixNode
} from "./client.js";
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
