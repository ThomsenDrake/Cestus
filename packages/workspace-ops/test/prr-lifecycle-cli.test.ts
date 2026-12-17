import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryHelixGraphTransport } from "../../helix-contrib/src/index.js";
import { mountedWorkspaceCapabilities } from "../../ingestion/src/mount-contract.js";
import { createKnowledgeGraphGateway } from "../../local-runtime/src/knowledge-graph-gateway.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { KnowledgeService } from "../../ontology/src/knowledge-service.js";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { runWorkspaceOpsCli } from "../src/cli.js";
import { runNodeWorkspaceOperation } from "../src/node-runner.js";

describe("PRR lifecycle CLI", () => {
  it("records a submitted request from an input file without sending it", async () => {
    const rootPath = mkdtempSync(join(tmpdir(), "cestus-prr-cli-"));
    try {
      createPortableWorkspace({
        rootDir: rootPath,
        workspaceId: "ws_prr_lifecycle",
        label: "PRR Lifecycle Workspace",
        createdAt: "2026-07-06T12:00:00.000Z",
        createdBy: "workspace-ops-cli-test",
        coreVersion: "0.1.0"
      });
      const inputPath = join(rootPath, "import.json");
      writeFileSync(inputPath, JSON.stringify({
        action: "import",
        requests: [{
          prrRequestId: "prr_i4_osceola",
          jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
          agency: { name: "Osceola Corrections", email: "records@example.gov" },
          agencyKind: "florida-county-department",
          requester: { name: "Avery Investigator", email: "avery@example.org" },
          requestText: "Partial corrections production index.",
          submissionDate: "2026-04-09",
          statutoryDeadline: "2026-04-19",
          trackingId: "OS-2026-0409",
          provider: "himalaya",
          status: "sent"
        }]
      }));
      let stdout = "";
      const code = await runWorkspaceOpsCli([
        "prr",
        "lifecycle",
        "--root",
        rootPath,
        "--workspace-id",
        "ws_prr_lifecycle",
        "--input",
        inputPath,
        "--actor-id",
        "actor_cli_operator",
        "--actor-label",
        "CLI Operator"
      ], {
        stdout: (line) => {
          stdout += line;
        },
        operations: { prrLifecycle: runNodeWorkspaceOperation }
      });

      expect(code).toBe(0);
      const envelope = JSON.parse(stdout) as {
        command: string;
        status: string;
        payload: { autonomousSend: boolean; externalEffect: string; detail: { projectedStatus: string } };
      };
      expect(envelope).toMatchObject({
        command: "prr lifecycle",
        status: "ready",
        payload: {
          action: "import",
          autonomousSend: false,
          externalEffect: "none",
          detail: { projectedStatus: "sent" }
        }
      });
      const ledger = new SQLiteEventLedger(join(rootPath, "ledger", "ontology.sqlite"), { readOnly: true });
      try {
        const events = await ledger.readAll();
        expect(events.map((event) => event.type)).toEqual([
          "prr.request.created",
          "prr.deadline.confirmed",
          "prr.request.sent"
        ]);
        const sent = events.find((event) => event.type === "prr.request.sent");
        expect(sent?.type === "prr.request.sent" ? sent.payload.rawMetadata.trackingId : undefined).toBe("OS-2026-0409");
      } finally {
        ledger.close();
      }
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("syncs Helix after a CLI import so knowledge reads stay current", async () => {
    const rootPath = mkdtempSync(join(tmpdir(), "cestus-prr-helix-"));
    const transport = new InMemoryHelixGraphTransport();
    try {
      createPortableWorkspace({
        rootDir: rootPath,
        workspaceId: "ws_prr_helix",
        label: "PRR Helix Workspace",
        createdAt: "2026-07-06T12:00:00.000Z",
        createdBy: "workspace-ops-cli-test",
        coreVersion: "0.1.0"
      });
      const inputPath = join(rootPath, "import.json");
      writeFileSync(inputPath, JSON.stringify({
        action: "import",
        requests: [{
          prrRequestId: "prr_i4_helix",
          jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
          agency: { name: "Orange County", email: "records@example.gov" },
          agencyKind: "florida-county-department",
          requester: { name: "Avery Investigator", email: "avery@example.org" },
          requestText: "Corridor invoices.",
          submissionDate: "2026-03-02",
          statutoryDeadline: "2026-03-12",
          trackingId: "OC-2026-0302",
          provider: "himalaya",
          status: "sent"
        }]
      }));
      let stdout = "";
      const code = await runWorkspaceOpsCli([
        "prr", "lifecycle", "--root", rootPath, "--workspace-id", "ws_prr_helix",
        "--input", inputPath, "--actor-id", "actor_cli_operator", "--actor-label", "CLI Operator"
      ], {
        stdout: (line) => { stdout += line; },
        operations: {
          prrLifecycle: (context) => runNodeWorkspaceOperation({ ...context, helixTransport: transport })
        }
      });
      expect(code).toBe(0);
      expect(JSON.parse(stdout).status).toBe("ready");
      const ledger = new SQLiteEventLedger(join(rootPath, "ledger", "ontology.sqlite"));
      try {
        const gateway = createKnowledgeGraphGateway(transport, () => "ws_prr_helix");
        const knowledge = await gateway({
          workspaceId: "ws_prr_helix",
          label: "PRR Helix Workspace",
          ledger,
          blobStore: new FileBlobStore(join(rootPath, "blobs")),
          derivativeStore: new FileBlobStore(join(rootPath, "derivatives")),
          jobStateRoot: join(rootPath, "jobs"),
          projectionCacheRoot: join(rootPath, "projections"),
          capabilities: mountedWorkspaceCapabilities({
            canReadLedger: true,
            canAppendLedger: true,
            canWriteBlobs: false,
            canWriteDerivatives: true,
            canWriteJobState: false
          })
        }, { id: "actor_cli_operator", kind: "human", label: "CLI Operator" }, new KnowledgeService({
          ledger,
          workspaceId: "ws_prr_helix",
          resolveCitation: async () => {}
        }));
        expect(knowledge.revision).toBe((await ledger.readAll()).length);
      } finally {
        ledger.close();
      }
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });
});
