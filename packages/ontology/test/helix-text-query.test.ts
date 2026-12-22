import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadBatch } from "@helix-db/helix-db";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPropertyContainsAnyBatch,
  HelixClient,
  HelixTextIndexError,
  HttpHelixGraphTransport,
  type HelixReadClient
} from "../../helix-contrib/src/index.js";
import { computeLedgerLogDigest } from "../src/helix-adapter.js";
import {
  queryHelixPassages,
  queryHelixPassagesByBm25,
  toHelixQueryReport
} from "../src/helix-text-query.js";
import { readHelixWatermark } from "../src/helix-watermark.js";
import { SQLiteEventLedger } from "../src/sqlite-event-ledger.js";
import {
  formatHelixQueryText,
  formatHelixQueryUsage,
  parseHelixQueryArgs,
  resolveHelixQueryDatabase,
  runHelixQueryCli,
  type HelixQueryCliOptions
} from "../../../scripts/helix/query.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { evidenceEvent } from "./ledger-contract.test-helper.js";

const TERMS = ["287(g)", "287g", "WSO", "Task Force Model"] as const;
const HASH_DOC = `sha256:${"b".repeat(64)}`;
const HASH_PASSAGE = `sha256:${"a".repeat(64)}`;
const HASH_ORANGE = `sha256:${"c".repeat(64)}`;
const HASH_ORANGE_PASSAGE = `sha256:${"d".repeat(64)}`;
const HASH_LOOSE = `sha256:${"e".repeat(64)}`;
const LONG_PREFIX = "x".repeat(200);
const LONG_SUFFIX = "y".repeat(200);

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("helix:query argument parsing", () => {
  it("parses OR terms, filters, json, and endpoint defaults", () => {
    const parsed = parseHelixQueryArgs(
      [
        "--workspace",
        "ws_i4_corridor",
        "--contains",
        "287(g)",
        "--contains",
        "287g",
        "--contains",
        "WSO",
        "--contains",
        "WSO",
        "--contains",
        "Task Force Model",
        "--agency",
        "src_seminole_sheriff",
        "--min-agencies",
        "2",
        "--json"
      ],
      {}
    );

    expect(parsed).toEqual({
      kind: "ok",
      options: {
        helixUrl: "http://127.0.0.1:6969",
        workspace: "ws_i4_corridor",
        terms: ["287(g)", "287g", "WSO", "Task Force Model"],
        agency: "src_seminole_sheriff",
        minAgencies: 2,
        json: true,
        allowStale: false
      }
    });
    expect(formatHelixQueryUsage()).toContain("--allow-stale");
    expect(
      okOptions(parseHelixQueryArgs(["--workspace", "ws_x", "--contains", "a", "--allow-stale"], {})).allowStale
    ).toBe(true);
  });

  it("reads defaults from the environment and lets flags override them", () => {
    const parsed = parseHelixQueryArgs(["--contains", "alpha", "--helix-url", "http://127.0.0.1:6971"], {
      CESTUS_WORKSPACE_ROOT: "/srv/cestus/i4-workspace",
      CESTUS_HELIX_URL: "http://127.0.0.1:6969",
      CESTUS_HELIX_DATABASE: "ws_from_env"
    });
    expect(okOptions(parsed).helixUrl).toBe("http://127.0.0.1:6971");
    expect(okOptions(parsed).workspace).toBe("/srv/cestus/i4-workspace");
    expect(okOptions(parsed).helixDatabase).toBe("ws_from_env");
    expect(okOptions(parsed).json).toBe(false);
  });

  it("rejects missing inputs, bad thresholds, and unknown flags", () => {
    expect(parseHelixQueryArgs(["--workspace", "ws_i4_corridor"], {}).kind).toBe("error");
    expect(parseHelixQueryArgs(["--contains", "alpha"], {}).kind).toBe("error");
    expect(parseHelixQueryArgs(["--workspace", "ws_i4_corridor", "--contains", "   "], {}).kind).toBe("error");
    expect(parseHelixQueryArgs(["--workspace", "ws_i4_corridor", "--contains", "--json"], {}).kind).toBe("error");
    expect(parseHelixQueryArgs(["--workspace", "ws_x", "--contains", "a", "--min-agencies", "0"], {}).kind).toBe("error");
    expect(parseHelixQueryArgs(["--workspace", "ws_x", "--contains", "a", "--min-agencies", "2.5"], {}).kind).toBe("error");
    expect(parseHelixQueryArgs(["--workspace", "ws_x", "--contains", "a", "--nope"], {}).kind).toBe("error");
    expect(parseHelixQueryArgs(["--help", "--contains"], {})).toEqual({ kind: "help" });
    expect(parseHelixQueryArgs(["--workspace", "ws_x", "--contains", "a", "--bm25", "task force"], {}).kind).toBe("error");
    expect(parseHelixQueryArgs(["--workspace", "ws_x", "--bm25", "--json"], {}).kind).toBe("error");
    expect(formatHelixQueryUsage()).toContain("--bm25 <query>");
    expect(formatHelixQueryUsage()).not.toContain("vector");
  });

  it("parses one BM25 query without contains terms", () => {
    const parsed = parseHelixQueryArgs(["--workspace", "ws_i4_corridor", "--bm25", "task force", "--json"], {});
    expect(parsed).toEqual({
      kind: "ok",
      options: {
        helixUrl: "http://127.0.0.1:6969",
        workspace: "ws_i4_corridor",
        terms: [],
        bm25: "task force",
        json: true,
        allowStale: false
      }
    });
  });

  it("resolves a workspace root from its manifest or a database id directly", () => {
    const root = mkdtempSync(join(tmpdir(), "helix-query-"));
    tempDirs.push(root);
    createPortableWorkspace({
      rootDir: root,
      workspaceId: "ws_query_fixture",
      label: "Query fixture",
      createdBy: "actor_test"
    });
    const ledgerPath = join(root, "ledger", "ontology.sqlite");
    expect(existsSync(ledgerPath)).toBe(false);

    expect(resolveHelixQueryDatabase({ workspace: root, helixDatabase: undefined })).toBe("ws_query_fixture");
    expect(existsSync(ledgerPath)).toBe(false);
    expect(resolveHelixQueryDatabase({ workspace: "ws_i4_corridor", helixDatabase: undefined })).toBe("ws_i4_corridor");
    expect(resolveHelixQueryDatabase({ workspace: root, helixDatabase: "ws_override" })).toBe("ws_override");
    expect(() => resolveHelixQueryDatabase({ workspace: "/tmp/cestus-missing-workspace-fe42", helixDatabase: undefined })).toThrow(
      /not found/
    );

    const broken = mkdtempSync(join(tmpdir(), "helix-query-secret-"));
    tempDirs.push(broken);
    writeFileSync(join(broken, "cestus-workspace.json"), JSON.stringify({ version: 1, apiKey: "nope" }));
    expect(() => resolveHelixQueryDatabase({ workspace: broken, helixDatabase: undefined })).toThrow(/forbidden key/);
  });
});

