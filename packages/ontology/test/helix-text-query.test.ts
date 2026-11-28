import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadBatch } from "@helix-db/helix-db";
import { afterEach, describe, expect, it } from "vitest";
import { buildPropertyContainsAnyBatch, type HelixReadClient } from "../../helix-contrib/src/index.js";
import { queryHelixPassages, toHelixQueryReport } from "../src/helix-text-query.js";
import {
  formatHelixQueryText,
  parseHelixQueryArgs,
  resolveHelixQueryDatabase,
  runHelixQueryCli,
  type HelixQueryCliOptions
} from "../../../scripts/helix/query.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";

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
        json: true
      }
    });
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
        "2"
      ],
      {
        env: {},
        stdout: (line) => {
          stdout += line;
        },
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
    const report = JSON.parse(stdout) as { ok: boolean; summary: { spansMinAgencies: boolean }; hits: Array<{ agencyName: string | null }> };
    expect(report.ok).toBe(true);
    expect(report.summary.spansMinAgencies).toBe(true);
    expect(report.hits.some((hit) => hit.agencyName === "Seminole County Sheriff")).toBe(true);
  });

  it("returns a JSON error when the read fails", async () => {
    let stderr = "";
    let stdout = "";
    const code = await runHelixQueryCli(["--workspace", "ws_i4_corridor", "--contains", "alpha", "--json"], {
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
    });
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(JSON.parse(stderr)).toEqual({ ok: false, error: "connection refused" });
  });
});

function okOptions(result: ReturnType<typeof parseHelixQueryArgs>): HelixQueryCliOptions {
  if (result.kind !== "ok") {
    throw new Error(`expected parsed options, received ${result.kind}`);
  }
  return result.options;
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
