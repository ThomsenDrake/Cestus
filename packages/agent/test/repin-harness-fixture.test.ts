import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadBatch } from "@helix-db/helix-db";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryHelixGraphTransport, WATERMARK_NODE_LABEL, sha256ContentHash, type HelixReadClient } from "../../helix-contrib/src/index.js";
import { createFixtureHelixReadClient } from "../fixtures/fixture-helix-read-client.js";
import "../../../scripts/helix/repin-harness-fixture.js";
import { selectHarnessEval } from "../../../scripts/helix/harness-eval.js";
import { isExactNormalizedSpan } from "../src/investigation-harness.js";
import {
  assembleRepinCorpus,
  buildPinnedFixture,
  DEFAULT_PINNED_FIXTURE_PATH,
  expectedPinnedCounts,
  parsePinnedFixture,
  publicSourcePath,
  readLedgerEventsReadOnly,
  runRepinFromArgv,
  scorePinnedFixture,
  scorePinnedFixtureFile,
  type RepinCorpus
} from "../src/repin-harness-fixture.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { AppendableKnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import { extractionMediaType, localExtractorIdentity } from "../../ontology/src/extraction-contracts.js";
import { rebuildHelixFromLedger } from "../../ontology/src/helix-adapter.js";
import { HelixProjectionLagError, ledgerWatermarkFromEvents } from "../../ontology/src/helix-watermark.js";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";

