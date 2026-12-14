import type { LocalRuntimeRequest, LocalRuntimeResponse } from "./http-handler.js";
import type { LocalAgentRuntimeFactory } from "./agent-runtime-factory.js";

const routeSchemaVersion = "agent-ontology-bootstrap-route.v1" as const;

interface HandleAgentOntologyBootstrapRouteInput {
  readonly request: LocalRuntimeRequest;
  readonly runtime: ReturnType<LocalAgentRuntimeFactory>;
}

export async function handleAgentOntologyBootstrapRoute(
  input: HandleAgentOntologyBootstrapRouteInput
): Promise<LocalRuntimeResponse | undefined> {
  const path = new URL(input.request.url, "http://localhost").pathname;
  if (input.request.method === "POST" && path === "/api/agent/specialists/ontology-bootstrap/runs") {
    return json(410, diagnostic("New ontology bootstrap runs are retired.", [
      "use the Helix-backed knowledge and investigation workflows",
      "inspect historical ontology bootstrap runs by run id"
    ]));
  }

  const readMatch = path.match(/^\/api\/agent\/specialists\/ontology-bootstrap\/runs\/([^/]+)$/);
  if (input.request.method === "GET" && readMatch !== null) {
    const runId = decodeURIComponent(readMatch[1] ?? "");
    if (!isAgentRunId(runId)) {
      return json(400, invalidRunIdDiagnostic());
    }
    return await readOntologyBootstrapRun(input, runId);
  }
  return undefined;
}

async function readOntologyBootstrapRun(
  input: HandleAgentOntologyBootstrapRouteInput,
  runId: string
): Promise<LocalRuntimeResponse> {
  const status = await input.runtime.status();
  const run = status.runs.find((candidate) => candidate.runId === runId);
  if (run?.runType !== "ontology-bootstrap") {
    return json(404, diagnostic("Ontology bootstrap run was not found.", [
      "refresh agent status"
    ]));
  }

  const pendingApprovalToolRequestIds = status.toolRequests
    .filter((request) => request.runId === runId && request.state === "requested")
    .map((request) => request.toolRequestId)
    .sort(compareCodeUnits);

  return json(200, {
    schemaVersion: routeSchemaVersion,
    generatedAt: status.generatedAt,
    runId: run.runId,
    ...(run.taskId === undefined ? {} : { taskId: run.taskId }),
    runState: run.state,
    reviewBundleHash: run.outputArtifactHashes[0],
    pendingApprovalToolRequestIds,
    outputArtifactHashes: run.outputArtifactHashes,
    stepIds: run.stepIds,
    nextSafeAction: pendingApprovalToolRequestIds.length > 0
      ? { kind: "review", label: "Review pending ontology bootstrap tool request", effect: "ledger-review" }
      : { kind: "review", label: "Inspect ontology bootstrap run output hashes", effect: "none" }
  });
}

function invalidRunIdDiagnostic() {
  return diagnostic("Ontology bootstrap run id is invalid.", ["use a run_ id in the route path"]);
}

function diagnostic(message: string, allowedRepairActions: readonly string[]) {
  return Object.freeze({
    ok: false,
    diagnostic: Object.freeze({
      message,
      allowedRepairActions: Object.freeze([...allowedRepairActions])
    })
  });
}

function json(status: number, body: unknown): LocalRuntimeResponse {
  return Object.freeze({
    status,
    headers: Object.freeze({ "content-type": "application/json; charset=utf-8" }),
    body: JSON.stringify(body)
  });
}

function isAgentRunId(value: unknown): value is string {
  return typeof value === "string" && /^run_[a-zA-Z0-9_-]+$/.test(value);
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