describe("helix passage query shaping", () => {
  it("joins document and agency fields and ignores Document.sourceLabel", async () => {
    const { client, batches } = fixtureClient();
    const result = await queryHelixPassages(client, {
      databaseName: "ws_i4_corridor",
      terms: [...TERMS],
      minAgencies: 2
    });

    expect(batches.map((batch) => batch.toQueryJson())).toContain(
      buildPropertyContainsAnyBatch({
        label: "Passage",
        databaseName: "ws_i4_corridor",
        property: "text",
        terms: [...TERMS],
        binding: "passages"
      }).toQueryJson()
    );
    for (const batch of batches) {
      expect(JSON.parse(batch.toQueryJson()).request_type).toBe("read");
    }

    const seminoleText = `${LONG_PREFIX} 287(g) task force ${LONG_SUFFIX}`;
    expect(result.agency).toBeNull();
    expect(result.minAgencies).toBe(2);
    expect(result.summary).toMatchObject({
      hitCount: 3,
      agencyCount: 2,
      spansMinAgencies: true
    });
    expect(result.summary.hitsByAgency).toEqual([
      { agencyName: "Orange County", sourceCollectionId: "src_orange", hitCount: 1 },
      { agencyName: "Seminole County Sheriff", sourceCollectionId: "src_seminole_sheriff", hitCount: 1 },
      { agencyName: null, sourceCollectionId: null, hitCount: 1 }
    ]);
    expect(result.hits.map((hit) => hit.passageId)).toEqual([
      "passage:ev_orange:parse:0",
      "passage:ev_sem:parse:0",
      "passage:ev_loose:parse:0"
    ]);

    const seminole = result.hits[1];
    expect(seminole).toMatchObject({
      passageId: "passage:ev_sem:parse:0",
      locator: "{\"kind\":\"page\",\"page\":4}",
      documentId: "doc:ev_sem",
      evidenceId: "ev_sem",
      contentHash: HASH_DOC,
      sourceCollectionId: "src_seminole_sheriff",
      agencyName: "Seminole County Sheriff"
    });
    expect(seminole?.snippet).toContain("287(g)");
    expect(seminole?.snippet.startsWith("...")).toBe(true);
    expect(seminole?.snippet.endsWith("...")).toBe(true);
    expect(seminole?.snippet.length).toBeLessThan(seminoleText.length);
    expect(result.hits[0]?.snippet).toBe("WSO memorandum");
    expect(result.hits[2]).toMatchObject({
      documentId: null,
      evidenceId: "ev_loose",
      contentHash: HASH_LOOSE,
      sourceCollectionId: null,
      agencyName: null,
      snippet: "See 287g appendix"
    });

    const report = toHelixQueryReport(result, "http://127.0.0.1:6969");
    expect(report.ok).toBe(true);
    expect(report.endpoint).toBe("http://127.0.0.1:6969");
    expect(report.database).toBe("ws_i4_corridor");
    expect(formatHelixQueryText(report)).toContain("spans at least 2 agencies: yes");
    expect(formatHelixQueryText(report)).toContain("Seminole County Sheriff");
    expect(formatHelixQueryText(report)).not.toContain("Ingest Snapshot");
    expect(formatHelixQueryText(report)).not.toContain("stale:");
    const staleReport = toHelixQueryReport(result, "http://127.0.0.1:6969", true);
    expect(staleReport.stale).toBe(true);
    expect(formatHelixQueryText(staleReport)).toContain("stale: true");
  });

  it("filters by Agency.name or source id and reports when the span check fails", async () => {
    const { client } = fixtureClient();
    const byLabel = await queryHelixPassages(client, {
      databaseName: "ws_i4_corridor",
      terms: [...TERMS],
      agency: "orange county",
      minAgencies: 2
    });
    expect(byLabel.hits.map((hit) => hit.passageId)).toEqual(["passage:ev_orange:parse:0"]);
    expect(byLabel.summary.spansMinAgencies).toBe(false);
    expect(formatHelixQueryText(toHelixQueryReport(byLabel, "http://127.0.0.1:6969"))).toContain(
      "spans at least 2 agencies: no"
    );

    const bySource = await queryHelixPassages(client, {
      databaseName: "ws_i4_corridor",
      terms: [...TERMS],
      agency: "src_seminole_sheriff"
    });
    expect(bySource.hits.map((hit) => hit.agencyName)).toEqual(["Seminole County Sheriff"]);
    expect(bySource.minAgencies).toBeNull();
    expect(bySource.summary.spansMinAgencies).toBeNull();

    const staleLabel = await queryHelixPassages(client, {
      databaseName: "ws_i4_corridor",
      terms: [...TERMS],
      agency: "Ingest Snapshot Seminole"
    });
    expect(staleLabel.hits).toEqual([]);
    expect(staleLabel.summary.agencyCount).toBe(0);
  });

  it("does not read source labels or write through the query module", () => {
    const source = readFileSync(new URL("../src/helix-text-query.ts", import.meta.url), "utf8");
    expect(source).not.toContain("sourceLabel");
    expect(source).not.toContain("executeWrite");
    expect(source).not.toContain("sqlite");
    const cli = readFileSync(new URL("../../../scripts/helix/query.ts", import.meta.url), "utf8");
    expect(cli).not.toContain("executeWrite");
    expect(cli).not.toContain("SQLiteEventLedger");
    expect(cli).not.toContain("syncLedgerToHelix");
    expect(cli).toContain("openReadOnlyEventLedger");
    expect(cli).toContain("assertHelixWatermarkCurrent");
    expect(cli).toContain("readHelixWatermark");
    expect(cli).not.toContain("assertHelixProjectionCaughtUp");
  });

  it("rejects a higher unreadable watermark instead of falling back to an older head", async () => {
    const batches: ReadBatch[] = [];
    const client: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        batches.push(batch);
        return {
          nodes: [
            {
              stableKey: "watermark:old",
              revision: 2,
              lastAuthorityId: "evt_new",
              logDigest: `sha256:${"b".repeat(64)}`
            },
            {
              stableKey: "watermark:bad",
              revision: 9,
              lastAuthorityId: "evt_bad",
              logDigest: "not-a-hash"
            }
          ]
        } as R;
      }
    };
    await expect(readHelixWatermark(client, "ws_i4_corridor")).rejects.toThrow(/above revision 2/);
    expect(batches[0]?.toQueryJson()).toContain("_AppendOnlyWatermark");
  });
});

