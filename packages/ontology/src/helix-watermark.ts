import {
  latestStoredWatermark,
  readNodesByLabel,
  sha256ContentHash,
  WATERMARK_NODE_LABEL,
  type ContentHash,
  type HelixReadClient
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

export function ledgerLogDigest(events: readonly { readonly id: string }[]): ContentHash {
  return sha256ContentHash(events.map((event) => event.id).join("\n"));
}

export function ledgerWatermarkFromEvents(events: readonly { readonly id: string }[]): LedgerWatermarkView {
  return Object.freeze({
    revision: events.length,
    lastEventId: events.at(-1)?.id ?? "empty",
    logDigest: ledgerLogDigest(events)
  });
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
  const nodes = await readNodesByLabel(client, databaseName, WATERMARK_NODE_LABEL);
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
