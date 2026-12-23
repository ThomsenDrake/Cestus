import { describe, expect, it } from "vitest";
import {
  consumeMountedProductionPromptReadbackWitness,
  createMountedProductionPromptReadbackAuthority,
  issueMountedProductionPromptReadback
} from "../src/production-prompt-readback.js";
import {
  parsePromptArtifactEnvelope,
  serializePromptArtifactEnvelope
} from "../src/prompt-artifacts.js";
import {
  buildResolvedContextPack,
  createContextPackRegistry,
  hashAgentContextPack,
  registerContextPackPayloadParserAuthority,
  type AgentContextPackJsonValue
} from "../src/context-packs.js";
import {
  productionSpecialistPromptRegistrationFor,
  renderProductionSpecialistPrompt,
  verifyProductionSpecialistPromptArtifact
} from "../src/production-specialist-prompts.js";

describe("mounted production prompt readback authority", () => {
  it("rejects structural or copied values without mounted-store membership", async () => {
    const structural = {
      schemaVersion: "agent-mounted-production-prompt-readback.v1",
      inputArtifactHash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      workspaceId: "ws_readback_test",
      mountInstanceId: "process_readback_test"
    } as const;

    await expect(consumeMountedProductionPromptReadbackWitness(structural))
      .rejects.toThrow(/mounted.*prompt.*readback|required/i);
    await expect(consumeMountedProductionPromptReadbackWitness({ ...structural }))
      .rejects.toThrow(/mounted.*prompt.*readback|required/i);
  });

  it("reserves one mounted readback witness before deferred revalidation", async () => {
    const prompt = await productionPrompt();
    const canonical = Buffer.from(serializePromptArtifactEnvelope(prompt));
    const rereadStarted = deferred<void>();
    const rereadRelease = deferred<Uint8Array>();
    let rereadCount = 0;
    let deferConsumption = false;
    const authority = createMountedProductionPromptReadbackAuthority({
      currentMount: () => ({ workspaceId: "ws_readback_test", rootDir: "/workspace", blobRoot: "/workspace/blobs" })
    });
    const witness = await issueMountedProductionPromptReadback({
      serializedEnvelope: canonical,
      authoritativeResolvedContextPacks: prompt.resolvedContextPacks,
      authority,
      rereadCanonicalBytes: async () => {
        rereadCount += 1;
        if (!deferConsumption) return canonical;
        rereadStarted.resolve();
        return await rereadRelease.promise;
      }
    });
    const expected = expectedReadback(prompt);

    deferConsumption = true;
    const first = consumeMountedProductionPromptReadbackWitness(witness, expected);
    await rereadStarted.promise;
    const second = consumeMountedProductionPromptReadbackWitness(witness, expected);
    await Promise.resolve();

    // Issuance plus the first consumer only: a competing consumer must fail
    // before it can start a second mounted-byte revalidation.
    expect(rereadCount).toBe(2);
    rereadRelease.resolve(canonical);
    await expect(first).resolves.toMatchObject({ envelope: { manifest: { inputArtifactHash: prompt.manifest.inputArtifactHash } } });
    await expect(second).rejects.toThrow(/already consumed|mounted.*readback/i);
  });

  it("burns a reserved mounted readback witness after deferred revalidation fails", async () => {
    const prompt = await productionPrompt();
    const canonical = Buffer.from(serializePromptArtifactEnvelope(prompt));
    const rereadStarted = deferred<void>();
    const rereadRelease = deferred<Uint8Array>();
    let deferConsumption = false;
    const authority = createMountedProductionPromptReadbackAuthority({
      currentMount: () => ({ workspaceId: "ws_readback_test", rootDir: "/workspace", blobRoot: "/workspace/blobs" })
    });
    const witness = await issueMountedProductionPromptReadback({
      serializedEnvelope: canonical,
      authoritativeResolvedContextPacks: prompt.resolvedContextPacks,
      authority,
      rereadCanonicalBytes: async () => {
        if (!deferConsumption) return canonical;
        rereadStarted.resolve();
        return await rereadRelease.promise;
      }
    });
    const expected = expectedReadback(prompt);

    deferConsumption = true;
    const first = consumeMountedProductionPromptReadbackWitness(witness, expected);
    await rereadStarted.promise;
    rereadRelease.reject(new Error("mount changed during deferred readback"));

    await expect(first).rejects.toThrow(/mount changed/i);
    await expect(consumeMountedProductionPromptReadbackWitness(witness, expected))
      .rejects.toThrow(/already consumed|mounted.*readback/i);
  });

  it("allows issuing readback for a stored pre-upgrade historical renderer hash while refusing witness consumption for active execution", async () => {
    const prompt = await productionPrompt();
    const registration = productionSpecialistPromptRegistrationFor("evidence-triage");
    const historicalHash = registration.historicalRendererHashes[0]!;
    const historicalBytes = rewriteStoredPromptRendererHash(prompt, historicalHash);
    const authority = createMountedProductionPromptReadbackAuthority({
      currentMount: () => ({ workspaceId: "ws_readback_test", rootDir: "/workspace", blobRoot: "/workspace/blobs" })
    });
    const witness = await issueMountedProductionPromptReadback({
      serializedEnvelope: historicalBytes,
      authoritativeResolvedContextPacks: prompt.resolvedContextPacks,
      authority,
      rereadCanonicalBytes: async () => historicalBytes
    });
    const parsedHistorical = parsePromptArtifactEnvelope(historicalBytes, {
      authoritativeResolvedContextPacks: prompt.resolvedContextPacks!
    });

    await expect(consumeMountedProductionPromptReadbackWitness(witness, expectedReadback(prompt)))
      .rejects.toThrow(/current registered specialist renderer/i);
    expect(() => verifyProductionSpecialistPromptArtifact({
      taskId: "task_readback_test",
      runId: "run_readback_test",
      runType: "evidence-triage",
      generatedAt: "2026-07-15T21:00:00.000Z",
      scope: { kind: "workspace", refs: ["ws_readback_test"] },
      resolvedContextPacks: prompt.resolvedContextPacks!,
      artifact: parsedHistorical
    })).toThrow(/renderer hash mismatch/i);
  });

  it("allows readback for a pre-upgrade 8-pack contradiction-finder prompt without corpus-passages.v1 while rejecting active execution", async () => {
    const registration = productionSpecialistPromptRegistrationFor("contradiction-finder");
    const preUpgradeHash = "sha256:659d837936bd045290af9a13fe0f24c0451bb4e50aa83cd8c8dd318895c5ce37";
    expect(registration.historicalRendererHashes).toContain(preUpgradeHash);

    const registry = createContextPackRegistry();
    for (const requirement of registration.contextRequirements) {
      if (requirement.requirementMode !== "always") continue;
      const parser = (payload: AgentContextPackJsonValue) => payload;
      Object.defineProperty(parser, "cestusContextPackParserId", { value: requirement.contextPackId });
      registerContextPackPayloadParserAuthority(parser);
      registry.register({
        descriptor: {
          contextPackId: requirement.contextPackId,
          version: 1,
          label: `Readback ${requirement.contextPackId}`,
          maxBytes: 65_536,
          requiredProvenanceKinds: ["event-id"],
          redactionPolicy: "safe-summary",
          sourceProjection: "agent.test"
        },
        parsePayload: parser,
        build: () => buildResolvedContextPack({
          contextPackId: requirement.contextPackId,
          version: 1,
          generatedAt: "2026-07-15T21:00:00.000Z",
          payload: fixturePayload(requirement.contextPackId),
          safeSummary: `Readback ${requirement.contextPackId}.`,
          provenanceRefs: ["evt_readback_fixture"]
        })
      });
    }
    const currentResolved = await Promise.all(registration.contextRequirements
      .filter((requirement) => requirement.requirementMode === "always")
      .map(async (requirement) => await registry.buildResolved(requirement.contextPackId)));
    const currentPrompt = renderProductionSpecialistPrompt({
      taskId: "task_readback_contradiction",
      runId: "run_readback_contradiction",
      runType: "contradiction-finder",
      generatedAt: "2026-07-15T21:00:00.000Z",
      scope: { kind: "task", refs: ["task_readback_contradiction"] },
      resolvedContextPacks: currentResolved
    });
    const preUpgradePacks = currentResolved.filter((pack) => pack.ref.contextPackId !== "corpus-passages.v1");
    const serialized = JSON.parse(Buffer.from(serializePromptArtifactEnvelope(currentPrompt)).toString("utf8")) as {
      manifest: Record<string, unknown> & {
        inputArtifactHash: string;
        contextPackRefs: readonly { readonly contextPackId: string }[];
        production: Record<string, unknown> & {
          evaluatedContextRequirements: readonly { readonly contextPackId: string }[];
          resolvedPayloadAudits: readonly { readonly contextPackId: string }[];
        };
      };
      text: string;
      resolvedContextPacks?: readonly { readonly ref: { readonly contextPackId: string } }[];
    };
    const preUpgradeRefs = serialized.manifest.contextPackRefs.filter((ref) => ref.contextPackId !== "corpus-passages.v1");
    const preUpgradeEvaluated = serialized.manifest.production.evaluatedContextRequirements
      .filter((req) => req.contextPackId !== "corpus-passages.v1");
    const preUpgradeAudits = serialized.manifest.production.resolvedPayloadAudits
      .filter((audit) => audit.contextPackId !== "corpus-passages.v1");
    const preUpgradeSerializedPacks = serialized.resolvedContextPacks
      ?.filter((pack) => pack.ref.contextPackId !== "corpus-passages.v1");
    const { inputArtifactHash: _ignored, ...manifestWithoutHash } = serialized.manifest;
    const preUpgradeManifestWithoutHash = {
      ...manifestWithoutHash,
      contextPackRefs: preUpgradeRefs,
      production: {
        ...serialized.manifest.production,
        rendererHash: preUpgradeHash,
        evaluatedContextRequirements: preUpgradeEvaluated,
        resolvedPayloadAudits: preUpgradeAudits
      }
    };
    const preUpgradeHashDigest = hashAgentContextPack({
      manifest: preUpgradeManifestWithoutHash,
      text: serialized.text
    });
    const preUpgradeBytes = Buffer.from(stableJson({
      manifest: {
        inputArtifactHash: preUpgradeHashDigest,
        ...preUpgradeManifestWithoutHash
      },
      text: serialized.text,
      ...(preUpgradeSerializedPacks === undefined ? {} : { resolvedContextPacks: preUpgradeSerializedPacks })
    }), "utf8");

    const parsedPreUpgrade = parsePromptArtifactEnvelope(preUpgradeBytes, {
      authoritativeResolvedContextPacks: preUpgradePacks
    });
    expect(parsedPreUpgrade.manifest.runType).toBe("contradiction-finder");
    expect(parsedPreUpgrade.manifest.contextPackRefs.map((ref) => ref.contextPackId)).not.toContain("corpus-passages.v1");

    const authority = createMountedProductionPromptReadbackAuthority({
      currentMount: () => ({ workspaceId: "ws_readback_test", rootDir: "/workspace", blobRoot: "/workspace/blobs" })
    });
    const witness = await issueMountedProductionPromptReadback({
      serializedEnvelope: preUpgradeBytes,
      authoritativeResolvedContextPacks: preUpgradePacks,
      authority,
      rereadCanonicalBytes: async () => preUpgradeBytes
    });
    await expect(consumeMountedProductionPromptReadbackWitness(witness, {
      workspaceId: "ws_readback_test",
      taskId: "task_readback_contradiction",
      runId: "run_readback_contradiction",
      runType: "contradiction-finder",
      scopeApplicabilityHash: parsedPreUpgrade.manifest.production!.scopeApplicabilityHash,
      contextPackRefs: parsedPreUpgrade.manifest.contextPackRefs
    })).rejects.toThrow(/current registered specialist renderer/i);
  });

  it("allows readback for the prior main investigation-planner renderer hash while rejecting live execution", async () => {
    const registration = productionSpecialistPromptRegistrationFor("investigation-planner");
    const priorMainHash = "sha256:86a417ae6b70da61006b112810eaa655d02b268c75f3202715e89f6f372b1a93";
    expect(registration.historicalRendererHashes).toContain(priorMainHash);
    expect(registration.rendererHash).not.toBe(priorMainHash);

    const registry = createContextPackRegistry();
    for (const requirement of registration.contextRequirements) {
      if (requirement.requirementMode !== "always") continue;
      const parser = (payload: AgentContextPackJsonValue) => payload;
      Object.defineProperty(parser, "cestusContextPackParserId", { value: requirement.contextPackId });
      registerContextPackPayloadParserAuthority(parser);
      registry.register({
        descriptor: {
          contextPackId: requirement.contextPackId,
          version: 1,
          label: `Readback ${requirement.contextPackId}`,
          maxBytes: 65_536,
          requiredProvenanceKinds: ["event-id"],
          redactionPolicy: "safe-summary",
          sourceProjection: "agent.test"
        },
        parsePayload: parser,
        build: () => buildResolvedContextPack({
          contextPackId: requirement.contextPackId,
          version: 1,
          generatedAt: "2026-07-15T21:00:00.000Z",
          payload: fixturePayload(requirement.contextPackId),
          safeSummary: `Readback ${requirement.contextPackId}.`,
          provenanceRefs: ["evt_readback_fixture"]
        })
      });
    }
    const resolvedContextPacks = await Promise.all(registration.contextRequirements
      .filter((requirement) => requirement.requirementMode === "always")
      .map(async (requirement) => await registry.buildResolved(requirement.contextPackId)));
    const currentPrompt = renderProductionSpecialistPrompt({
      taskId: "task_readback_planner",
      runId: "run_readback_planner",
      runType: "investigation-planner",
      generatedAt: "2026-07-15T21:00:00.000Z",
      scope: { kind: "task", refs: ["task_readback_planner"] },
      resolvedContextPacks
    });
    const historicalBytes = rewriteStoredPromptRendererHash(currentPrompt, priorMainHash);
    const parsedHistorical = parsePromptArtifactEnvelope(historicalBytes, {
      authoritativeResolvedContextPacks: resolvedContextPacks
    });
    expect(parsedHistorical.manifest.runType).toBe("investigation-planner");
    expect(parsedHistorical.manifest.production?.rendererHash).toBe(priorMainHash);

    const authority = createMountedProductionPromptReadbackAuthority({
      currentMount: () => ({ workspaceId: "ws_readback_test", rootDir: "/workspace", blobRoot: "/workspace/blobs" })
    });
    const witness = await issueMountedProductionPromptReadback({
      serializedEnvelope: historicalBytes,
      authoritativeResolvedContextPacks: resolvedContextPacks,
      authority,
      rereadCanonicalBytes: async () => historicalBytes
    });
    await expect(consumeMountedProductionPromptReadbackWitness(witness, {
      workspaceId: "ws_readback_test",
      taskId: "task_readback_planner",
      runId: "run_readback_planner",
      runType: "investigation-planner",
      scopeApplicabilityHash: parsedHistorical.manifest.production!.scopeApplicabilityHash,
      contextPackRefs: parsedHistorical.manifest.contextPackRefs
    })).rejects.toThrow(/current registered specialist renderer/i);

    expect(() => verifyProductionSpecialistPromptArtifact({
      taskId: "task_readback_planner",
      runId: "run_readback_planner",
      runType: "investigation-planner",
      generatedAt: "2026-07-15T21:00:00.000Z",
      scope: { kind: "task", refs: ["task_readback_planner"] },
      resolvedContextPacks,
      artifact: parsedHistorical
    })).toThrow(/renderer hash mismatch/i);
  });

  it.each([
    {
      runType: "timeline-builder" as const,
      preUpgradeHash: "sha256:4e4e211a462f7c41e095a0d836056677ec5db144e94fd987a17d5be1d2a8700a" as const,
      expectedPreUpgradePackCount: 6,
      scope: { kind: "task" as const, refs: ["task_readback_timeline"] }
    },
    {
      runType: "report-builder" as const,
      preUpgradeHash: "sha256:2782c17062b750fd63549e4110572f372c8c2a5f32a7c7ac1cdae6f013eda976" as const,
      expectedPreUpgradePackCount: 8,
      scope: { kind: "task" as const, refs: ["task_readback_report"] }
    },
    {
      runType: "prr-negotiation" as const,
      preUpgradeHash: "sha256:809789e7fa8b084bf45f327104cf9881fe7ec099bc0b6123058a98398f1d6484" as const,
      expectedPreUpgradePackCount: 7,
      scope: { kind: "prr-request" as const, refs: ["prr_readback_001"], associatedPrrRequestId: "prr_readback_001" }
    }
  ])("allows readback for pre-upgrade $runType prompts without corpus-passages.v1 while rejecting active execution", async ({
    runType,
    preUpgradeHash,
    expectedPreUpgradePackCount,
    scope
  }) => {
    const registration = productionSpecialistPromptRegistrationFor(runType);
    expect(registration.historicalRendererHashes).toContain(preUpgradeHash);
    expect(registration.rendererHash).not.toBe(preUpgradeHash);

    const registry = createContextPackRegistry();
    for (const requirement of registration.contextRequirements) {
      if (requirement.requirementMode !== "always") continue;
      const parser = (payload: AgentContextPackJsonValue) => payload;
      Object.defineProperty(parser, "cestusContextPackParserId", { value: requirement.contextPackId });
      registerContextPackPayloadParserAuthority(parser);
      registry.register({
        descriptor: {
          contextPackId: requirement.contextPackId,
          version: 1,
          label: `Readback ${requirement.contextPackId}`,
          maxBytes: 65_536,
          requiredProvenanceKinds: ["event-id"],
          redactionPolicy: "safe-summary",
          sourceProjection: "agent.test"
        },
        parsePayload: parser,
        build: () => buildResolvedContextPack({
          contextPackId: requirement.contextPackId,
          version: 1,
          generatedAt: "2026-07-15T21:00:00.000Z",
          payload: fixturePayload(requirement.contextPackId),
          safeSummary: `Readback ${requirement.contextPackId}.`,
          provenanceRefs: ["evt_readback_fixture"],
          ...(requirement.contextPackId === "prr-read-model.v1" ? { scope: { kind: "prr-request", id: "prr_readback_001" } } : {})
        })
      });
    }
    const currentResolved = await Promise.all(registration.contextRequirements
      .filter((requirement) => requirement.requirementMode === "always")
      .map(async (requirement) => await registry.buildResolved(requirement.contextPackId)));
    const taskId = `task_readback_${runType}`;
    const runId = `run_readback_${runType}`;
    const currentPrompt = renderProductionSpecialistPrompt({
      taskId,
      runId,
      runType,
      generatedAt: "2026-07-15T21:00:00.000Z",
      scope,
      resolvedContextPacks: currentResolved
    });
    const preUpgradePacks = currentResolved.filter((pack) => pack.ref.contextPackId !== "corpus-passages.v1");
    expect(preUpgradePacks).toHaveLength(expectedPreUpgradePackCount);
    const serialized = JSON.parse(Buffer.from(serializePromptArtifactEnvelope(currentPrompt)).toString("utf8")) as {
      manifest: Record<string, unknown> & {
        inputArtifactHash: string;
        contextPackRefs: readonly { readonly contextPackId: string }[];
        production: Record<string, unknown> & {
          evaluatedContextRequirements: readonly { readonly contextPackId: string }[];
          resolvedPayloadAudits: readonly { readonly contextPackId: string }[];
        };
      };
      text: string;
      resolvedContextPacks?: readonly { readonly ref: { readonly contextPackId: string } }[];
    };
    const { inputArtifactHash: _ignored, ...manifestWithoutHash } = serialized.manifest;
    const preUpgradeManifestWithoutHash = {
      ...manifestWithoutHash,
      contextPackRefs: serialized.manifest.contextPackRefs.filter((ref) => ref.contextPackId !== "corpus-passages.v1"),
      production: {
        ...serialized.manifest.production,
        rendererHash: preUpgradeHash,
        evaluatedContextRequirements: serialized.manifest.production.evaluatedContextRequirements
          .filter((req) => req.contextPackId !== "corpus-passages.v1"),
        resolvedPayloadAudits: serialized.manifest.production.resolvedPayloadAudits
          .filter((audit) => audit.contextPackId !== "corpus-passages.v1")
      }
    };
    const preUpgradeHashDigest = hashAgentContextPack({
      manifest: preUpgradeManifestWithoutHash,
      text: serialized.text
    });
    const preUpgradeSerializedPacks = serialized.resolvedContextPacks
      ?.filter((pack) => pack.ref.contextPackId !== "corpus-passages.v1");
    const preUpgradeBytes = Buffer.from(stableJson({
      manifest: {
        inputArtifactHash: preUpgradeHashDigest,
        ...preUpgradeManifestWithoutHash
      },
      text: serialized.text,
      ...(preUpgradeSerializedPacks === undefined ? {} : { resolvedContextPacks: preUpgradeSerializedPacks })
    }), "utf8");

    const parsedPreUpgrade = parsePromptArtifactEnvelope(preUpgradeBytes, {
      authoritativeResolvedContextPacks: preUpgradePacks
    });
    expect(parsedPreUpgrade.manifest.runType).toBe(runType);
    expect(parsedPreUpgrade.manifest.production?.rendererHash).toBe(preUpgradeHash);
    expect(parsedPreUpgrade.manifest.contextPackRefs).toHaveLength(expectedPreUpgradePackCount);
    expect(parsedPreUpgrade.manifest.contextPackRefs.map((ref) => ref.contextPackId)).not.toContain("corpus-passages.v1");

    const authority = createMountedProductionPromptReadbackAuthority({
      currentMount: () => ({ workspaceId: "ws_readback_test", rootDir: "/workspace", blobRoot: "/workspace/blobs" })
    });
    const witness = await issueMountedProductionPromptReadback({
      serializedEnvelope: preUpgradeBytes,
      authoritativeResolvedContextPacks: preUpgradePacks,
      authority,
      rereadCanonicalBytes: async () => preUpgradeBytes
    });
    await expect(consumeMountedProductionPromptReadbackWitness(witness, {
      workspaceId: "ws_readback_test",
      taskId,
      runId,
      runType,
      scopeApplicabilityHash: parsedPreUpgrade.manifest.production!.scopeApplicabilityHash,
      contextPackRefs: parsedPreUpgrade.manifest.contextPackRefs
    })).rejects.toThrow(/current registered specialist renderer/i);

    expect(() => verifyProductionSpecialistPromptArtifact({
      taskId,
      runId,
      runType,
      generatedAt: "2026-07-15T21:00:00.000Z",
      scope,
      resolvedContextPacks: currentResolved,
      artifact: parsedPreUpgrade
    })).toThrow(/renderer hash mismatch/i);
  });
});