const actor = { id: "actor_test", kind: "human" as const, label: "Test Investigator" };
const databaseName = "ws_i4_repin";
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("eval:repin", () => {
  it("pins exact ledger spans, keeps the 48-hour row wrong, and does not write the sqlite ledger", async () => {
    const synthetic = await buildSyntheticLedger();
    const before = readFileSync(synthetic.ledgerPath);
    const corpus = await assembleRepinCorpus({
      databaseName,
      events: await readLedgerEventsReadOnly(synthetic.ledgerPath),
      derivativeStore: synthetic.derivativeStore,
      client: synthetic.transport
    });
    expect(readFileSync(synthetic.ledgerPath).equals(before)).toBe(true);
    expect(corpus.ledgerWatermark.revision).toBe(synthetic.events.length);
    expect(corpus.passages.some((passage) => passage.text.includes("api_key="))).toBe(true);

    const fixture = await buildPinnedFixture(corpus, { now: "2026-11-29T00:00:00.000Z" });
    const scored = await scorePinnedFixture(fixture);
    expect(scored.failures).toEqual([]);
    expect(scored.ok).toBe(true);
    expect(expectedPinnedCounts()).toEqual({ verified: 16, wrong: 1, unverifiable: 3, unsupported: 1 });
    expect(scored.counts).toEqual({ verified: 16, wrong: 1, unverifiable: 3, unsupported: 1 });
    expect(scored.lines).toContain("live-t5600-pinned");
    expect(scored.lines).toContain("ledger-events unchanged");
    expect(scored.lines).toContain("stale-watermark refused");
    expect(scored.lines.some((line) => line.startsWith("watermark revision="))).toBe(true);
    expect(scored.lines).toContain("q1-orange-287g-status verified");
    expect(scored.lines).toContain("q2-prr-163721-email-bodies verified");
    expect(fixture.claims.find((claim) => claim.claimId === "q2-prr-163721-email-bodies")).toMatchObject({
      expected: "verified",
      statement: prr163721EmailBody,
      literals: [
        { type: "string", value: "IGSA" },
        { type: "string", value: "BOA" },
        { type: "string", value: "June 2, 2026" }
      ],
      citation: { evidenceId: "ev_orange_prr_163721_emails" }
    });
    expect(fixture.claims.find((claim) => claim.claimId === "q1-orange-287g-status")).toMatchObject({
      expected: "verified",
      statement: `${ocsoMoaHeading.replace("\n", " ")} ${ocsoMoaIntro}`,
      literals: [
        { type: "string", value: "287(g)" },
        { type: "string", value: "constitutes an agreement" },
        { type: "string", value: "(ICE)" },
        { type: "string", value: "Orange County Sheriff's Office" }
      ],
      citation: { evidenceId: "ev_ocso_moa" }
    });

    const heading = fixture.claims.find((claim) => claim.claimId === "q1-moa-heading");
    const headingPassage = fixture.passages.find((passage) => passage.passageId.endsWith(":0") && passage.evidenceId === "ev_osceola_moa");
    expect(heading?.statement).toBe("MEMORANDUM OF AGREEMENT");
    expect(headingPassage).toBeDefined();
    expect(heading?.citation.quoteHash).toBe(headingPassage?.spanHash);
    expect(headingPassage?.spanHash).toBe(sha256ContentHash(headingPassage?.text ?? ""));
    expect(headingPassage?.sourcePath).toBe("Osceola/287_g__MOU__February_2025_.pdf");
    for (const claim of fixture.claims.filter((candidate) => candidate.expected === "verified")) {
      const passage = fixture.passages.find(
        (candidate) =>
          candidate.evidenceId === claim.citation.evidenceId &&
          candidate.extractionId === claim.citation.extractionId &&
          candidate.locator === claim.citation.locator
      );
      expect(passage).toBeDefined();
      expect(isExactNormalizedSpan(claim.statement, passage?.text ?? "")).toBe(true);
      expect(claim.citation.quoteHash).toBe(passage?.quoteHash);
    }

    const wrong = scored.answer?.flags.find((flag) => flag.claimId === "q2-osceola-48-hours");
    expect(wrong?.classification).toBe("out-of-context");
    expect(wrong?.reason).toContain("ICE hold");
    expect(scored.answer?.statements.map((statement) => statement.claimId)).not.toContain("q2-osceola-48-hours");

    expect(fixture.extractions.find((extraction) => extraction.evidenceId === "ev_seminole_boa")?.extractionStatus).toBe(
      "unextracted"
    );
    expect(fixture.extractions.find((extraction) => extraction.evidenceId === "ev_seminole_perdiem")?.extractionStatus).toBe(
      "parse-failed"
    );
    expect(fixture.claims.find((claim) => claim.claimId === "q1-seminole-boa-scans")?.citation.evidenceId).toBe(
      "ev_seminole_boa"
    );
    const mismatch = fixture.claims.find((claim) => claim.claimId === "q2-orange-iga-renewal-fact");
    const mismatchPassage = fixture.passages.find(
      (passage) => passage.evidenceId === mismatch?.citation.evidenceId && passage.locator === mismatch?.citation.locator
    );
    expect(mismatch?.citation.quoteHash).not.toBe(mismatchPassage?.spanHash);
    expect(fixture.passages.find((passage) => passage.evidenceId === "ev_corrections")?.sourcePath).toBe(
      "Invoice_CORR-2026-300-INV-2.pdf"
    );

    const serialized = JSON.stringify(fixture);
    expect(serialized).not.toContain("api_key=");
    expect(serialized).not.toContain("/home/drake");
    expect(serialized).not.toContain("src_operator_notes");
    expect(serialized).toContain("live-t5600-pinned");

    const outPath = join(synthetic.dir, "i4-live-t5600.pinned.json");
    writeFileSync(outPath, `${JSON.stringify(fixture, null, 2)}\n`);
    const fromFile = await scorePinnedFixtureFile(outPath);
    expect(fromFile.ok).toBe(true);
    expect(fromFile.counts).toEqual(scored.counts);
    expect(parsePinnedFixture(JSON.parse(readFileSync(outPath, "utf8"))).label).toBe("live-t5600-pinned");

    const tainted: RepinCorpus = {
      ...corpus,
      passages: corpus.passages.map((passage) =>
        passage.text.includes("48 hours")
          ? {
              ...passage,
              text: `${passage.text}\napi_key=supersecretvalue`,
              spanHash: sha256ContentHash(`${passage.text}\napi_key=supersecretvalue`),
              quoteHash: sha256ContentHash(`${passage.text}\napi_key=supersecretvalue`)
            }
          : passage
      )
    };
    await expect(buildPinnedFixture(tainted)).rejects.toThrow(/credential-shaped text/);

    const missingHours: RepinCorpus = {
      ...corpus,
      passages: corpus.passages.map((passage) => {
        const text = passage.text.replace("48 hours", "two days");
        return text === passage.text
          ? passage
          : { ...passage, text, spanHash: sha256ContentHash(text), quoteHash: sha256ContentHash(text) };
      })
    };
    await expect(buildPinnedFixture(missingHours)).rejects.toThrow(/q2-osceola-48-hours/);

    let derivativeReads = 0;
    const drifting = {
      async executeRead<R>(batch: Parameters<InMemoryHelixGraphTransport["executeRead"]>[0]): Promise<R> {
        const result = await synthetic.transport.executeRead<Record<string, unknown>>(batch);
        const nodes = result.nodes;
        if (!Array.isArray(nodes)) {
          return result as R;
        }
        return {
          ...result,
          nodes: nodes.map((node) => {
            if (node === null || typeof node !== "object") {
              return node;
            }
            const record = node as Record<string, unknown>;
            if (typeof record.text === "string" && record.text.includes("MEMORANDUM OF AGREEMENT")) {
              return { ...record, text: `${record.text}\ndrifted` };
            }
            return node;
          })
        } as R;
      }
    };
    const guardingStore = {
      async get(hash: Parameters<FileBlobStore["get"]>[0]) {
        derivativeReads += 1;
        return synthetic.derivativeStore.get(hash);
      }
    };
    await expect(
      assembleRepinCorpus({
        databaseName,
        events: synthetic.events,
        derivativeStore: guardingStore,
        client: drifting
      })
    ).rejects.toThrow(/does not match the ledger derivative/);
    expect(derivativeReads).toBeGreaterThan(0);
    expect(readFileSync(synthetic.ledgerPath).equals(before)).toBe(true);
  });

  it("validates retained historical passages without adding them to the repin corpus", async () => {
    const synthetic = await buildSyntheticLedger(undefined, undefined, undefined, "ev_osceola_moa");
    const input = { databaseName, events: synthetic.events, derivativeStore: synthetic.derivativeStore, client: synthetic.transport };
    const corpus = await assembleRepinCorpus(input);
    expect(corpus.passages.filter((passage) => passage.evidenceId === "ev_osceola_moa")
      .map((passage) => passage.extractionId)).toEqual(Array(4).fill("parse_ocr_revision"));
    const drifted: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const response = await synthetic.transport.executeRead<{ nodes?: Record<string, unknown>[] }>(batch);
        if (!batch.toQueryJson().includes('"string":"Passage"') || response.nodes === undefined) return response as R;
        return { nodes: response.nodes.map((row) => row.evidenceId === "ev_osceola_moa" &&
          row.extractionId !== "parse_ocr_revision" ? { ...row, text: "drifted" } : row) } as R;
      }
    };
    await expect(assembleRepinCorpus({ ...input, client: drifted })).rejects.toThrow(/does not match the ledger derivative/);
  });

  it.each([
    { name: "missing", pages: [] },
    { name: "split into separate passages", pages: [{ page: 1, text: ocsoMoaHeading }, { page: 1, text: ocsoMoaIntro }] }
  ])("refuses to repin when the OCSO MOA passage is $name", async ({ pages }) => {
    const synthetic = await buildSyntheticLedger([], pages);
    const corpus = await assembleRepinCorpus({ databaseName, events: synthetic.events, derivativeStore: synthetic.derivativeStore, client: synthetic.transport });
    await expect(buildPinnedFixture(corpus)).rejects.toThrow(/q1-orange-287g-status found no ledger passage.*orangecountyso_tfm_moa/);
  });

  it.each([{ page: 1, status: "extracted" }, { page: 2, status: "partial" }])(
    "pins a missing passage against a $status extraction with no literal match",
    async ({ page, status }) => {
      const synthetic = await buildSyntheticLedger([{ page, text: "United States Marshals Service detention agreement." }]);
      const corpus = await assembleRepinCorpus({ databaseName, events: synthetic.events, derivativeStore: synthetic.derivativeStore, client: synthetic.transport });
      const fixture = await buildPinnedFixture(corpus, { schemaVersion: "i4-harness-fixture.v1" });
      const extraction = fixture.extractions.find((candidate) => candidate.evidenceId === "ev_orange_marshal");
      expect(extraction).toMatchObject({ extractionStatus: status, passageCount: 1, unextracted: false });
      const claim = fixture.claims.find((candidate) => candidate.claimId === "q1-orange-287g-status");
      expect(claim).toMatchObject({ expected: "unverifiable", citation: { evidenceId: "ev_orange_marshal", extractionId: extraction?.extractionId } });
      expect(JSON.parse(claim!.citation.locator)).toMatchObject({ page: 999 });
      const scored = await scorePinnedFixture(fixture);
      expect(scored.ok).toBe(true);
      expect(scored.lines).toContain("q1-orange-287g-status unverifiable");
    }
  );

  it("refuses to pin a missing passage when the matching extraction contains the literal", async () => {
    const synthetic = await buildSyntheticLedger([{ page: 1, text: "The 287(g) agreement is attached." }]);
    const corpus = await assembleRepinCorpus({ databaseName, events: synthetic.events, derivativeStore: synthetic.derivativeStore, client: synthetic.transport });
    await expect(buildPinnedFixture(corpus, { schemaVersion: "i4-harness-fixture.v1" })).rejects.toThrow(/q1-orange-287g-status.*real passage contains a claim literal/);
  });

  it("supports historical v2 fixtures with q2-prr-163721-email-bodies unsupported and refuses v3 repin when email bodies are missing", async () => {
    const synthetic = await buildSyntheticLedger([], undefined, null);
    const corpus = await assembleRepinCorpus({ databaseName, events: synthetic.events, derivativeStore: synthetic.derivativeStore, client: synthetic.transport });
    await expect(buildPinnedFixture(corpus)).rejects.toThrow(/q2-prr-163721-email-bodies found no ledger passage.*src_orange_prr_163721_emails/);
    const v2Fixture = await buildPinnedFixture(corpus, { schemaVersion: "i4-harness-fixture.v2" });
    const scored = await scorePinnedFixture(v2Fixture);
    expect(scored.ok).toBe(true);
    expect(scored.counts).toEqual({ verified: 15, wrong: 1, unverifiable: 3, unsupported: 2 });
    expect(scored.lines).toContain("q2-prr-163721-email-bodies unsupported");
  });

  it("scores the committed T5600 pin and selects it for the default eval", async () => {
    const result = await scorePinnedFixtureFile(DEFAULT_PINNED_FIXTURE_PATH);
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.counts).toEqual({ verified: 16, wrong: 1, unverifiable: 3, unsupported: 1 });
    expect(result.lines).toContain("live-t5600-pinned");
    expect(result.lines.some((line) => line.startsWith("watermark revision="))).toBe(true);
    expect(selectHarnessEval([], true)).toEqual({ kind: "pinned", path: DEFAULT_PINNED_FIXTURE_PATH });
    expect(selectHarnessEval(["--fixture", "other.json"], true)).toEqual({ kind: "pinned", path: "other.json" });
    expect(selectHarnessEval([], false)).toEqual({ kind: "derived" });
  });

  it("refuses a stale watermark before reading derivatives", async () => {
    const ledger = new InMemoryEventLedger();
    await ledger.append({
      type: "ingestion.source.registered",
      version: 1,
      streamId: "ingestion_source_src_osceola_county",
      context: context("corr_stale"),
      payload: {
        sourceCollectionId: "src_osceola_county",
        label: "Osceola County Sheriff's Office",
        mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" },
        rootUri: "file:///productions/osceola",
        workspaceUri: "file:///synthetic/workspace"
      }
    } as AppendableKnowledgeEvent<"ingestion.source.registered">);
    const events = await ledger.readAll();
    const watermark = ledgerWatermarkFromEvents(events);
    let reads = 0;
    await expect(
      assembleRepinCorpus({
        databaseName,
        events,
        derivativeStore: {
          async get() {
            reads += 1;
            throw new Error("derivative read after stale watermark");
          }
        },
        client: createFixtureHelixReadClient([
          {
            label: WATERMARK_NODE_LABEL,
            row: {
              stableKey: "watermark:stale",
              _db: databaseName,
              revision: 0,
              lastAuthorityId: watermark.lastEventId,
              logDigest: watermark.logDigest
            }
          }
        ])
      })
    ).rejects.toBeInstanceOf(HelixProjectionLagError);
    expect(reads).toBe(0);
  });

  it("keeps a home-directory path out of the published source path", () => {
    expect(publicSourcePath("file:///home/drake/productions/Invoice_CORR-2026-300-INV-2.pdf")).toBe(
      "Invoice_CORR-2026-300-INV-2.pdf"
    );
    expect(publicSourcePath("Osceola/287_g__MOU__February_2025_.pdf")).toBe(
      "Osceola/287_g__MOU__February_2025_.pdf"
    );
  });

  it("prints help, refuses a missing workspace, and will not write over the ledger", async () => {
    const help: string[] = [];
    expect(await runRepinFromArgv(["--help"], {}, { stdout: (line) => help.push(line) })).toBe(0);
    expect(help.join("")).toContain("live-t5600-pinned");
    expect(help.join("")).toContain("T5600");

    const missing: string[] = [];
    expect(
      await runRepinFromArgv(["--workspace", join(tmpdir(), "cestus-missing-i4-workspace")], {}, {
        stderr: (line) => missing.push(line)
      })
    ).toBe(1);
    expect(missing.join("")).toContain("does not invent passages");

    const root = mkdtempSync(join(tmpdir(), "cestus-repin-guard-"));
    tempDirs.push(root);
    createPortableWorkspace({
      rootDir: root,
      workspaceId: "ws_i4_guard",
      label: "Guard",
      createdBy: "repin-test"
    });
    const ledgerPath = join(root, "ledger", "ontology.sqlite");
    writeFileSync(ledgerPath, "leave-this-byte-for-byte");
    const refused: string[] = [];
    expect(
      await runRepinFromArgv(["--workspace", root, "--out", ledgerPath], {}, { stderr: (line) => refused.push(line) })
    ).toBe(1);
    expect(refused.join("")).toContain("Refusing to write");
    expect(readFileSync(ledgerPath, "utf8")).toBe("leave-this-byte-for-byte");
  });

  it("does not call Helix writes or derivative puts", () => {
    const source = readFileSync(new URL("../src/repin-harness-fixture.ts", import.meta.url), "utf8");
    expect(source).not.toContain("executeWrite");
    expect(source).not.toContain(".put(");
    expect(source).not.toContain("ledger.append");
  });
});