describe("helix:query cli runner", () => {
  it("prints JSON from a mocked client and does not open a client for help or bad args", async () => {
    let opened = 0;
    const help = await runHelixQueryCli(["--help"], {
      env: {},
      stdout: () => undefined,
      openClient: () => {
        opened += 1;
        throw new Error("should not open");
      }
    });
    expect(help).toBe(0);

    const errors: string[] = [];
    const missing = await runHelixQueryCli(["--contains", "alpha"], {
      env: {},
      stderr: (line) => errors.push(line),
      openClient: () => {
        opened += 1;
        throw new Error("should not open");
      }
    });
    expect(missing).toBe(1);
    expect(opened).toBe(0);
    expect(errors.join("")).toMatch(/workspace/i);

    const { client } = fixtureClient();
    let closed = false;
    let stdout = "";
    const code = await runHelixQueryCli(
      [
        "--workspace",
        "ws_i4_corridor",
        "--contains",
        "287(g)",
        "--contains",
        "287g",
        "--contains",
        "WSO",
        "--contains",
        "Task Force Model",
        "--json",
        "--min-agencies",
        "2",
        "--allow-stale"
      ],
      {
        env: {},
        stdout: (line) => {
          stdout += line;
        },
        stderr: () => undefined,
        openClient: () => ({
          endpoint: "http://127.0.0.1:6969",
          executeRead: client.executeRead.bind(client),
          close: async () => {
            closed = true;
          }
        })
      }
    );
    expect(code).toBe(0);
    expect(closed).toBe(true);
    const report = JSON.parse(stdout) as {
      ok: boolean;
      stale?: boolean;
      summary: { spansMinAgencies: boolean };
      hits: Array<{ agencyName: string | null }>;
    };
    expect(report.ok).toBe(true);
    expect(report.stale).toBe(true);
    expect(report.summary.spansMinAgencies).toBe(true);
    expect(report.hits.some((hit) => hit.agencyName === "Seminole County Sheriff")).toBe(true);
  });

  it("returns a JSON error when the read fails", async () => {
    let stderr = "";
    let stdout = "";
    const code = await runHelixQueryCli(
      ["--workspace", "ws_i4_corridor", "--contains", "alpha", "--json", "--allow-stale"],
      {
        env: {},
        stdout: (line) => {
          stdout += line;
        },
        stderr: (line) => {
          stderr += line;
        },
        openClient: () => ({
          async executeRead() {
            throw new Error("connection refused");
          }
        })
      }
    );
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Warning:");
    expect(JSON.parse(stderr.slice(stderr.lastIndexOf("{")))).toEqual({ ok: false, error: "connection refused" });
  });

  it("answers when the projection watermark matches the ledger head", async () => {
    const workspace = await workspaceWithLedgerHead();
    const before = readFileSync(workspace.ledgerPath);
    const run = await runWorkspaceQuery(workspace.root, watermarkNodes(workspace.events, false));
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.closed).toBe(true);
    const report = JSON.parse(run.stdout) as { ok: boolean; stale?: boolean; summary: { hitCount: number } };
    expect(report.ok).toBe(true);
    expect(report.stale).toBeUndefined();
    expect(report.summary.hitCount).toBeGreaterThan(0);
    expect(readFileSync(workspace.ledgerPath).equals(before)).toBe(true);
  });

  it("exits non-zero when the projection watermark lags the ledger head", async () => {
    const workspace = await workspaceWithLedgerHead();
    const before = readFileSync(workspace.ledgerPath);
    const head = workspace.events.at(-1);
    if (head === undefined) {
      throw new Error("expected a ledger head");
    }
    const run = await runWorkspaceQuery(workspace.root, watermarkNodes(workspace.events, true), { json: true });
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.closed).toBe(true);
    const error = JSON.parse(run.stderr) as { ok: boolean; error: string };
    expect(error.ok).toBe(false);
    expect(error.error).toContain("HELIX_PROJECTION_LAG");
    expect(error.error).toContain(
      `Ledger head: revision=${workspace.events.length} lastAuthorityId=${head.id} logDigest=${computeLedgerLogDigest(workspace.events)}`
    );
    expect(error.error).toContain("Projection watermark:");
    expect(error.error).toContain("lastAuthorityId=evt_stale_authority");
    expect(error.error).toContain(`logDigest=sha256:${"ab".repeat(32)}`);
    expect(readFileSync(workspace.ledgerPath).equals(before)).toBe(true);
  });

  it("continues with stale: true when --allow-stale overrides a lagging projection", async () => {
    const workspace = await workspaceWithLedgerHead();
    const run = await runWorkspaceQuery(workspace.root, watermarkNodes(workspace.events, true), {
      json: true,
      allowStale: true
    });
    expect(run.code).toBe(0);
    expect(run.stderr).toContain("Warning:");
    expect(run.stderr).toContain("Continuing because --allow-stale was set.");
    expect(run.stderr).toContain("Ledger head:");
    expect(run.stderr).toContain("Projection watermark:");
    const report = JSON.parse(run.stdout) as { ok: boolean; stale?: boolean; hits: unknown[] };
    expect(report.ok).toBe(true);
    expect(report.stale).toBe(true);
    expect(report.hits.length).toBeGreaterThan(0);
  });

  it("requires --allow-stale when workspace is a database id with no ledger root", async () => {
    let opened = 0;
    let stderr = "";
    let stdout = "";
    const refused = await runHelixQueryCli(["--workspace", "ws_i4_corridor", "--contains", "287(g)"], {
      env: {},
      stdout: (line) => {
        stdout += line;
      },
      stderr: (line) => {
        stderr += line;
      },
      openClient: () => {
        opened += 1;
        throw new Error("should not open");
      }
    });
    expect(refused).toBe(1);
    expect(opened).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toContain("freshness can't be checked");
    expect(stderr).toContain("database id with no ledger root");
    expect(stderr).toContain("--allow-stale");

    stderr = "";
    const envOnly = await runHelixQueryCli(["--contains", "287(g)"], {
      env: { CESTUS_HELIX_DATABASE: "ws_from_env" },
      stderr: (line) => {
        stderr += line;
      },
      openClient: () => {
        opened += 1;
        throw new Error("should not open");
      }
    });
    expect(envOnly).toBe(1);
    expect(opened).toBe(0);
    expect(stderr).toContain("freshness can't be checked");
    expect(stderr).toContain("no ledger root");
    expect(stderr).toContain("--allow-stale");

    const { client } = fixtureClient();
    let warning = "";
    let json = "";
    const allowed = await runHelixQueryCli(
      ["--workspace", "ws_i4_corridor", "--contains", "287(g)", "--json", "--allow-stale"],
      {
        env: {},
        stdout: (line) => {
          json += line;
        },
        stderr: (line) => {
          warning += line;
        },
        openClient: () => ({
          endpoint: "http://127.0.0.1:6969",
          executeRead: client.executeRead.bind(client)
        })
      }
    );
    expect(allowed).toBe(0);
    expect(warning).toContain("Warning:");
    expect(warning).toContain("freshness can't be checked");
    expect(warning).toContain("Continuing because --allow-stale was set.");
    const report = JSON.parse(json) as { stale?: boolean; ok: boolean };
    expect(report.ok).toBe(true);
    expect(report.stale).toBe(true);
  });

  it("exits non-zero when the watermark is missing, ahead, tied, or unreadable", async () => {
    const workspace = await workspaceWithLedgerHead();
    const head = workspace.events.at(-1);
    if (head === undefined) {
      throw new Error("expected a ledger head");
    }
    const digest = computeLedgerLogDigest(workspace.events);
    const matching = watermarkRecord({
      revision: workspace.events.length,
      lastAuthorityId: head.id,
      logDigest: digest
    });
    const otherHead = watermarkRecord({
      revision: workspace.events.length,
      lastAuthorityId: "evt_other_head",
      logDigest: `sha256:${"ef".repeat(32)}`
    });
    const ahead = watermarkRecord({
      revision: workspace.events.length + 4,
      lastAuthorityId: head.id,
      logDigest: digest
    });
    const unreadable = {
      stableKey: "watermark:bad",
      revision: workspace.events.length + 5,
      lastAuthorityId: "evt_bad",
      logDigest: "not-a-hash"
    };

    const missing = await runWorkspaceQuery(workspace.root, []);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stderr).error).toContain("Projection watermark: none");

    const aheadRun = await runWorkspaceQuery(workspace.root, [ahead]);
    expect(aheadRun.code).toBe(1);
    expect(JSON.parse(aheadRun.stderr).error).toContain(`helix=${workspace.events.length + 4}`);
    expect(JSON.parse(aheadRun.stderr).error).toContain(`ledger=${workspace.events.length}`);
    expect(JSON.parse(aheadRun.stderr).error).toContain(`lastAuthorityId=${head.id}`);

    const tied = await runWorkspaceQuery(workspace.root, [matching, otherHead], { allowStale: true });
    expect(tied.code).toBe(1);
    expect(tied.stdout).toBe("");
    expect(tied.stderr).toContain("disagree at revision");

    const hidden = await runWorkspaceQuery(workspace.root, [matching, unreadable], { allowStale: true });
    expect(hidden.code).toBe(1);
    expect(hidden.stdout).toBe("");
    expect(hidden.stderr).toContain("not a readable checkpoint");
  });

  it("checks an empty workspace ledger without creating the ledger file", async () => {
    const root = mkdtempSync(join(tmpdir(), "helix-query-empty-"));
    tempDirs.push(root);
    createPortableWorkspace({
      rootDir: root,
      workspaceId: "ws_query_empty",
      label: "Empty query fixture",
      createdBy: "actor_test"
    });
    const ledgerPath = join(root, "ledger", "ontology.sqlite");
    expect(existsSync(ledgerPath)).toBe(false);
    const run = await runWorkspaceQuery(root, []);
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    const report = JSON.parse(run.stdout) as { ok: boolean; stale?: boolean };
    expect(report.ok).toBe(true);
    expect(report.stale).toBeUndefined();
    expect(existsSync(ledgerPath)).toBe(false);

    const emptyHead = await runWorkspaceQuery(root, [
      watermarkRecord({
        revision: 0,
        lastAuthorityId: "empty",
        logDigest: computeLedgerLogDigest([])
      })
    ]);
    expect(emptyHead.code).toBe(0);
    expect(emptyHead.stderr).toBe("");
    expect(existsSync(ledgerPath)).toBe(false);

    const foreign = await runWorkspaceQuery(root, [
      watermarkRecord({
        revision: 2,
        lastAuthorityId: "evt_foreign",
        logDigest: `sha256:${"cd".repeat(32)}`
      })
    ]);
    expect(foreign.code).toBe(1);
    expect(foreign.stdout).toBe("");
    expect(JSON.parse(foreign.stderr).error).toContain("HELIX_PROJECTION_LAG");
    expect(JSON.parse(foreign.stderr).error).toContain("Ledger head: revision=0 lastAuthorityId=empty");
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it("prints BM25 hits with scores and fails visibly when the index is not active", async () => {
    const batches: string[] = [];
    let stdout = "";
    const active = await runHelixQueryCli(["--workspace", "ws_i4_corridor", "--bm25", "task force", "--json", "--allow-stale"], {
      env: {},
      stdout: (line) => {
        stdout += line;
      },
      openClient: () => ({
        endpoint: "http://127.0.0.1:6969",
        async executeRead<R>(batch: ReadBatch): Promise<R> {
          const json = batch.toQueryJson();
          batches.push(json);
          expect(JSON.parse(json).request_type).toBe("read");
          if (json.includes("text_search_nodes")) {
            expect(json).not.toContain("vector");
            expect(json).toContain("ws_i4_corridor");
            return {
              passages: [
                {
                  $id: "9",
                  $label: "Passage",
                  $score: 2.5,
                  stableKey: "passage:ev_sem:parse:0",
                  _db: "ws_i4_corridor",
                  evidenceId: "ev_sem",
                  contentHash: HASH_PASSAGE,
                  locator: "{\"kind\":\"page\",\"page\":4}",
                  text: `${LONG_PREFIX} task force ${LONG_SUFFIX}`
                }
              ]
            } as R;
          }
          if (json.includes('"string":"Document"')) {
            return { nodes: documentRows() } as R;
          }
          if (json.includes('"string":"ExtractionRecord"')) {
            return { nodes: [] } as R;
          }
          if (json.includes('"string":"Agency"')) {
            return { nodes: agencyRows() } as R;
          }
          throw new Error(`unexpected read ${json}`);
        }
      })
    });
    expect(active).toBe(0);
    const report = JSON.parse(stdout) as {
      retrieval?: string;
      stale?: boolean;
      hits: Array<{ passageId: string; score?: number; agencyName: string | null; snippet: string }>;
    };
    expect(report.retrieval).toBe("bm25");
    expect(report.stale).toBe(true);
    expect(report.hits[0]).toMatchObject({
      passageId: "passage:ev_sem:parse:0",
      score: 2.5,
      agencyName: "Seminole County Sheriff"
    });
    expect(report.hits[0]?.snippet).toContain("task force");
    expect(batches.some((batch) => batch.includes("text_search_nodes"))).toBe(true);

    let stderr = "";
    let failedStdout = "";
    const inactive = await runHelixQueryCli(["--workspace", "ws_i4_corridor", "--bm25", "task force", "--json", "--allow-stale"], {
      env: {},
      stdout: (line) => {
        failedStdout += line;
      },
      stderr: (line) => {
        stderr += line;
      },
      openClient: () => ({
        async executeRead() {
          throw new HelixTextIndexError("index_not_found", "Helix text index is not active (index_not_found).");
        }
      })
    });
    expect(inactive).toBe(1);
    expect(failedStdout).toBe("");
    expect(stderr).toContain("index_not_found");
    expect(stderr).not.toContain('"hits": []');
  });

  it("marks a full BM25 cap as truncated and does not treat the agency span as exhaustive", async () => {
    const client: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes("text_search_nodes")) {
          return {
            passages: [
              {
                $id: "1",
                $label: "Passage",
                $score: 1,
                stableKey: "passage:ev_sem:parse:0",
                _db: "ws_i4_corridor",
                evidenceId: "ev_sem",
                text: "task force",
                locator: "page=1"
              }
            ]
          } as R;
        }
        if (json.includes('"string":"Document"')) {
          return { nodes: documentRows() } as R;
        }
        if (json.includes('"string":"ExtractionRecord"')) {
          return { nodes: [] } as R;
        }
        if (json.includes('"string":"Agency"')) {
          return { nodes: agencyRows() } as R;
        }
        throw new Error(`unexpected read ${json}`);
      }
    };
    const result = await queryHelixPassagesByBm25(client, {
      databaseName: "ws_i4_corridor",
      query: "task force",
      k: 1,
      agency: "Seminole County Sheriff",
      minAgencies: 2
    });
    expect(result.summary.truncated).toBe(true);
    expect(result.summary.spansMinAgencies).toBeNull();
    expect(result.summary.hitCount).toBe(1);
  });

  it("emits direct text_search_nodes without Passage label scans, post-filters superseded extractions, and retries at cap when starved", async () => {
    const bm25Batches: string[] = [];
    let bm25Call = 0;
    const client: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes("text_search_nodes")) {
          bm25Call += 1;
          bm25Batches.push(json);
          expect(json).not.toContain("nodes_where");
          expect(json).not.toContain("is_in");
          if (bm25Call === 1) {
            return {
              passages: Array.from({ length: 16 }, (_, index) => ({
                $id: String(index + 1),
                $label: "Passage",
                $score: 5 - index * 0.01,
                stableKey: `passage:ev_sem:parse_old:${index}`,
                _db: "ws_i4_corridor",
                evidenceId: "ev_sem",
                extractionId: "parse_old",
                text: "task force superseded",
                locator: `page=${index + 1}`
              }))
            } as R;
          }
          return {
            passages: [
              {
                $id: "100",
                $label: "Passage",
                $score: 9.0,
                stableKey: "passage:ev_sem:parse_old:0",
                _db: "ws_i4_corridor",
                evidenceId: "ev_sem",
                extractionId: "parse_old",
                text: "task force superseded",
                locator: "page=1"
              },
              {
                $id: "101",
                $label: "Passage",
                $score: 9.5,
                stableKey: "passage:ev_foreign:0",
                _db: "ws_foreign",
                evidenceId: "ev_sem",
                extractionId: "parse_latest",
                text: "task force foreign tenant",
                locator: "page=1"
              },
              {
                $id: "102",
                $label: "Passage",
                $score: 4.0,
                stableKey: "passage:ev_sem:parse_latest:b",
                _db: "ws_i4_corridor",
                evidenceId: "ev_sem",
                extractionId: "parse_latest",
                text: "task force latest b",
                locator: "page=2"
              },
              {
                $id: "103",
                $label: "Passage",
                $score: 4.0,
                stableKey: "passage:ev_sem:parse_latest:a",
                _db: "ws_i4_corridor",
                evidenceId: "ev_sem",
                extractionId: "parse_latest",
                text: "task force latest a",
                locator: "page=3"
              }
            ]
          } as R;
        }
        if (json.includes('"string":"Document"')) {
          return { nodes: documentRows() } as R;
        }
        if (json.includes('"string":"ExtractionRecord"')) {
          return {
            nodes: [
              {
                $id: "e1",
                $label: "ExtractionRecord",
                stableKey: "extraction:parse_old",
                _db: "ws_i4_corridor",
                evidenceId: "ev_sem",
                extractionId: "parse_old",
                ordinal: 1,
                extractionStatus: "extracted"
              },
              {
                $id: "e2",
                $label: "ExtractionRecord",
                stableKey: "extraction:parse_latest",
                _db: "ws_i4_corridor",
                evidenceId: "ev_sem",
                extractionId: "parse_latest",
                ordinal: 2,
                extractionStatus: "extracted"
              }
            ]
          } as R;
        }
        if (json.includes('"string":"Agency"')) {
          return { nodes: agencyRows() } as R;
        }
        throw new Error(`unexpected read ${json}`);
      }
    };
    const result = await queryHelixPassagesByBm25(client, {
      databaseName: "ws_i4_corridor",
      query: "task force",
      k: 2
    });
    expect(bm25Batches).toHaveLength(2);
    expect(result.hits.map((hit) => hit.passageId)).toEqual([
      "passage:ev_sem:parse_latest:a",
      "passage:ev_sem:parse_latest:b"
    ]);
  });

  it.runIf(Boolean(process.env.HELIX_LIVE_TEST_URL))("ranks only current passages before applying the BM25 limit", async () => {
    const env = { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" };
    const client = new HelixClient({ url: process.env.HELIX_LIVE_TEST_URL!, env });
    const transport = new HttpHelixGraphTransport(client);
    const databaseName = `ws_bm25_revisions_${Date.now()}`;
    await transport.ensureNodeTextIndex({ label: "Passage", property: "text", tenantProperty: "_db" });
    try {
      for (const [evidenceId, extractionId, ordinal, text] of [
        ["ev_one", "parse_old", 1, "task task task force"],
        ["ev_one", "parse_latest", 2, "task task task force"],
        ["ev_two", "parse_other", 3, "task force other relevant words"]
      ] as const) {
        await transport.insertNode(databaseName, "ExtractionRecord", `extraction:${extractionId}`, {
          evidenceId, extractionId, ordinal, extractionStatus: "extracted"
        });
        await transport.insertNode(databaseName, "Passage", `passage:${extractionId}`, { evidenceId, extractionId, text });
      }
      const result = await queryHelixPassagesByBm25(client, { databaseName, query: "task force", k: 2 });
      expect(result.hits.map((hit) => hit.passageId)).toEqual(["passage:parse_latest", "passage:parse_other"]);
    } finally {
      await transport.dropDatabase(databaseName);
    }
  });

  it("does not turn a missing text index into an empty BM25 hit list", async () => {
    const client: HelixReadClient = {
      async executeRead() {
        throw new HelixTextIndexError("index_not_found", "Helix text index is not active (index_not_found).");
      }
    };
    await expect(queryHelixPassagesByBm25(client, { databaseName: "ws_i4_corridor", query: "task force" })).rejects.toMatchObject({
      code: "index_not_found"
    });
  });
});

