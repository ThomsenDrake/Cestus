import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileBlobStore } from "../src/blob-store.js";
import type { AppendableKnowledgeEvent, KnowledgeEvent } from "../src/contracts.js";
import { EvidenceReviewService, EvidenceService, containsCredentialShapedEvidenceText } from "../src/evidence-service.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import { goldenIngestionLedgerEvents } from "../../ingestion/test/fixtures/golden-ingestion-ledger.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cestus-evidence-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("EvidenceService", () => {
  it("stores raw content and appends an evidence.ingested event", async () => {
    const blobStore = new FileBlobStore(dir);
    const ledger = new InMemoryEventLedger();
    const service = new EvidenceService({ blobStore, ledger });
    const content = Buffer.from("public record body");

    const event = await service.ingest({
      evidenceId: "ev_service_001",
      content,
      mediaType: "text/plain",
      source: { kind: "file", label: "record.txt", uri: "file:///records/record.txt" },
      actor: { id: "actor_reviewer", kind: "human", label: "Reviewer" }
    });

    const storedContent = await blobStore.get(event.payload.contentHash as `sha256:${string}`);
    const streamEvents = await ledger.readStream("evidence_ev_service_001");

    expect(storedContent.toString("utf8")).toBe("public record body");
    expect(streamEvents).toHaveLength(1);
    expect(streamEvents[0]).toEqual(event);
    expect(event).toMatchObject({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_service_001",
      sequence: 1,
      context: {
        actor: { id: "actor_reviewer", kind: "human", label: "Reviewer" },
        correlationId: "corr_ev_service_001",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        evidenceId: "ev_service_001",
        source: { kind: "file", label: "record.txt", uri: "file:///records/record.txt" },
        mediaType: "text/plain",
        sizeBytes: content.byteLength
      }
    });
    expect(event.context.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(event.payload.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("prepares an evidence-backed assertion proposal without accepting graph truth", async () => {
    const ledger = new InMemoryEventLedger();
    await seedEvents(ledger, [...goldenIngestionLedgerEvents, evidenceIngestedEvent()]);
    const service = new EvidenceReviewService({
      ledger,
      now: () => "2026-07-05T12:08:00.000Z"
    });

    const input = {
      assertionId: "as_evidence_candidate_001",
      evidenceId: "ev_ing_001",
      subjectRef: "ent_agency_001",
      predicate: "agency.name",
      object: "Example Agency",
      confidence: 0.82,
      actor: { id: "actor_reviewer", kind: "human" as const, label: "Reviewer" }
    };
    const result = await service.prepareAssertionCandidate(input);
    const replay = await service.prepareAssertionCandidate(input);
    const events = await ledger.readAll();

    expect(result).toMatchObject({
      assertionId: "as_evidence_candidate_001",
      evidenceReferences: [{
        evidenceId: "ev_ing_001",
        contentHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111"
      }],
      reviewState: "proposed",
      reviewRequired: true,
      event: {
        type: "assertion.proposed",
        payload: {
          assertionId: "as_evidence_candidate_001",
          evidenceId: "ev_ing_001",
          reviewState: "proposed"
        }
      }
    });
    expect(replay.event.id).toBe(result.event.id);
    expect(events.filter((event) => event.type === "assertion.proposed")).toHaveLength(1);

    await expect(service.prepareAssertionCandidate({
      ...input,
      object: "Different Agency"
    })).rejects.toThrow(/already exists with different proposal content/);
  });

  it("keeps a model-authored proposal unaccepted and binds it to its exact completed turn", async () => {
    const ledger = new InMemoryEventLedger();
    const evidence = evidenceIngestedEvent();
    await seedEvents(ledger, [...goldenIngestionLedgerEvents, evidence]);
    const service = new EvidenceReviewService({ ledger });
    const actor = { id: "agent_default", kind: "agent", label: "Resident agent" } as const;
    const audit = { invocationId: "inv_graph_review", runId: "run_graph_review", providerId: "provider_test", modelFamily: "test-model" };
    const streamId = "agent_model_invocation_inv_graph_review";
    const artifactHash = `sha256:${"a".repeat(64)}` as const;
    const context = { ...evidence.context, actor };
    const requested = await ledger.append({
      type: "agent.model-invocation.requested",
      version: 1,
      streamId,
      context,
      payload: { ...audit, inputArtifactHash: artifactHash, safetyClass: "provider-approved" }
    });
    const input = {
      assertionId: "as_model_review",
      evidenceId: "ev_ing_001",
      predicate: "agency.name",
      object: "Example Agency",
      confidence: 0.9,
      actor,
      modelInvocation: { runId: audit.runId, invocationId: audit.invocationId, completedEventId: requested.id }
    };
    await expect(service.prepareAssertionCandidate(input)).rejects.toThrow("exact completed model invocation");
    const completed = await ledger.append({
      type: "agent.model-invocation.completed",
      version: 1,
      streamId,
      context: { ...context, causationId: requested.id },
      payload: { ...audit, outputArtifactHash: artifactHash, completedAt: context.occurredAt }
    });
    input.modelInvocation.completedEventId = completed.id;
    await expect(service.prepareAssertionCandidate({
      ...input,
      modelInvocation: { ...input.modelInvocation, runId: "run_foreign" }
    })).rejects.toThrow("exact completed model invocation");
    await expect(service.prepareAssertionCandidate({
      ...input,
      actor: { ...actor, id: "agent_foreign" }
    })).rejects.toThrow("exact completed model invocation");

    const proposed = await service.prepareAssertionCandidate(input);
    expect(await service.prepareAssertionCandidate(input)).toEqual(proposed);
    expect(await ledger.readStream(proposed.event.streamId)).toEqual([proposed.event]);
    const [ingested] = await ledger.readStream(evidence.streamId);
    expect(proposed.event.context.causationId).toBe(ingested?.id);
    expect(proposed.event.payload).toMatchObject({
      reviewState: "proposed",
      modelProvenance: { ...audit, completedInvocationEventId: completed.id }
    });
  });

  it("fails closed before proposing from quarantined or provenance-incomplete evidence", async () => {
    const quarantinedLedger = new InMemoryEventLedger();
    await seedEvents(quarantinedLedger, [
      ...goldenIngestionLedgerEvents,
      evidenceIngestedEvent(),
      quarantinedEvent()
    ]);
    const quarantinedService = new EvidenceReviewService({ ledger: quarantinedLedger });
    const input = {
      assertionId: "as_evidence_candidate_blocked",
      evidenceId: "ev_ing_001",
      predicate: "agency.name",
      object: "Example Agency",
      confidence: 0.82,
      actor: { id: "actor_reviewer", kind: "human" as const, label: "Reviewer" }
    };

    await expect(quarantinedService.prepareAssertionCandidate(input)).rejects.toThrow(/Quarantined evidence/);
    expect((await quarantinedLedger.readAll()).some((event) => event.type === "assertion.proposed")).toBe(false);

    const incompleteLedger = new InMemoryEventLedger();
    await seedEvents(incompleteLedger, [evidenceIngestedEvent()]);
    const incompleteService = new EvidenceReviewService({ ledger: incompleteLedger });
    await expect(incompleteService.prepareAssertionCandidate(input)).rejects.toThrow(/occurrence lineage is missing/);
    expect((await incompleteLedger.readAll()).some((event) => event.type === "assertion.proposed")).toBe(false);
  });

  it("requires human import approval for the exact completed scan before proposing", async () => {
    const ledger = new InMemoryEventLedger();
    const wrongScanEvents = goldenIngestionLedgerEvents.map((event) =>
      event.type === "ingestion.import.approved"
        ? { ...event, payload: { ...event.payload, scanBatchId: "scan_wrong" } }
        : event
    );
    await seedEvents(ledger, [...wrongScanEvents, evidenceIngestedEvent()]);
    const before = await ledger.readAll();

    await expect(new EvidenceReviewService({ ledger }).prepareAssertionCandidate({
      assertionId: "as_wrong_scan_candidate",
      evidenceId: "ev_ing_001",
      predicate: "agency.name",
      object: "Example Agency",
      confidence: 0.82,
      actor: { id: "actor_reviewer", kind: "human", label: "Reviewer" }
    })).rejects.toThrow(/Human import approval provenance is missing/);
    expect(await ledger.readAll()).toEqual(before);
  });

  it("rejects credential-shaped proposal material at the durable service boundary", async () => {
    const ledger = new InMemoryEventLedger();
    await seedEvents(ledger, [...goldenIngestionLedgerEvents, evidenceIngestedEvent()]);
    const before = await ledger.readAll();

    await expect(new EvidenceReviewService({ ledger }).prepareAssertionCandidate({
      assertionId: "as_credential_candidate",
      evidenceId: "ev_ing_001",
      predicate: "agency.name",
      object: "access_token=super-sensitive-value-123",
      confidence: 0.82,
      actor: { id: "actor_reviewer", kind: "human", label: "Reviewer" }
    })).rejects.toThrow(/credential-shaped/i);
    expect(await ledger.readAll()).toEqual(before);
  });

  it.each([
    ["The committee voted by secret ballot.", true],
    ["The minutes say access_token=fixture-sensitive-value.", false],
    ['"secret": "fixture-sensitive-value"', false],
    ["client-secret fixture-sensitive-value", false],
    ["Authorization: Bearer fixture-authorization-value", false],
    [["sk", "live", "fictional0000000000000000"].join("_"), false],
    ["The Deputy Secretary signed the authorization.", true],
    ["Statutory Authorization: 8 U.S.C. § 1357(g)", true],
    ["Authorization: granted", true],
    ["Credential: office", true],
    ["Authorization: Basic training", true],
    ["Authorization: Basic agreement.", true],
    ["Authorization: Basic Training", true],
    ["Authorization: Basic Authority", true],
    ["Basic Authority", true],
    ["The bearer documentation was filed.", true],
    ["Authorization: Bearer of the records", true],
    ["Authorization: digest of the statute", true],
    ["Credential: token of the agreement", true],
    ["Credential: negotiate the agreement", true],
    ["Bearer: fixture-authorization-value", false],
    ["Bearer=fixture-authorization-value", false],
    ["Bearer secrettokenvalue", false],
    ["Authorization: Bearer \"secrettoken\"", false],
    ["Authorization: Basic dXNlcjpwYXNz", false],
    ["{\"Cookie\": \"sid=123\"}", false],
    ["curl -H 'Set-Cookie: sid=123'", false],
    ["?session=abc123", false],
    ["AWS_SECRET_ACCESS_KEY: ...", false],
    ["JWT_SECRET: ...", false],
    ["STRIPE_SECRET=...", false],
    ["WEBHOOK_SECRET=...", false],
    ["Cookie: sessionid=abc", false],
    ["session=abc", false],
    ["Authorization Bearer fixture-authorization-value", false],
    ["AWS_SECRET_ACCESS_KEY=abc123", false],
    ["GITHUB_TOKEN", true]
  ])("distinguishes ordinary prose from credential values in supporting quotes: %s", async (quote, allowed) => {
    const ledger = new InMemoryEventLedger();
    await seedEvents(ledger, [...goldenIngestionLedgerEvents, evidenceIngestedEvent()]);
    const prepared = new EvidenceReviewService({ ledger }).prepareAssertionCandidate({
      assertionId: "as_supported_candidate",
      evidenceId: "ev_ing_001",
      predicate: "vote.held",
      object: true,
      confidence: 0.82,
      grounding: { claimKind: "documented-fact", sourceActor: null, asOfDate: null, quote, startUtf16: 0, endUtf16: quote.length },
      actor: { id: "actor_reviewer", kind: "human", label: "Reviewer" }
    });
    if (allowed) await expect(prepared).resolves.toMatchObject({ event: { payload: { grounding: { quote } } } });
    else await expect(prepared).rejects.toThrow(/credential-shaped/i);
  });
});

async function seedEvents(ledger: InMemoryEventLedger, events: readonly KnowledgeEvent[]): Promise<void> {
  for (const event of events) {
    const { id: _id, sequence: _sequence, ...appendable } = event;
    await ledger.append(appendable as AppendableKnowledgeEvent);
  }
}

function evidenceIngestedEvent(): KnowledgeEvent {
  return {
    id: "evt_ing_evidence_ingested",
    type: "evidence.ingested",
    version: 1,
    streamId: "evidence_ev_ing_001",
    sequence: 1,
    context: {
      actor: { id: "actor_investigator", kind: "human", label: "Investigator" },
      occurredAt: "2026-07-05T12:04:00.000Z",
      correlationId: "corr_ingestion_golden",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    },
    payload: {
      evidenceId: "ev_ing_001",
      source: { kind: "file", label: "a.txt", uri: "file:///source/contracts/a.txt" },
      contentHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      mediaType: "text/plain",
      sizeBytes: 4
    }
  };
}

function quarantinedEvent(): KnowledgeEvent {
  return {
    id: "evt_ing_evidence_quarantined",
    type: "evidence.quarantined",
    version: 1,
    streamId: "evidence_ev_ing_001",
    sequence: 2,
    context: {
      actor: { id: "actor_investigator", kind: "human", label: "Investigator" },
      occurredAt: "2026-07-05T12:06:00.000Z",
      causationId: "evt_ing_evidence_ingested",
      correlationId: "corr_ingestion_golden",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0" }
    },
    payload: {
      evidenceId: "ev_ing_001",
      quarantineId: "quarantine_ing_001",
      quarantinedBy: "actor_investigator",
      reason: "Governance review is required.",
      lockLevel: "workflow"
    }
  };
}

describe("credential-shaped evidence text", () => {
  it("reads statutory and legal prose and still rejects secret values", () => {
    const prose = [
      "This Memorandum of Agreement grants authorization to the Sheriff.",
      "The Deputy Secretary and the Secretary signed the credential of office.",
      "The committee voted by secret ballot.",
      "The bearer of the records described the token of the agreement.",
      "Statutory Authorization: 8 U.S.C. § 1357(g)",
      "Authorization: granted\nCredential: office",
      "Authorization: Basic training",
      "Authorization: Basic agreement.",
      "Authorization: Basic Training",
      "Authorization: Basic Authority",
      "Basic Authority",
      "The bearer documentation was filed.",
      "Authorization: Bearer of the records",
      "Authorization: digest of the statute",
      "Credential: token of the agreement",
      "Credential: negotiate the agreement",
      "name: Ada\nAuthorization: Basic training\nCredential: office",
      "GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY"
    ];
    for (const text of prose) expect(containsCredentialShapedEvidenceText(text)).toBe(false);
    const secrets = [
      "api_key: fixture-sensitive-value",
      "Authorization: Bearer fixture-authorization-value",
      "password=fixture-sensitive-value",
      "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----",
      ["sk", "live", "fictional0000000000000000"].join("_"),
      ["sk", "test", "fictional0000000000000000"].join("_"),
      ["sk", "proj", "fictional0000000000000000"].join("_"),
      ["ghp", "fictional000000000000000000000000"].join("_"),
      ["github", "pat", "fictional000000000000"].join("_"),
      ["AKIA", "FICTIONAL00000000"].join(""),
      ["ASIA", "FICTIONAL00000000"].join(""),
      "access_token=fixture-sensitive-value",
      '"secret": "fixture-sensitive-value"',
      "client-secret fixture-sensitive-value",
      "Cookie: sessionid=abc",
      "Set-Cookie: a=b",
      "X-Cookie: raw",
      "session=abc",
      "Authorization Bearer fixture-authorization-value",
      "Bearer fixture-authorization-value",
      "Bearer: fixture-authorization-value",
      "Bearer=fixture-authorization-value",
      "Bearer secrettokenvalue",
      "Authorization: Bearer \"secrettoken\"",
      "Authorization: Basic dXNlcjpwYXNz",
      "{\"Cookie\": \"sid=123\"}",
      "curl -H 'Set-Cookie: sid=123'",
      "?session=abc123",
      "AWS_SECRET_ACCESS_KEY: ...",
      "JWT_SECRET: ...",
      "STRIPE_SECRET=...",
      "WEBHOOK_SECRET=...",
      "AWS_SECRET_ACCESS_KEY=abc123",
      "GITHUB_TOKEN=fixture-sensitive-value",
      "JWT_SECRET=fixture-sensitive-value",
      "SESSION_SECRET=fixture-sensitive-value",
      "SECRET_KEY=fixture-sensitive-value",
      "AUTH_TOKEN=fixture-sensitive-value",
      "PRIVATE_KEY=fixture-sensitive-value"
    ];
    for (const text of secrets) expect(containsCredentialShapedEvidenceText(text)).toBe(true);
  });

  it.each([
    "Use the Bearer fixture-authorization-value",
    "Send the Bearer RmljdGlvbmFs",
    "Pass the bearer 00000000-0000-4000-8000-000000000000",
    "Use the\nBearer secrettokenvalue",
    'Authorization: Bearer "Secrettoken"',
    'curl -H "Authorization: Bearer secrettokenvalue"',
    "curl -H 'Authorization: Bearer secrettokenvalue'",
    'Bearer "secrettokenvalue',
    'Authorization: Bearer Abc',
    'Authorization: Bearer FixtureToken',
    '{"Authorization": "Basic Zml4dHVyZTp0ZXN0"}'
  ])("rejects credential-shaped values in bearer text: %s", (text) => {
    expect(containsCredentialShapedEvidenceText(text)).toBe(true);
  });

  it("does not append a ledger event when a secret is rejected at the review boundary", async () => {
    const ledger = new InMemoryEventLedger();
    await seedEvents(ledger, [...goldenIngestionLedgerEvents, evidenceIngestedEvent()]);
    const before = await ledger.readAll();
    await expect(new EvidenceReviewService({ ledger }).prepareAssertionCandidate({
      assertionId: "as_secret_document",
      evidenceId: "ev_ing_001",
      predicate: "agency.name",
      object: "Authorization: Bearer fixture-authorization-value",
      confidence: 0.82,
      actor: { id: "actor_reviewer", kind: "human", label: "Reviewer" }
    })).rejects.toThrow(/credential-shaped/i);
    expect(await ledger.readAll()).toEqual(before);
  });
});