function context(correlationId: string) {
  return {
    actor,
    occurredAt: "2026-11-28T00:00:00.000Z",
    correlationId,
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0" }
  };
}

const ocsoMoaHeading = "MEMORANDUM OF AGREEMENT\n287(g) Task Force Model";
const ocsoMoaIntro = "This Memorandum of Agreement (MOA) constitutes an agreement between United States Immigration and Customs Enforcement (ICE) and the Orange County Sheriff's Office (OCSO).";
const prr163721EmailBody = "We plan to place both the IGSA and BOA agreements on the consent agenda for the June 2, 2026 BCC meeting.";

async function buildSyntheticLedger(
  marshalPages: readonly { page: number; text: string }[] = [],
  ocsoMoaPages: readonly { page: number; text: string }[] = [{ page: 1, text: `${ocsoMoaHeading}\n\n${ocsoMoaIntro}` }],
  prr163721EmailText: string | null = prr163721EmailBody,
  reextractEvidenceId?: string
): Promise<{
  readonly dir: string;
  readonly ledgerPath: string;
  readonly derivativeStore: FileBlobStore;
  readonly transport: InMemoryHelixGraphTransport;
  readonly events: Awaited<ReturnType<SQLiteEventLedger["readAll"]>>;
}> {
  const dir = mkdtempSync(join(tmpdir(), "cestus-repin-"));
  tempDirs.push(dir);
  const ledgerPath = join(dir, "ledger", "ontology.sqlite");
  const ledger = new SQLiteEventLedger(ledgerPath);
  const blobStore = new FileBlobStore(join(dir, "blobs"));
  const derivativeStore = new FileBlobStore(join(dir, "derivatives"));
  const sources = [
    ["src_osceola_county", "Osceola County Sheriff's Office"],
    ["src_seminole_sheriff", "Seminole County Sheriff"],
    ["src_orange_county", "Orange County"],
    ["src_orange_prr_163721_emails", "Orange County", "agency_src_orange_county"],
    ["src_ocso_287g", "OCSO Task Force Model MOA"],
    ["src_osceola_corrections", "Osceola County Corrections"],
    ["src_operator_notes", "Operator Notes"]
  ] as const;
  for (const [sourceCollectionId, label, agencyId = `agency_${sourceCollectionId}`] of sources) {
    await ledger.append({
      type: "ingestion.source.registered",
      version: 1,
      streamId: `ingestion_source_${sourceCollectionId}`,
      context: context(`corr_${sourceCollectionId}`),
      payload: {
        sourceCollectionId,
        label,
        producer: { agencyId, name: label },
        mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" },
        rootUri: `file:///productions/${sourceCollectionId}`,
        workspaceUri: "file:///synthetic/workspace"
      }
    } as AppendableKnowledgeEvent<"ingestion.source.registered">);
  }

  await addPdf(ledger, blobStore, derivativeStore, {
    evidenceId: "ev_osceola_moa",
    sourceCollectionId: "src_osceola_county",
    importBatchId: "imp_osceola",
    label: "287_g__MOU__February_2025_.pdf",
    occurrencePath: "Osceola/287_g__MOU__February_2025_.pdf",
    pages: [
      {
        page: 1,
        text: "MEMORANDUM OF AGREEMENT\n287(g) Task Force Model\nThe authority cited is INA § 287(g), 8 U.S.C. § 1357(g)."
      },
      { page: 4, text: "Each party shall give notification to the other party within 48 hours of a change." },
      { page: 8, text: "This agreement becomes effective upon signature of both parties." },
      { page: 9, text: "Signed for ICE on February 26, 2025 by the Acting Director." }
    ]
  });
  await addPdf(ledger, blobStore, derivativeStore, {
    evidenceId: "ev_seminole_emails",
    sourceCollectionId: "src_seminole_sheriff",
    importBatchId: "imp_seminole",
    label: "5_Emails_ICE.pdf",
    uri: "Seminole/5_Emails_ICE.pdf",
    pages: [
      { page: 62, text: "This thread is the 287g/Warrant Service Officer (WSO) program, October 12, 2022." },
      { page: 64, text: "Seminole is a WSO site. They currently have 6 active certified WSO staff." },
      {
        page: 87,
        text: [
          "The office proposed becoming an IGA under a 72-hour facility designation.",
          "Interest followed indications that Orange County would not be renewing its IGA.",
          "We look forward to continued collaboration pursuant to our Basic Ordering Agreement and our participation in the 287(g) Task Force and WSO programs."
        ].join("\n")
      }
    ]
  });
  await addPdf(ledger, blobStore, derivativeStore, {
    evidenceId: "ev_seminole_boa",
    sourceCollectionId: "src_seminole_sheriff",
    importBatchId: "imp_seminole",
    label: "_1_BOA.pdf",
    uri: "Seminole/_1_BOA.pdf",
    pages: []
  });
  await addFailed(ledger, blobStore, {
    evidenceId: "ev_seminole_perdiem",
    sourceCollectionId: "src_seminole_sheriff",
    importBatchId: "imp_seminole",
    label: "ICE_housing_per-diem.pdf",
    uri: "Seminole/ICE_housing_per-diem.pdf"
  });
  await addPdf(ledger, blobStore, derivativeStore, {
    evidenceId: "ev_orange_163721",
    sourceCollectionId: "src_orange_county",
    importBatchId: "imp_orange",
    label: "Cost_Estimate___Invoice-_PRR-___163721.pdf",
    uri: "Orange/Cost_Estimate___Invoice-_PRR-___163721.pdf",
    pages: [
      {
        page: 1,
        text: "Invoice PRR-163721 lists a search for 48-hour ICE hold and 72-hour ICE hold.\nTotal Estimate $12.50"
      }
    ]
  });
  await addPdf(ledger, blobStore, derivativeStore, {
    evidenceId: "ev_orange_162016",
    sourceCollectionId: "src_orange_county",
    importBatchId: "imp_orange",
    label: "PRR-162016_Cost_Invoice.pdf",
    uri: "Orange/PRR-162016_Cost_Invoice.pdf",
    pages: [{ page: 1, text: "Invoice PRR-162016 lists a search for IGSA.\nTotal Estimate $275.75" }]
  });
  await addPdf(ledger, blobStore, derivativeStore, {
    evidenceId: "ev_orange_marshal",
    sourceCollectionId: "src_orange_county",
    importBatchId: "imp_orange",
    label: "US_Marshall_Agreement___Documents___2022.pdf",
    uri: "Orange/US_Marshall_Agreement___Documents___2022.pdf",
    pages: marshalPages
  });
  if (ocsoMoaPages.length > 0) {
    await addPdf(ledger, blobStore, derivativeStore, {
      evidenceId: "ev_ocso_moa",
      sourceCollectionId: "src_ocso_287g",
      importBatchId: "imp_ocso_287g",
      label: "OrangeCountySO_TFM_MOA.pdf",
      occurrencePath: "OrangeCountySO_TFM_MOA.pdf",
      pages: ocsoMoaPages
    });
  }
  if (prr163721EmailText !== null) {
    await addText(ledger, blobStore, derivativeStore, {
      evidenceId: "ev_orange_prr_163721_emails",
      sourceCollectionId: "src_orange_prr_163721_emails",
      importBatchId: "imp_orange_prr163721_001",
      label: "PRR-163721_Communication_emails.txt",
      uri: "PRR-163721_Communication_emails.txt",
      text: prr163721EmailText
    });
  }
  await addPdf(ledger, blobStore, derivativeStore, {
    evidenceId: "ev_corrections",
    sourceCollectionId: "src_osceola_corrections",
    importBatchId: "imp_corrections",
    label: "Invoice_CORR-2026-300-INV-2.pdf",
    uri: "file:///home/drake/productions/Invoice_CORR-2026-300-INV-2.pdf",
    pages: [{ page: 1, text: "Invoice CORR-2026-300-INV-2 shows Total Due: $800.10." }]
  });
  await addText(ledger, blobStore, derivativeStore, {
    evidenceId: "ev_operator_notes",
    sourceCollectionId: "src_operator_notes",
    importBatchId: "imp_notes",
    label: "api-notes.txt",
    uri: "file:///home/drake/notes/api-notes.txt",
    text: "api_key=supersecretvalue"
  });

  if (reextractEvidenceId !== undefined) {
    const prior = (await ledger.readAll()).find((event) =>
      event.type === "ingestion.parse.completed" && event.payload.evidenceId === reextractEvidenceId);
    if (prior?.type !== "ingestion.parse.completed") throw new Error("Missing synthetic extraction");
    const parseJobId = "parse_ocr_revision";
    const artifact = JSON.parse((await derivativeStore.get(prior.payload.outputHash as `sha256:${string}`)).toString("utf8"));
    const revised = await derivativeStore.put(Buffer.from(JSON.stringify({ ...artifact, extractionId: parseJobId })));
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: `ingestion_parse_${parseJobId}`,
      context: context("corr_ocr_revision"),
      payload: { ...prior.payload, parseJobId, outputHash: revised.contentHash, completedAt: "2026-11-28T00:03:00.000Z" }
    } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
  }
  const events = await ledger.readAll();
  ledger.close();
  const transport = new InMemoryHelixGraphTransport();
  await rebuildHelixFromLedger({ transport, databaseName, events, blobStore, derivativeStore });
  return { dir, ledgerPath, derivativeStore, transport, events };
}