function okOptions(result: ReturnType<typeof parseHelixQueryArgs>): HelixQueryCliOptions {
  if (result.kind !== "ok") {
    throw new Error(`expected parsed options, received ${result.kind}`);
  }
  return result.options;
}

async function workspaceWithLedgerHead(): Promise<{
  root: string;
  ledgerPath: string;
  events: Awaited<ReturnType<SQLiteEventLedger["readAll"]>>;
}> {
  const root = mkdtempSync(join(tmpdir(), "helix-query-fresh-"));
  tempDirs.push(root);
  createPortableWorkspace({
    rootDir: root,
    workspaceId: "ws_query_fixture",
    label: "Query fixture",
    createdBy: "actor_test"
  });
  const ledgerPath = join(root, "ledger", "ontology.sqlite");
  const ledger = new SQLiteEventLedger(ledgerPath);
  try {
    await ledger.append(evidenceEvent("ev_query_head"));
    return { root, ledgerPath, events: await ledger.readAll() };
  } finally {
    ledger.close();
  }
}

function watermarkRecord(input: {
  readonly revision: number;
  readonly lastAuthorityId: string;
  readonly logDigest: string;
}): {
  stableKey: string;
  revision: number;
  lastAuthorityId: string;
  logDigest: string;
} {
  return {
    stableKey: `watermark:${input.revision}:${input.lastAuthorityId}:${input.logDigest}`,
    revision: input.revision,
    lastAuthorityId: input.lastAuthorityId,
    logDigest: input.logDigest
  };
}

