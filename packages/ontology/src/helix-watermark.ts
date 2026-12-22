import { createHash, type Hash } from "node:crypto";
import {
  isUnsupportedRangeQueryError,
  latestStoredWatermark,
  queryNodeRangePage,
  readNodesByLabel,
  sha256ContentHash,
  WATERMARK_NODE_LABEL,
  type ContentHash,
  type HelixReadClient,
  type StoredHelixNode
} from "../../helix-contrib/src/index.js";

/**
 * Shared Helix watermark check.
 *
 * `readOntologyWorkspaceFromHelix`, `scripts/helix/query.ts`, and the
 * investigation harness all call `assertHelixWatermarkCurrent`. Selection is
 * `latestStoredWatermark`: one readable head, fail closed on a tie or an
 * unreadable higher node. Freshness is an exact match with the ledger head.
 * An empty ledger matches a missing watermark or that empty head, and a
 * mismatch fails closed. A missing watermark on a non-empty ledger is a lag,
 * not an empty hit list.
 */
export class HelixProjectionLagError extends Error {
  readonly code = "HELIX_PROJECTION_LAG";

  constructor(
    message: string,
    readonly ledgerHighWaterMark: number,
    readonly helixHighWaterMark: number
  ) {
    super(message);
    this.name = "HelixProjectionLagError";
  }
}

export interface LedgerWatermarkView {
  readonly revision: number;
  readonly lastEventId: string;
  readonly logDigest: ContentHash;
}

export interface HelixWatermarkView {
  readonly revision: number;
  readonly lastAuthorityId: string;
  readonly logDigest: string;
}

type LedgerEventIdRecord = { readonly id: string };

interface DigestSnapshot {
  readonly hasher: Hash;
  readonly watermark: LedgerWatermarkView;
}

interface ArrayRefCacheEntry {
  readonly immutable: boolean;
  readonly ids: readonly string[];
  readonly hasher: Hash;
  readonly watermark: LedgerWatermarkView;
}

interface DigestChainEntry {
  readonly ids: string[];
  hasher: Hash;
  watermark: LedgerWatermarkView;
  readonly checkpoints: Map<number, DigestSnapshot>;
}

const MAX_DIGEST_CHAINS = 16;
const MAX_CHECKPOINTS_PER_CHAIN = 64;
const CHECKPOINT_STRIDE = 256;

const EMPTY_LEDGER_WATERMARK: LedgerWatermarkView = Object.freeze({
  revision: 0,
  lastEventId: "empty",
  logDigest: sha256ContentHash("")
});

const watermarkByArrayRef = new WeakMap<readonly LedgerEventIdRecord[], ArrayRefCacheEntry>();
const digestChains: DigestChainEntry[] = [];

function isDeeplyImmutableEventArray(events: readonly LedgerEventIdRecord[]): boolean {
  if (!Object.isFrozen(events)) {
    return false;
  }
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (event === undefined || !Object.isFrozen(event)) {
      return false;
    }
    const desc = Object.getOwnPropertyDescriptor(event, "id");
    if (desc === undefined || !("value" in desc) || desc.writable || desc.configurable || typeof desc.value !== "string") {
      return false;
    }
  }
  return true;
}

function idsMatchRange(
  events: readonly LedgerEventIdRecord[],
  cachedIds: readonly string[],
  start: number,
  end: number
): boolean {
  for (let i = start; i < end; i += 1) {
    if (events[i]!.id !== cachedIds[i]) {
      return false;
    }
  }
  return true;
}

function snapshotFromHasher(hasher: Hash, revision: number, lastEventId: string): DigestSnapshot {
  const logDigest = `sha256:${hasher.copy().digest("hex")}` as ContentHash;
  const watermark: LedgerWatermarkView = Object.freeze({
    revision,
    lastEventId,
    logDigest
  });
  return { hasher: hasher.copy(), watermark };
}

function recordCheckpoint(
  checkpoints: Map<number, DigestSnapshot>,
  length: number,
  snapshot: DigestSnapshot
): void {
  if (checkpoints.has(length)) {
    return;
  }
  if (checkpoints.size >= MAX_CHECKPOINTS_PER_CHAIN) {
    const oldest = checkpoints.keys().next().value;
    if (oldest !== undefined) {
      checkpoints.delete(oldest);
    }
  }
  checkpoints.set(length, {
    hasher: snapshot.hasher.copy(),
    watermark: snapshot.watermark
  });
}

