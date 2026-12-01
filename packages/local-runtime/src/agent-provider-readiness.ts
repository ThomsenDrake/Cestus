import {
  FakeModelProvider,
  SecretMaterial,
  StaticSecretStore,
  buildProviderReadiness,
  byokModelProviders,
  createByokModelProvider,
  createCredentialReference,
  createNousPortalProvider,
  createProviderRegistry,
  providerDescriptorToCapabilityDescriptor,
  type AgentCredentialReference,
  type ModelProviderAdapter,
  type ModelTurnProvider,
  type ProviderCapabilityRegistry,
  type ProviderReadinessDto,
  type SecretStore
} from "../../agent/src/index.js";
import { loadLocalAgentEnv } from "./agent-env.js";
import {
  chatGptAgentModel,
  createAgentSubscriptionProvider,
  describeAgentSubscriptionProvider
} from "./agent-subscription-provider.js";

const nousCredentialRefId = "agent_credref_nous_portal";

export interface LocalAgentProviderConfiguration {
  readonly providers: readonly ModelProviderAdapter[];
  readonly turnProviders: readonly ModelTurnProvider[];
  readonly readinessRegistry: ProviderCapabilityRegistry;
  readonly credentialReferences: readonly AgentCredentialReference[];
  readonly unavailableProviderIds: readonly string[];
  readonly secretStore: SecretStore;
}

export function createLocalAgentProviderConfiguration(input: {
  readonly cwd: string;
  readonly now: () => string;
  readonly env?: Record<string, string | undefined>;
}): LocalAgentProviderConfiguration {
  const localEnv = loadLocalAgentEnv({
    cwd: input.cwd,
    ...(input.env === undefined ? {} : { env: input.env })
  });
  const fakeLocalProvider = createFakeLocalProvider();
  const useLegacyNous = !localEnv.byok.some(entry => entry.name === "nous_portal");
  const unsupportedChatGptModel = localEnv.subscriptions.some(({ name, model }) =>
    name === "chatgpt" && model !== chatGptAgentModel
  );
  const subscriptions = localEnv.subscriptions.flatMap(({ name, model }) =>
    name === "chatgpt" && unsupportedChatGptModel
      ? []
      : [createAgentSubscriptionProvider({ provider: name, model, env: localEnv.cliEnv })]
  );
  const materials: Record<string, SecretMaterial> = {};
  if (useLegacyNous && localEnv.nousApiKey !== undefined) {
    materials[nousCredentialRefId] = SecretMaterial.fromRuntimeValue(localEnv.nousApiKey);
  }
  for (const { name, apiKey } of localEnv.byok) {
    if (apiKey !== undefined) materials[`agent_credref_${name}`] = SecretMaterial.fromRuntimeValue(apiKey);
  }
  const apiKeys = new StaticSecretStore(materials, { now: input.now });
  const subscriptionByRef = new Map(subscriptions.map(adapter => [
    adapter.describe().providerId.replace(/^provider_/, "agent_credref_"), adapter
  ]));
  const secretStore: SecretStore = Object.freeze({
    resolve: (ref: string) => apiKeys.resolve(ref),
    async health(ref: string) {
      const subscription = subscriptionByRef.get(ref);
      if (!subscription) return apiKeys.health(ref);
      const checkedAt = input.now();
      try {
        await subscription.checkSubscription();
        return { credentialRefId: ref, status: "healthy" as const, checkedAt, safeMessage: "Local subscription sign-in is available." };
      } catch {
        return { credentialRefId: ref, status: "missing-binding" as const, checkedAt, safeMessage: "Qualified local subscription sign-in is unavailable." };
      }
    }
  });
  const readinessRegistry = createProviderRegistry();
  readinessRegistry.register(providerDescriptorToCapabilityDescriptor(fakeLocalProvider.describe()));
  const credentialReferences: AgentCredentialReference[] = [];
  const providers: ModelProviderAdapter[] = [fakeLocalProvider];
  if (useLegacyNous) {
    const nousProvider = createNousPortalProvider({
      secretStore,
      ...(localEnv.nousEndpoint === undefined ? {} : { endpointUrl: localEnv.nousEndpoint }),
      ...(localEnv.nousModel === undefined ? {} : { modelId: localEnv.nousModel })
    });
    readinessRegistry.register(providerDescriptorToCapabilityDescriptor(nousProvider.describe()));
    credentialReferences.push(createNousCredentialReference(
      localEnv.nousApiKey === undefined ? "missing-binding" : "linked"
    ));
    if (localEnv.nousApiKey !== undefined) providers.push(nousProvider);
  }
  const turnProviders: ModelTurnProvider[] = [];
  for (const { name, model, apiKey } of localEnv.byok) {
    const adapter = createByokModelProvider({ provider: name, model, secretStore });
    registerTurnProvider(adapter, byokModelProviders[name].label, apiKey !== undefined, false);
  }
  for (const adapter of subscriptions) registerTurnProvider(adapter, adapter.describe().label, true, true);
  const unavailableProviderIds: string[] = [];
  if (unsupportedChatGptModel) {
    const descriptor = describeAgentSubscriptionProvider("chatgpt", chatGptAgentModel);
    readinessRegistry.register({
      ...providerDescriptorToCapabilityDescriptor(descriptor),
      costPolicy: "subscription-entitlement"
    });
    unavailableProviderIds.push(descriptor.providerId);
  }

  return Object.freeze({
    providers: Object.freeze(providers),
    turnProviders: Object.freeze(turnProviders),
    readinessRegistry,
    credentialReferences: Object.freeze(credentialReferences),
    unavailableProviderIds: Object.freeze(unavailableProviderIds),
    secretStore
  });

  function registerTurnProvider(adapter: ModelTurnProvider, label: string, bound: boolean, subscription: boolean) {
    const descriptor = adapter.describe();
    const capability = providerDescriptorToCapabilityDescriptor(descriptor);
    readinessRegistry.register({
      ...capability,
      costPolicy: subscription ? "subscription-entitlement" : "metered-api"
    });
    credentialReferences.push(createCredentialReference({
      credentialRefId: descriptor.providerId.replace(/^provider_/, "agent_credref_"),
      providerId: descriptor.providerId,
      credentialKind: descriptor.credentialKinds[0]!,
      scopeKind: "machine",
      capabilityScopes: ["model-inference", "provider-health"],
      safeLabel: `${label} local binding`,
      authorizedBy: "actor_local_operator",
      authorizedAt: input.now(),
      policyVersion: "agent-provider-auth.v1",
      status: bound ? "linked" : "missing-binding"
    }));
    if (bound) {
      providers.push(adapter);
      turnProviders.push(adapter);
    }
  }
}

