import type { IngestionWorkspaceMountResolver, MountedWorkspace } from "../../ingestion/src/mount-contract.js";
import type { PrrRuntime } from "../../prr/src/runtime.js";
import type { LocalRuntimeRequest, LocalRuntimeResponse } from "./http-handler.js";

export interface PrrLifecycleRouteInput {
  readonly request: LocalRuntimeRequest;
  readonly runtime: PrrRuntime;
  readonly syncWorkspace?: ((workspace: MountedWorkspace) => Promise<unknown>) | undefined;
  readonly resolveMount?: IngestionWorkspaceMountResolver["resolve"] | undefined;
}

const routes: Record<string, (runtime: PrrRuntime, body: unknown) => Promise<{ readonly committedEventIds: readonly string[] }>> = {
  "/api/requests/lifecycle/import": (runtime, body) => runtime.importSubmittedRequests(body),
  "/api/requests/lifecycle/responses": (runtime, body) => runtime.recordAgencyResponse(body),
  "/api/requests/lifecycle/fees": (runtime, body) => runtime.recordFeeEstimate(body),
  "/api/requests/lifecycle/evidence-links": (runtime, body) => runtime.linkRequestEvidence(body),
  "/api/requests/lifecycle/transitions": (runtime, body) => runtime.recordStatusTransition(body),
  "/api/requests/lifecycle/fee-challenge-drafts": (runtime, body) => runtime.draftFeeChallenge(body),
  "/api/requests/lifecycle/escalation-drafts": (runtime, body) => runtime.draftElectedOfficialEscalation(body),
  "/api/requests/lifecycle/fee-challenge-approvals": (runtime, body) => runtime.approveFeeChallenge(body),
  "/api/requests/lifecycle/escalation-approvals": (runtime, body) => runtime.approveElectedOfficialEscalation(body)
};

export async function handlePrrLifecycleRoute(input: PrrLifecycleRouteInput): Promise<LocalRuntimeResponse | undefined> {
  const path = new URL(input.request.url, "http://localhost").pathname;
  const route = routes[path];
  if (route === undefined) {
    return undefined;
  }
  if (input.request.method !== "POST") {
    return json(404, {
      message: "Local runtime route was not found.",
      allowedRepairActions: ["check the request path and method"]
    });
  }

  const parsed = parseJsonBody(input.request.body);
  if (!parsed.ok) {
    return json(400, parsed.body);
  }

  const result = await route(input.runtime, parsed.value);
  if (result.committedEventIds.length === 0 || input.syncWorkspace === undefined || input.resolveMount === undefined) {
    return json(200, result);
  }
  const mount = await input.resolveMount({});
  if (!mount.ok) {
    return json(200, result);
  }
  const helixSync = await input.syncWorkspace(mount.workspace);
  return json(200, { ...result, helixSync });
}

function parseJsonBody(body: string | undefined): { ok: true; value: unknown } | { ok: false; body: { message: string; allowedRepairActions: string[] } } {
  if (body === undefined || body.trim().length === 0) {
    return { ok: false, body: { message: "JSON body is required.", allowedRepairActions: ["send a JSON object"] } };
  }
  try {
    return { ok: true, value: JSON.parse(body) as unknown };
  } catch {
    return { ok: false, body: { message: "JSON body could not be parsed.", allowedRepairActions: ["send valid JSON"] } };
  }
}

function json(status: number, body: unknown): LocalRuntimeResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body)
  };
}
