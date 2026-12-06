import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import type { PromptArtifactEnvelope } from "../../packages/agent/src/prompt-artifacts.js";
import { serializePromptArtifactEnvelope } from "../../packages/agent/src/prompt-artifacts.js";
import {
  createMountedProductionPromptReadbackAuthority,
  issueMountedProductionPromptReadback
} from "../../packages/agent/src/production-prompt-readback.js";

export async function issueProductionPromptReadback(artifact: PromptArtifactEnvelope): Promise<void> {
  const serialized = Buffer.from(serializePromptArtifactEnvelope(artifact));
  await issueMountedProductionPromptReadback({
    serializedEnvelope: serialized,
    authoritativeResolvedContextPacks: artifact.resolvedContextPacks,
    retainedRendererEnvelope: artifact,
    authority: createMountedProductionPromptReadbackAuthority({
      currentMount: mountedReadback("ws_model_battery")
    }),
    rereadCanonicalBytes: async () => Buffer.from(serialized)
  });
}

function mountedReadback(workspaceId: string): () => { readonly workspaceId: string; readonly rootDir: string; readonly blobRoot: string } {
  const mountId = `${workspaceId}-${randomUUID()}`;
  const rootDir = `/mounted/${mountId}`;
  const blobRoot = `/mounted/${mountId}/blobs`;
  return () => ({ workspaceId, rootDir, blobRoot });
}

export function verifiedPayloadSection(promptText: string): string {
  const start = promptText.indexOf("Verified payload context follows:");
  const end = promptText.indexOf("End verified payload context.");
  if (start < 0 || end < start) throw new Error("Production prompt is missing its verified payload section.");
  return promptText.slice(start, end);
}