export async function buildLocalAgentProviderReadiness(input: {
  readonly cwd: string;
  readonly now: () => string;
  readonly env?: Record<string, string | undefined>;
}): Promise<ProviderReadinessDto> {
  const configured = createLocalAgentProviderConfiguration({
    cwd: input.cwd,
    now: input.now,
    ...(input.env === undefined ? {} : { env: input.env })
  });

  return buildProviderReadiness({
    registry: configured.readinessRegistry,
    credentialReferences: configured.credentialReferences,
    unavailableProviderIds: configured.unavailableProviderIds,
    secretStore: configured.secretStore,
    now: input.now
  });
}

function createFakeLocalProvider(): ModelProviderAdapter {
  return new FakeModelProvider({
    providerId: "provider_fake_local",
    modelFamilies: ["fake-local"],
    responseText: "Fake local provider ready.",
    supportsStructuredOutput: true,
    responseTextForRequest: deterministicLocalSpecialistResponse
  });
}

function deterministicLocalSpecialistResponse(request: {
  readonly invocationId: string;
  readonly inputText?: string;
}): string {
  if (!request.invocationId.endsWith("_evidence_triage")) {
    return "Fake local provider ready.";
  }
  return JSON.stringify({
    dossierSummary: "Mounted evidence metadata was triaged into review-only local derivative artifacts.",
    safeSummaries: [],
    governanceFlags: [],
    duplicateGroups: [],
    evidenceGaps: [],
    assertionCandidates: [],
    requestProviderParseApproval: false,
    requestGovernanceReview: false,
    requestQuarantineReview: false,
    requestAssertionProposalReview: false
  });
}

function createNousCredentialReference(
  status: "linked" | "missing-binding"
): AgentCredentialReference {
  return createCredentialReference({
    credentialRefId: nousCredentialRefId,
    providerId: "provider_nous_portal",
    credentialKind: "api-key-bearer",
    scopeKind: "machine",
    capabilityScopes: ["model-inference", "provider-health"],
    safeLabel: "Nous Portal local binding",
    authorizedBy: "actor_local_operator",
    authorizedAt: "2026-07-08T00:00:00.000Z",
    policyVersion: "agent-provider-auth.v1",
    status
  });
}
