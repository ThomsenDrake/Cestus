import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { mountPortableWorkspace } from "../../workspace/src/index.js";
import { attributeSourceProducers, ProducerAttributionError, type ProducerAttributionRequest } from "./producer-attribution.js";

export async function runProducerAttributionCli(argv: readonly string[]) {
  const options = parseArgs({
    args: [...argv],
    options: {
      workspace: { type: "string" },
      "workspace-id": { type: "string" },
      "actor-id": { type: "string" },
      "actor-label": { type: "string" },
      "decision-id": { type: "string" },
      rationale: { type: "string" },
      assignments: { type: "string" },
      "dry-run": { type: "boolean" },
      apply: { type: "boolean" },
      "expected-revision": { type: "string" }
    }
  }).values;
  const { workspace, "workspace-id": workspaceId, "actor-id": actorId, "actor-label": actorLabel,
    "decision-id": decisionId, rationale, assignments, apply, "dry-run": dryRun, "expected-revision": revision } = options;
  const expectedRevision = revision === undefined ? undefined : Number(revision);
  if (!workspace || !workspaceId || !actorId || !actorLabel || !decisionId || !rationale || !assignments ||
      Boolean(apply) === Boolean(dryRun) ||
      (apply && (revision === undefined || !/^\d+$/.test(revision) || !Number.isSafeInteger(expectedRevision))) ||
      (dryRun && revision !== undefined)) {
    throw new ProducerAttributionError("Supply workspace, workspace ID, human actor ID and label, decision ID, rationale and JSON assignments. Use --dry-run or --apply with --expected-revision.");
  }
  let selection: ProducerAttributionRequest["assignments"];
  try {
    selection = JSON.parse(assignments);
  } catch {
    throw new ProducerAttributionError("Assignments must be a JSON array of collection and producer objects.");
  }
  const mounted = mountPortableWorkspace({ rootDir: workspace, expectedWorkspaceId: workspaceId });
  if (!mounted.ok || !existsSync(mounted.workspace.paths.ledgerPath)) {
    throw new ProducerAttributionError("Cannot mount the requested portable workspace and ledger.");
  }
  const ledger = new SQLiteEventLedger(mounted.workspace.paths.ledgerPath, { readOnly: dryRun === true });
  try {
    const result = await attributeSourceProducers(ledger, { id: actorId, label: actorLabel, kind: "human" },
      { decisionId, rationale, assignments: selection },
      { dryRun: dryRun === true, ...(expectedRevision === undefined ? {} : { expectedRevision }) });
    return { ok: true, workspaceId, dryRun: dryRun === true, ...result };
  } finally {
    ledger.close();
  }
}