function advanceHasher(
  baseHasher: Hash | undefined,
  startIndex: number,
  events: readonly LedgerEventIdRecord[],
  checkpoints?: Map<number, DigestSnapshot>
): DigestSnapshot {
  const hasher = baseHasher === undefined ? createHash("sha256") : baseHasher.copy();
  for (let i = startIndex; i < events.length; i += 1) {
    if (i > 0) {
      hasher.update("\n", "utf8");
    }
    const id = events[i]!.id;
    hasher.update(id, "utf8");
    const length = i + 1;
    if (
      checkpoints !== undefined &&
      length < events.length &&
      length % CHECKPOINT_STRIDE === 0
    ) {
      recordCheckpoint(checkpoints, length, snapshotFromHasher(hasher, length, id));
    }
  }
  return snapshotFromHasher(hasher, events.length, events[events.length - 1]!.id);
}

function cacheArrayRef(
  events: readonly LedgerEventIdRecord[],
  ids: readonly string[],
  snapshot: DigestSnapshot
): void {
  const immutable = isDeeplyImmutableEventArray(events);
  watermarkByArrayRef.set(events, {
    immutable,
    ids: immutable ? [] : ids,
    hasher: snapshot.hasher.copy(),
    watermark: snapshot.watermark
  });
}

function promoteChain(index: number): void {
  if (index <= 0) {
    return;
  }
  const [entry] = digestChains.splice(index, 1);
  if (entry !== undefined) {
    digestChains.unshift(entry);
  }
}

function computeAndCacheWatermark(events: readonly LedgerEventIdRecord[]): LedgerWatermarkView {
  const length = events.length;
  if (length === 0) {
    return EMPTY_LEDGER_WATERMARK;
  }

  const refCached = watermarkByArrayRef.get(events);
  if (refCached !== undefined) {
    if (refCached.immutable) {
      return refCached.watermark;
    }
    if (length === refCached.ids.length && idsMatchRange(events, refCached.ids, 0, length)) {
      return refCached.watermark;
    }
    if (length > refCached.ids.length && idsMatchRange(events, refCached.ids, 0, refCached.ids.length)) {
      const snapshot = advanceHasher(refCached.hasher, refCached.ids.length, events);
      const nextIds = refCached.ids.slice();
      for (let i = refCached.ids.length; i < length; i += 1) {
        nextIds.push(events[i]!.id);
      }
      cacheArrayRef(events, nextIds, snapshot);
      return snapshot.watermark;
    }
  }

  const firstId = events[0]!.id;
  const lastId = events[length - 1]!.id;

  for (let i = 0; i < digestChains.length; i += 1) {
    const chain = digestChains[i]!;
    if (
      chain.ids.length === length &&
      chain.ids[0] === firstId &&
      chain.ids[length - 1] === lastId &&
      chain.ids[length >> 1] === events[length >> 1]!.id &&
      idsMatchRange(events, chain.ids, 0, length)
    ) {
      promoteChain(i);
      const snapshot: DigestSnapshot = { hasher: chain.hasher, watermark: chain.watermark };
      cacheArrayRef(events, chain.ids.slice(), snapshot);
      return chain.watermark;
    }
  }

  let bestPrefixIndex = -1;
  let bestPrefixLength = 0;
  for (let i = 0; i < digestChains.length; i += 1) {
    const chain = digestChains[i]!;
    const prefixLen = chain.ids.length;
    if (
      prefixLen < length &&
      prefixLen > bestPrefixLength &&
      chain.ids[0] === firstId &&
      chain.ids[prefixLen - 1] === events[prefixLen - 1]!.id &&
      idsMatchRange(events, chain.ids, 0, prefixLen)
    ) {
      bestPrefixIndex = i;
      bestPrefixLength = prefixLen;
    }
  }

  if (bestPrefixIndex >= 0) {
    const chain = digestChains[bestPrefixIndex]!;
    recordCheckpoint(chain.checkpoints, chain.ids.length, {
      hasher: chain.hasher,
      watermark: chain.watermark
    });
    const snapshot = advanceHasher(chain.hasher, chain.ids.length, events, chain.checkpoints);
    for (let i = chain.ids.length; i < length; i += 1) {
      chain.ids.push(events[i]!.id);
    }
    chain.hasher = snapshot.hasher.copy();
    chain.watermark = snapshot.watermark;
    promoteChain(bestPrefixIndex);
    cacheArrayRef(events, chain.ids.slice(), snapshot);
    return snapshot.watermark;
  }

  for (let i = 0; i < digestChains.length; i += 1) {
    const chain = digestChains[i]!;
    if (
      chain.ids.length > length &&
      chain.ids[0] === firstId &&
      chain.ids[length - 1] === lastId &&
      idsMatchRange(events, chain.ids, 0, length)
    ) {
      promoteChain(i);
      const exactCheckpoint = chain.checkpoints.get(length);
      if (exactCheckpoint !== undefined) {
        cacheArrayRef(events, chain.ids.slice(0, length), exactCheckpoint);
        return exactCheckpoint.watermark;
      }
      let bestCpLength = 0;
      let bestCp: DigestSnapshot | undefined;
      for (const [cpLength, cp] of chain.checkpoints.entries()) {
        if (cpLength < length && cpLength > bestCpLength) {
          bestCpLength = cpLength;
          bestCp = cp;
        }
      }
      const snapshot = advanceHasher(bestCp?.hasher, bestCpLength, events);
      recordCheckpoint(chain.checkpoints, length, snapshot);
      cacheArrayRef(events, chain.ids.slice(0, length), snapshot);
      return snapshot.watermark;
    }
  }

  const checkpoints = new Map<number, DigestSnapshot>();
  const snapshot = advanceHasher(undefined, 0, events, checkpoints);
  const ids = new Array<string>(length);
  for (let i = 0; i < length; i += 1) {
    ids[i] = events[i]!.id;
  }
  digestChains.unshift({
    ids,
    hasher: snapshot.hasher.copy(),
    watermark: snapshot.watermark,
    checkpoints
  });
  if (digestChains.length > MAX_DIGEST_CHAINS) {
    digestChains.pop();
  }
  cacheArrayRef(events, ids.slice(), snapshot);
  return snapshot.watermark;
}