async function fixtureProducer(ledger: SQLiteEventLedger, sourceCollectionId: string) {
  const registered = (await ledger.readStream(`ingestion_source_${sourceCollectionId}`))
    .find((event): event is KnowledgeEventOf<"ingestion.source.registered"> => event.type === "ingestion.source.registered");
  if (registered?.payload.producer === undefined) throw new Error("Missing synthetic producer.");
  return registered.payload.producer;
}

async function addPdf(
  ledger: SQLiteEventLedger,
  blobStore: FileBlobStore,
  derivativeStore: FileBlobStore,
  input: {
    readonly evidenceId: string;
    readonly sourceCollectionId: string;
    readonly importBatchId: string;
    readonly label: string;
    readonly uri?: string;
    readonly occurrencePath?: string;
    readonly pages: readonly { readonly page: number; readonly text: string }[];
  }
): Promise<void> {
  const storedBlob = await blobStore.put(Buffer.from(`%PDF-1.4\n${input.evidenceId}\n%%EOF\n`, "utf8"));
  const parseJobId = `parse_${input.evidenceId}`;
  const extractedPages = input.pages.map((page) => page.page);
  const maxPage = extractedPages.length === 0 ? 1 : Math.max(...extractedPages);
  const extracted = new Set(extractedPages);
  const coveragePages = Array.from({ length: maxPage }, (_, index) => {
    const page = index + 1;
    return {
      page,
      status: extracted.has(page) ? ("text-extracted" as const) : ("unextracted" as const)
    };
  });
  const partial = coveragePages.some((page) => page.status === "unextracted");
  const passages = input.pages.map((page, index) => ({
    locator: { kind: "pdf" as const, page: page.page, block: index + 1, start: 0, end: page.text.length },
    text: page.text
  }));
  const artifact = {
    schemaVersion: "evidence-extraction.v1" as const,
    extractionId: parseJobId,
    evidenceId: input.evidenceId,
    sourceContentHash: storedBlob.contentHash,
    extractor: { ...localExtractorIdentity, engine: "poppler-pdftotext", engineVersion: "24.02.0" },
    format: "pdf" as const,
    text: passages.map((passage) => passage.text).join("\n\n"),
    pdfCoverage: {
      status: partial ? ("partial" as const) : ("complete" as const),
      pages: coveragePages
    },
    passages
  };
  const storedDerivative = await derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
  if (input.occurrencePath !== undefined) {
    await ledger.append({
      type: "ingestion.occurrence.observed",
      version: 1,
      streamId: `ingestion_occurrence_occ_${input.evidenceId}`,
      context: context(`corr_occ_${input.evidenceId}`),
      payload: {
        occurrenceId: `occ_${input.evidenceId}`,
        scanBatchId: `scan_${input.sourceCollectionId}`,
        sourceCollectionId: input.sourceCollectionId,
        contentHash: storedBlob.contentHash,
        sourcePath: input.occurrencePath,
        sizeBytes: storedBlob.sizeBytes,
        observedAt: "2026-11-28T00:00:00.000Z",
        status: "new"
      }
    } as AppendableKnowledgeEvent<"ingestion.occurrence.observed">);
  }
  await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${input.evidenceId}`,
    context: context(`corr_ev_${input.evidenceId}`),
    payload: {
      evidenceId: input.evidenceId,
      source: {
        kind: "file",
        label: input.label,
        ...(input.uri === undefined ? {} : { uri: input.uri })
      },
      contentHash: storedBlob.contentHash,
      mediaType: "application/pdf",
      sizeBytes: storedBlob.sizeBytes
    }
  } as AppendableKnowledgeEvent<"evidence.ingested">);
  await ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_import_${input.importBatchId}_${input.evidenceId}`,
    context: context(`corr_link_${input.evidenceId}`),
    payload: {
      sourceCollectionId: input.sourceCollectionId,
      importBatchId: input.importBatchId,
      evidenceId: input.evidenceId,
      contentHash: storedBlob.contentHash,
      occurrenceIds: [`occ_${input.evidenceId}`],
      producer: await fixtureProducer(ledger, input.sourceCollectionId)
    }
  } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);
  await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: `ingestion_parse_${parseJobId}`,
    context: context(`corr_parse_${input.evidenceId}`),
    payload: {
      parseJobId,
      sourceCollectionId: input.sourceCollectionId,
      importBatchId: input.importBatchId,
      evidenceId: input.evidenceId,
      lane: "local",
      parser: { ...localExtractorIdentity },
      outputHash: storedDerivative.contentHash,
      outputMediaType: extractionMediaType,
      coverageStatus: partial ? "partial" : "complete",
      completedAt: "2026-11-28T00:01:00.000Z"
    }
  } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
}

