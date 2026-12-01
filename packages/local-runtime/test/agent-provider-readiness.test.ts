import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLocalAgentProviderReadiness,
  createLocalAgentProviderConfiguration
} from "../src/agent-provider-readiness.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("local agent provider readiness", () => {
  it("reports Nous as missing local binding when not configured", async () => {
    const dto = await buildLocalAgentProviderReadiness({
      cwd: tempDir(),
      env: {},
      now: () => "2026-07-08T12:10:00.000Z"
    });

    const nousCard = dto.cards.find((card) => card.providerId === "provider_nous_portal");
    expect(nousCard).toMatchObject({
      state: "needs-api-key",
      credentialHealth: "local-binding-missing",
      dataHandlingPosture: "remote-prompt-byte-transfer-gated",
      requiredApprovalClass: "provider-byte-transfer"
    });
    expect(JSON.stringify(dto)).not.toMatch(/authorization:\s*bearer|provider error|response body|runtime-provider-material/i);
  });

  it("reports configured Nous as locally bound while keeping byte transfer gated", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), [
      "CESTUS_AGENT_NOUS_API_KEY=runtime-provider-material",
      "CESTUS_AGENT_NOUS_ENDPOINT=https://inference-api.nousresearch.com/v1/chat/completions",
      "CESTUS_AGENT_NOUS_MODEL=tencent/hy3:free"
    ].join("\n"));

    const dto = await buildLocalAgentProviderReadiness({
      cwd,
      env: {},
      now: () => "2026-07-08T12:10:00.000Z"
    });

    const nousCard = dto.cards.find((card) => card.providerId === "provider_nous_portal");
    expect(nousCard).toMatchObject({
      label: "Nous Portal",
      state: "requires-byte-transfer-approval",
      credentialHealth: "local-binding-healthy",
      dataHandlingPosture: "remote-prompt-byte-transfer-gated",
      requiredApprovalClass: "provider-byte-transfer",
      credentialRefId: "agent_credref_nous_portal"
    });
    expect(JSON.stringify(dto)).not.toMatch(/runtime-provider-material|authorization:\s*bearer|provider error|response body/i);
  });

  it("uses the same configured provider source for runtime adapters and readiness", () => {
    const configured = createLocalAgentProviderConfiguration({
      cwd: tempDir(),
      env: { CESTUS_AGENT_NOUS_API_KEY: "runtime-provider-material" },
      now: () => "2026-07-08T12:10:00.000Z"
    });

    expect(configured.providers.map((provider) => provider.describe().providerId)).toContain("provider_nous_portal");
    expect(configured.readinessRegistry.list().map((provider) => provider.providerId)).toContain("provider_nous_portal");
    expect(configured.credentialReferences.map((ref) => ref.credentialRefId)).toContain("agent_credref_nous_portal");
    expect(JSON.stringify(configured.readinessRegistry.list())).not.toMatch(/runtime-provider-material/i);
  });

  it("loads exact BYOK bindings and reports signed-out subscription and missing key without fallback", async () => {
    const cwd = tempDir();
    const env = {
      CESTUS_AGENT_ANTHROPIC_MODEL: "claude-example",
      CESTUS_AGENT_ANTHROPIC_API_KEY: "anthropic-fixture-material",
      CESTUS_AGENT_GOOGLE_MODEL: "gemini-example",
      CESTUS_AGENT_CHATGPT_MODEL: "gpt-6-astra",
      CESTUS_AGENT_CHATGPT_BIN: "/not-installed/codex",
      CESTUS_AGENT_NOUS_PORTAL_MODEL: "nous-model",
      CESTUS_AGENT_NOUS_API_KEY: "legacy-nous-material"
    };
    const input = { cwd, env, now: () => "2026-07-08T12:10:00.000Z" };
    const configured = createLocalAgentProviderConfiguration(input);
    expect(configured.turnProviders.map(provider => provider.describe().providerId)).toEqual(["provider_anthropic", "provider_chatgpt"]);
    const readiness = await buildLocalAgentProviderReadiness(input);
    expect(readiness.cards).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "provider_anthropic", state: "requires-byte-transfer-approval" }),
      expect.objectContaining({ providerId: "provider_google", state: "needs-api-key" }),
      expect.objectContaining({ providerId: "provider_chatgpt", state: "needs-oauth-sign-in" }),
      expect.objectContaining({ providerId: "provider_nous_portal", state: "needs-api-key" })
    ]));
    expect(JSON.stringify(readiness)).not.toContain("anthropic-fixture-material");
  });

  it("keeps other providers available when the configured ChatGPT model is unsupported", async () => {
    const input = {
      cwd: tempDir(),
      env: {
        CESTUS_AGENT_CHATGPT_MODEL: "unsupported-model",
        CESTUS_AGENT_OPENAI_MODEL: "example-model",
        CESTUS_AGENT_OPENAI_API_KEY: "fixture-key"
      },
      now: () => "2026-07-08T12:10:00.000Z"
    };
    const configured = createLocalAgentProviderConfiguration(input);
    expect(configured.providers.map(provider => provider.describe().providerId)).toEqual([
      "provider_fake_local", "provider_openai"
    ]);
    const readiness = await buildLocalAgentProviderReadiness(input);
    expect(readiness.cards).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "provider_chatgpt", state: "provider-unavailable" }),
      expect.objectContaining({ providerId: "provider_openai", state: "requires-byte-transfer-approval" })
    ]));
  });

  it("ignores an invalid legacy Nous endpoint when explicit Nous Portal is configured", () => {
    const configured = createLocalAgentProviderConfiguration({
      cwd: tempDir(),
      env: {
        CESTUS_AGENT_NOUS_ENDPOINT: "invalid-legacy-endpoint",
        CESTUS_AGENT_NOUS_PORTAL_MODEL: "nous-model",
        CESTUS_AGENT_NOUS_PORTAL_API_KEY: "fixture-key"
      },
      now: () => "2026-07-08T12:10:00.000Z"
    });
    expect(configured.turnProviders.map(provider => provider.describe())).toEqual([
      expect.objectContaining({ providerId: "provider_nous_portal", modelFamilies: ["nous-model"] })
    ]);
  });
});

function tempDir(): string {
  const cwd = mkdtempSync(join(tmpdir(), "cestus-agent-provider-readiness-"));
  tempDirs.push(cwd);
  return cwd;
}