export function ledgerLogDigest(events: readonly { readonly id: string }[]): ContentHash {
  return computeAndCacheWatermark(events).logDigest;
}

export function ledgerWatermarkFromEvents(events: readonly { readonly id: string }[]): LedgerWatermarkView {
  return computeAndCacheWatermark(events);
}

/** Exact ledger-head match. An empty ledger is current only with no watermark or the empty head. */
export function helixWatermarkIsCurrent(
  ledger: LedgerWatermarkView,
  helix: HelixWatermarkView | undefined
): boolean {
  if (helix === undefined) {
    return ledger.revision === 0;
  }
  return (
    helix.revision === ledger.revision &&
    helix.lastAuthorityId === ledger.lastEventId &&
    helix.logDigest === ledger.logDigest
  );
}

export function assertHelixWatermarkCurrent(
  databaseName: string,
  ledger: LedgerWatermarkView,
  helix: HelixWatermarkView | undefined
): void {
  if (helixWatermarkIsCurrent(ledger, helix)) {
    return;
  }
  const helixRevision = helix?.revision ?? 0;
  throw new HelixProjectionLagError(
    [
      `Helix projection for "${databaseName}" does not match the ledger head (HELIX_PROJECTION_LAG, helix=${helixRevision}, ledger=${ledger.revision}).`,
      `Ledger head: revision=${ledger.revision} lastAuthorityId=${ledger.lastEventId} logDigest=${ledger.logDigest}`,
      helix === undefined
        ? "Projection watermark: none"
        : `Projection watermark: revision=${helix.revision} lastAuthorityId=${helix.lastAuthorityId} logDigest=${helix.logDigest}`
    ].join("\n"),
    ledger.revision,
    helixRevision
  );
}

export async function readHelixWatermark(
  client: HelixReadClient,
  databaseName: string,
  options: { readonly requireProvenance?: boolean } = {}
): Promise<HelixWatermarkView | undefined> {
  if (databaseName.trim().length === 0) {
    throw new Error("databaseName must be a non-empty string.");
  }
  let nodes: readonly StoredHelixNode[];
  try {
    const page = await queryNodeRangePage(client, {
      label: WATERMARK_NODE_LABEL,
      databaseName,
      property: "revision",
      gte: 0,
      order: "desc",
      limit: 2,
      binding: "nodes"
    });
    nodes = page.items;
  } catch (error) {
    if (!isUnsupportedRangeQueryError(error)) {
      throw error;
    }
    nodes = await readNodesByLabel(client, databaseName, WATERMARK_NODE_LABEL);
  }
  const latest = latestStoredWatermark(nodes);
  if (latest === undefined) {
    return undefined;
  }
  if (options.requireProvenance && nodes.some(node => node.properties.revision === latest.revision &&
      (node.properties._db !== databaseName || node.properties.sourceId !== databaseName ||
       node.properties.sourceEventId !== latest.lastAuthorityId || node.properties.authorityId !== latest.lastAuthorityId))) {
    throw new Error("Stored Helix watermark provenance does not match its ledger authority.");
  }
  return Object.freeze({
    revision: latest.revision,
    lastAuthorityId: latest.lastAuthorityId,
    logDigest: latest.logDigest
  });
}