function watermarkNodes(
  events: Awaited<ReturnType<SQLiteEventLedger["readAll"]>>,
  drift: boolean
): unknown[] {
  const last = events.at(-1);
  if (last === undefined) {
    throw new Error("expected a ledger head");
  }
  const logDigest = drift ? `sha256:${"ab".repeat(32)}` : computeLedgerLogDigest(events);
  const lastAuthorityId = drift ? "evt_stale_authority" : last.id;
  return [
    {
      stableKey: `watermark:${events.length}:${lastAuthorityId}:${logDigest}`,
      revision: events.length,
      lastAuthorityId,
      logDigest
    }
  ];
}

async function runWorkspaceQuery(
  root: string,
  nodes: readonly unknown[],
  options: { readonly json?: boolean; readonly allowStale?: boolean } = {}
): Promise<{ code: number; stdout: string; stderr: string; closed: boolean }> {
  const { client } = fixtureClient();
  let stdout = "";
  let stderr = "";
  let closed = false;
  const args = ["--workspace", root, "--contains", "287(g)"];
  if (options.json !== false) {
    args.push("--json");
  }
  if (options.allowStale === true) {
    args.push("--allow-stale");
  }
  const code = await runHelixQueryCli(args, {
    env: {},
    stdout: (line) => {
      stdout += line;
    },
    stderr: (line) => {
      stderr += line;
    },
    openClient: () => ({
      endpoint: "http://127.0.0.1:6969",
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        if (batch.toQueryJson().includes("_AppendOnlyWatermark")) {
          return { nodes } as R;
        }
        return client.executeRead<R>(batch);
      },
      close: async () => {
        closed = true;
      }
    })
  });
  return { code, stdout, stderr, closed };
}