function rewriteStoredPromptRendererHash(
  prompt: Awaited<ReturnType<typeof productionPrompt>>,
  rendererHash: `sha256:${string}`
): Buffer {
  const serialized = JSON.parse(Buffer.from(serializePromptArtifactEnvelope(prompt)).toString("utf8")) as {
    manifest: Record<string, unknown> & { inputArtifactHash: string; production: Record<string, unknown> };
    text: string;
    resolvedContextPacks?: unknown;
  };
  const { inputArtifactHash: _ignored, ...manifestWithoutHash } = serialized.manifest;
  const updatedManifestWithoutHash = {
    ...manifestWithoutHash,
    production: {
      ...serialized.manifest.production,
      rendererHash
    }
  };
  const inputArtifactHash = hashAgentContextPack({
    manifest: updatedManifestWithoutHash,
    text: serialized.text
  });
  const rewritten = {
    manifest: {
      inputArtifactHash,
      ...updatedManifestWithoutHash
    },
    text: serialized.text,
    ...(serialized.resolvedContextPacks === undefined ? {} : { resolvedContextPacks: serialized.resolvedContextPacks })
  };
  return Buffer.from(stableJson(rewritten), "utf8");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function productionPrompt() {
  const registry = createContextPackRegistry();
  const registration = productionSpecialistPromptRegistrationFor("evidence-triage");
  for (const requirement of registration.contextRequirements) {
    if (requirement.requirementMode !== "always") continue;
    const parser = (payload: AgentContextPackJsonValue) => payload;
    Object.defineProperty(parser, "cestusContextPackParserId", { value: requirement.contextPackId });
    registerContextPackPayloadParserAuthority(parser);
    registry.register({
      descriptor: {
        contextPackId: requirement.contextPackId,
        version: 1,
        label: `Readback ${requirement.contextPackId}`,
        maxBytes: 16_384,
        requiredProvenanceKinds: ["event-id"],
        redactionPolicy: "safe-summary",
        sourceProjection: "agent.test"
      },
      parsePayload: parser,
      build: () => buildResolvedContextPack({
        contextPackId: requirement.contextPackId,
        version: 1,
        generatedAt: "2026-07-15T21:00:00.000Z",
        payload: fixturePayload(requirement.contextPackId),
        safeSummary: `Readback ${requirement.contextPackId}.`,
        provenanceRefs: ["evt_readback_fixture"]
      })
    });
  }
  const resolvedContextPacks = await Promise.all(registration.contextRequirements
    .filter((requirement) => requirement.requirementMode === "always")
    .map(async (requirement) => await registry.buildResolved(requirement.contextPackId)));
  return renderProductionSpecialistPrompt({
    taskId: "task_readback_test",
    runId: "run_readback_test",
    runType: "evidence-triage",
    generatedAt: "2026-07-15T21:00:00.000Z",
    scope: { kind: "workspace", refs: ["ws_readback_test"] },
    resolvedContextPacks
  });
}

function expectedReadback(prompt: Awaited<ReturnType<typeof productionPrompt>>) {
  const production = prompt.manifest.production;
  if (production?.schemaVersion !== "agent-production-prompt-binding.v1") {
    throw new Error("Expected a production V1 prompt.");
  }
  return {
    workspaceId: "ws_readback_test",
    taskId: "task_readback_test",
    runId: "run_readback_test",
    runType: "evidence-triage" as const,
    scopeApplicabilityHash: production.scopeApplicabilityHash,
    contextPackRefs: prompt.manifest.contextPackRefs
  };
}

function fixturePayload(contextPackId: string): AgentContextPackJsonValue {
  switch (contextPackId) {
    case "accepted-graph-projection.v1": return { items: { assertions: [{ assertionId: "assertion_001", evidenceId: "ev_001", safeStatement: "Evidence requires review." }], entities: [], relationships: [] } };
    case "prr-read-model.v1": return { schemaVersion: "prr-read-model-context.v1", scope: { kind: "prr-request", id: "prr_readback_001" }, lifecycle: { status: "sent", agencyName: "Example Agency", jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" } }, requestStream: { requestCreatedEventId: "evt_prr_created_001", streamHeadEventId: "evt_prr_sent_001", streamHighWaterMark: 2, sourceEventIds: ["evt_prr_created_001", "evt_prr_sent_001"] }, deadline: null, fee: null, narrowing: null, correspondence: { outbound: [], inbound: [] }, production: { batches: [], evidenceIds: ["ev_001"], exemptions: [], denial: null, appeal: null, stalling: { possible: false, confirmed: false, signals: [] }, escalation: null }, diagnostics: [], gates: [], sourceRefs: { correspondence: [], evidence: [] }, omissions: [] };
    case "jurisdiction-pack-summary.v1": return { schemaVersion: "jurisdiction-pack-summary-context.v1", packName: "us-federal-foia", packVersion: "0.1.0", jurisdiction: "United States Federal", citedRules: [{ id: "rule_foia_001", ruleRef: "jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_001", kind: "deadline", label: "FOIA deadline", citation: "5 USC 552(a)(6)(A)" }], advisoryPosture: { summary: "Advisory only." }, omissions: [] };
    case "evidence-summary.v1": return { items: [{ evidenceId: "ev_001", ingestionEventId: "evt_ingested_001", contentHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111", safeNarrative: "Evidence is available." }] };
    case "timeline-draft-summary.v1": return { items: [], omissions: ["No prior timeline draft is selected."] };
    case "contradiction-candidate-summary.v1": return { items: [], omissions: ["No prior contradiction candidate summary is selected."] };
    case "corpus-passages.v1": return { schemaVersion: "corpus-passages.v1", status: "unbound", trust: "untrusted-source-text", queryPlan: { exact: [], bm25: [] }, bm25: "not-run", passages: [], omitted: { outOfScope: 0, governance: 0, secretRisk: 0, overLength: 0, budget: 0 } };
    case "governance-locks.v1": return { items: { activeLocks: [{ lockId: "lock_001", lockKind: "review", safeReason: "Human review.", activatedBy: "agent_test", activatedAt: "2026-07-15T21:00:00.000Z", relatedEventIds: ["evt_lock_001"], projectionEventIds: ["evt_lock_001"] }], governanceRestrictions: [] } };
    case "agent-memory-summary.v1": return { memory: { activeMemory: ["Preserve review caveats."], aggregateCounts: { active: 1 }, sourceEventIds: ["evt_memory_001"], artifactHashes: [] } };
    case "task-run-history.v1": return { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.test", tasks: [{ taskId: "task_readback_test", status: "queued", statusReasonCode: "Awaiting review." }], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 1 }, sourceEventIds: ["evt_task_001"], artifactHashes: [] } };
    case "workspace-runtime-status.v1": return { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "portable-workspace", bindPosture: "bound", authPosture: "none", projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } };
    default: throw new Error(`Unexpected readback fixture context ${contextPackId}`);
  }
}
