import {
  readNodesByLabel,
  sha256ContentHash,
  WATERMARK_NODE_LABEL,
  type ContentHash,
  type HelixReadClient
} from "../../helix-contrib/src/index.js";

/**
 * Shared Helix watermark check.
 *
 * `readOntologyWorkspaceFromHelix` and the investigation harness both call
 * `assertHelixWatermarkCurrent`. `scripts/helix/query.ts` does not. The
 * follow-up that teaches `helix:query` to refuse a stale projection should
 * call `ledgerWatermarkFromEvents`, `readHelixWatermark`, and
 * `assertHelixWatermarkCurrent` on the same read client. It should not copy
 * this predicate, and it should not turn a missing watermark into an empty
 * hit list.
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

/** Same predicate `readOntologyWorkspaceFromHelix` used before this helper existed. */
export function helixWatermarkIsCurrent(
  ledger: LedgerWatermarkView,
  helix: HelixWatermarkView | undefined
): boolean {
  if (ledger.revision === 0) {
    return true;
  }
  if (helix === undefined) {
    return false;
  }
  if (helix.revision < ledger.revision) {
    return false;
  }
  if (helix.lastAuthorityId !== ledger.lastEventId) {
    return false;
  }
  if (helix.logDigest !== ledger.logDigest) {
    return false;
  }
  return true;
}

export function assertHelixWatermarkCurrent(
  databaseName: string,
  ledger: LedgerWatermarkView,
  helix: HelixWatermarkView | undefined
): void {
  if (helixWatermarkIsCurrent(ledger, helix)) {
    return;
  }
  throw new HelixProjectionLagError(
    `Helix projection for "${databaseName}" is behind the ledger (helix=${helix?.revision ?? 0}, ledger=${ledger.revision}).`,
    ledger.revision,
    helix?.revision ?? 0
  );
}

export async function readHelixWatermark(
  client: HelixReadClient,
  databaseName: string
): Promise<HelixWatermarkView | undefined> {
  if (databaseName.trim().length === 0) {
    throw new Error("databaseName must be a non-empty string.");
  }
  const nodes = await readNodesByLabel(client, databaseName, WATERMARK_NODE_LABEL);
  let latest: HelixWatermarkView | undefined;
  for (const node of nodes) {
    const revision = node.properties.revision;
    const lastAuthorityId = node.properties.lastAuthorityId;
    const logDigest = node.properties.logDigest;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
      continue;
    }
    if (typeof lastAuthorityId !== "string" || lastAuthorityId.length === 0) {
      continue;
    }
    if (typeof logDigest !== "string" || !logDigest.startsWith("sha256:")) {
      continue;
    }
    if (latest === undefined || revision > latest.revision) {
      latest = Object.freeze({
        revision,
        lastAuthorityId,
        logDigest
      });
    }
  }
  return latest;
}