function fixtureClient(): { client: HelixReadClient; batches: ReadBatch[] } {
  const batches: ReadBatch[] = [];
  const client: HelixReadClient = {
    async executeRead<R>(batch: ReadBatch): Promise<R> {
      batches.push(batch);
      const json = batch.toQueryJson();
      if (json.includes('"string":"Passage"')) {
        return { passages: passageRows() } as R;
      }
      if (json.includes('"string":"Document"')) {
        return { nodes: documentRows() } as R;
      }
      if (json.includes('"string":"Agency"')) {
        return { nodes: agencyRows() } as R;
      }
      throw new Error(`unexpected read ${json}`);
    }
  };
  return { client, batches };
}

function passageRows(): unknown[] {
  return [
    {
      stableKey: "passage:ev_sem:parse:0",
      _db: "ws_i4_corridor",
      evidenceId: "ev_sem",
      sourceId: "ev_sem",
      contentHash: HASH_PASSAGE,
      locator: "{\"kind\":\"page\",\"page\":4}",
      text: `${LONG_PREFIX} 287(g) task force ${LONG_SUFFIX}`
    },
    {
      stableKey: "passage:ev_orange:parse:0",
      _db: "ws_i4_corridor",
      evidenceId: "ev_orange",
      contentHash: HASH_ORANGE_PASSAGE,
      locator: "page=2",
      text: "WSO memorandum"
    },
    {
      stableKey: "passage:ev_loose:parse:0",
      _db: "ws_i4_corridor",
      evidenceId: "ev_loose",
      contentHash: HASH_LOOSE,
      locator: "page=9",
      text: "See 287g appendix"
    }
  ];
}