async function addFailed(
  ledger: SQLiteEventLedger,
  blobStore: FileBlobStore,
  input: {
    readonly evidenceId: string;
    readonly sourceCollectionId: string;
    readonly importBatchId: string;
    readonly label: string;
    readonly uri: string;
  }
): Promise<void> {
  const storedBlob = await blobStore.put(Buffer.from(`%PDF-1.4\n${input.evidenceId}\n%%EOF\n`, "utf8"));
  const parseJobId = `parse_${input.evidenceId}`;
  await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${input.evidenceId}`,
    context: context(`corr_ev_${input.evidenceId}`),
    payload: {
      evidenceId: input.evidenceId,
      source: { kind: "file", label: input.label, uri: input.uri },
      contentHash: storedBlob.contentHash,
      mediaType: "application/pdf",
      sizeBytes: storedBlob.sizeBytes
    }
  } as AppendableKnowledgeEvent<"evidence.ingested">);
  await ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_import_${input.importBatchId}_${input.evidenceId}`,
    context: context(`corr_link_${input.evidenceId}`),
    payload: {
      sourceCollectionId: input.sourceCollectionId,
      importBatchId: input.importBatchId,
      evidenceId: input.evidenceId,
      contentHash: storedBlob.contentHash,
      occurrenceIds: [`occ_${input.evidenceId}`],
      producer: await fixtureProducer(ledger, input.sourceCollectionId)
    }
  } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);
  await ledger.append({
    type: "ingestion.parse.failed",
    version: 1,
    streamId: `ingestion_parse_${parseJobId}`,
    context: context(`corr_fail_${input.evidenceId}`),
    payload: {
      parseJobId,
      sourceCollectionId: input.sourceCollectionId,
      importBatchId: input.importBatchId,
      evidenceId: input.evidenceId,
      lane: "local",
      parser: { ...localExtractorIdentity },
      failedAt: "2026-11-28T00:02:00.000Z",
      message: "Local extraction failed for this per-diem file.",
      retryable: false
    }
  } as AppendableKnowledgeEvent<"ingestion.parse.failed">);
}