function documentRows(): unknown[] {
  return [
    {
      stableKey: "doc:ev_sem",
      _db: "ws_i4_corridor",
      evidenceId: "ev_sem",
      contentHash: HASH_DOC,
      sourceCollectionId: "src_seminole_sheriff",
      sourceLabel: "Ingest Snapshot Seminole"
    },
    {
      stableKey: "doc:ev_orange",
      _db: "ws_i4_corridor",
      evidenceId: "ev_orange",
      contentHash: HASH_ORANGE,
      sourceCollectionId: "src_orange",
      sourceLabel: "Ingest Snapshot Orange"
    }
  ];
}

function agencyRows(): unknown[] {
  return [
    {
      stableKey: "agency:src_seminole_sheriff",
      _db: "ws_i4_corridor",
      sourceCollectionId: "src_seminole_sheriff",
      name: "Old Seminole Label",
      labelRevision: 1
    },
    {
      stableKey: "agency:src_seminole_sheriff",
      _db: "ws_i4_corridor",
      sourceCollectionId: "src_seminole_sheriff",
      name: "Seminole County Sheriff",
      labelRevision: 4
    },
    {
      stableKey: "agency:src_orange",
      _db: "ws_i4_corridor",
      sourceCollectionId: "src_orange",
      name: "Orange County",
      labelRevision: 1
    }
  ];
}