async function addText(
  ledger: SQLiteEventLedger,
  blobStore: FileBlobStore,
  derivativeStore: FileBlobStore,
  input: {
    readonly evidenceId: string;
    readonly sourceCollectionId: string;
    readonly importBatchId: string;
    readonly label: string;
    readonly uri: string;
    readonly text: string;
  }
): Promise<void> {
  const storedBlob = await blobStore.put(Buffer.from(input.text, "utf8"));
  const parseJobId = `parse_${input.evidenceId}`;
  const artifact = {
    schemaVersion: "evidence-extraction.v1" as const,
    extractionId: parseJobId,
    evidenceId: input.evidenceId,
    sourceContentHash: storedBlob.contentHash,
    extractor: { ...localExtractorIdentity },
    format: "text" as const,
    text: input.text,
    passages: [
      {
        locator: { kind: "text" as const, block: 1, start: 0, end: input.text.length },
        text: input.text
      }
    ]
  };
  const storedDerivative = await derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
  await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${input.evidenceId}`,
    context: context(`corr_ev_${input.evidenceId}`),
    payload: {
      evidenceId: input.evidenceId,
      source: { kind: "file", label: input.label, uri: input.uri },
      contentHash: storedBlob.contentHash,
      mediaType: "text/plain",
      sizeBytes: storedBlob.sizeBytes
    }
  } as AppendableKnowledgeEvent<"evidence.ingested">);
  await ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_import_${input.importBatchId}_${input.evidenceId}`,
    context: context(`corr_link_${input.evidenceId}`),
    payload: {
      sourceCollectionId: input.sourceCollectionId,
      importBatchId: input.importBatchId,
      evidenceId: input.evidenceId,
      contentHash: storedBlob.contentHash,
      occurrenceIds: [`occ_${input.evidenceId}`],
      producer: await fixtureProducer(ledger, input.sourceCollectionId)
    }
  } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);
  await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: `ingestion_parse_${parseJobId}`,
    context: context(`corr_parse_${input.evidenceId}`),
    payload: {
      parseJobId,
      sourceCollectionId: input.sourceCollectionId,
      importBatchId: input.importBatchId,
      evidenceId: input.evidenceId,
      lane: "local",
      parser: { ...localExtractorIdentity },
      outputHash: storedDerivative.contentHash,
      outputMediaType: extractionMediaType,
      completedAt: "2026-11-28T00:01:00.000Z"
    }
  } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
}
