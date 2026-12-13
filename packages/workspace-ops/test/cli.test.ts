import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { createWorkspaceOpsEnvelope } from "../src/contracts.js";
import { runWorkspaceOpsCli } from "../src/cli.js";

const execFileAsync = promisify(execFile);

interface RejectedExecFileError extends Error {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function expectRejectedExecFile(args: readonly string[]): Promise<RejectedExecFileError> {
  try {
    await execFileAsync("node", [...args]);
  } catch (error) {
    return error as RejectedExecFileError;
  }
  throw new Error("Expected executable command to fail.");
}

describe("runWorkspaceOpsCli", () => {
  it("prints JSON for a supported command and maps ready status to exit code 0", async () => {
    const lines: string[] = [];
    const exitCode = await runWorkspaceOpsCli(["verify", "workspace", "--root", "/workspace"], {
      stdout: (line) => lines.push(line),
      operations: {
        verifyWorkspace: async () =>
          createWorkspaceOpsEnvelope({
            command: "verify workspace",
            status: "ready",
            payload: {
              schemaVersion: "workspace-ops.v1",
              mountStatus: {
                status: "available",
                safeMessage: "Workspace is available.",
                nextCommandHints: [
                  {
                    allowedNextCommands: ["verify workspace"],
                    safeReason: "Workspace can be verified.",
                    requiresHumanApproval: false
                  }
                ]
              },
              manifest: {
                readable: true,
                valid: true,
                manifestVersion: 1,
                safeSummary: "Workspace manifest is readable."
              },
              layout: {
                contractVersion: "portable-workspace-layout.v1-provisional",
                readable: true,
                requiredRoots: []
              },
              ledger: { readable: true, eventCount: 0, highWaterMark: 0 },
              blobStore: {
                available: true,
                contentAddressedRootCount: 0,
                aggregateBytes: 0,
                missingBlobCount: 0,
                hashMismatchCount: 0
              },
              projections: { available: true, staleCount: 0, rebuildable: true },
              jobs: { available: true, queuedCount: 0, failedCount: 0 },
              diagnostics: { visible: true, errorCount: 0, warningCount: 0 },
              backup: { manifestAvailable: false, stale: false }
            }
          })
      }
    });

    expect(exitCode).toBe(0);
    expect(JSON.parse(lines.join(""))).toMatchObject({
      schemaVersion: "workspace-ops.v1",
      command: "verify workspace",
      status: "ready"
    });
  });

  it("maps degraded and blocked envelopes to deterministic exit codes", async () => {
    const degraded = await runWorkspaceOpsCli(["disk", "usage", "--root", "/workspace"], {
      stdout: () => undefined,
      operations: {
        diskUsage: async () =>
          createWorkspaceOpsEnvelope({
            command: "disk usage",
            status: "degraded",
            payload: {
              schemaVersion: "workspace-ops.v1",
              thresholdWarnings: ["Disk space is below the warning threshold."],
              roots: [],
              categories: [],
              totalBytes: 0
            },
            diagnostics: [
              {
                diagnosticId: "diag_disk_warning",
                severity: "warning",
                category: "disk",
                message: "Disk space is below the warning threshold.",
                durable: false,
                relatedIds: [],
                repairHint: { allowedNextCommands: ["disk usage"], requiresHumanApproval: false }
              }
            ]
          })
      }
    });
    const blocked = await runWorkspaceOpsCli(["detect", "drive", "--root", "/missing"], {
      stdout: () => undefined,
      operations: {
        detectDrive: async () =>
          createWorkspaceOpsEnvelope({
            command: "detect drive",
            status: "blocked",
            payload: {
              status: "missing",
              safeMessage: "Workspace root is not available.",
              nextCommandHints: [
                {
                  allowedNextCommands: ["detect drive"],
                  safeReason: "Mount the drive and rerun drive detection.",
                  requiresHumanApproval: false
                }
              ]
            }
          })
      }
    });

    expect(degraded).toBe(2);
    expect(blocked).toBe(3);
  });

  it("prints stable JSON errors for unsupported commands", async () => {
    const lines: string[] = [];
    const exitCode = await runWorkspaceOpsCli(["unknown"], {
      stdout: (line) => lines.push(line),
      operations: {}
    });

    expect(exitCode).toBe(1);
    expect(JSON.parse(lines.join(""))).toEqual({
      ok: false,
      error: {
        code: "WORKSPACE_OPS_COMMAND_UNSUPPORTED",
        command: "unknown",
        message: "Unsupported workspace ops command unknown."
      }
    });
  });

  it("redacts secret-shaped argv in unsupported command errors", async () => {
    const lines: string[] = [];
    const exitCode = await runWorkspaceOpsCli(["unknown", "--access-token", "abc123"], {
      stdout: (line) => lines.push(line),
      operations: {}
    });

    const output = lines.join("");
    expect(exitCode).toBe(1);
    expect(JSON.parse(output)).toEqual({
      ok: false,
      error: {
        code: "WORKSPACE_OPS_COMMAND_UNSUPPORTED",
        command: "unsupported command",
        message: "Unsupported workspace ops command unsupported command."
      }
    });
    expect(output).not.toContain("access-token");
    expect(output).not.toContain("abc123");
  });

  it("redacts no-value secret flags in unsupported command errors", async () => {
    const lines: string[] = [];
    const exitCode = await runWorkspaceOpsCli(["unknown", "--access-token"], {
      stdout: (line) => lines.push(line),
      operations: {}
    });

    const output = lines.join("");
    expect(exitCode).toBe(1);
    expect(JSON.parse(output)).toEqual({
      ok: false,
      error: {
        code: "WORKSPACE_OPS_COMMAND_UNSUPPORTED",
        command: "unsupported command",
        message: "Unsupported workspace ops command unsupported command."
      }
    });
    expect(output).not.toContain("access-token");
  });

  it("prints stable JSON runtime-wiring errors for supported but uninjected commands", async () => {
    const lines: string[] = [];
    const exitCode = await runWorkspaceOpsCli(["verify", "workspace"], {
      stdout: (line) => lines.push(line),
      operations: {}
    });

    expect(exitCode).toBe(1);
    expect(JSON.parse(lines.join(""))).toEqual({
      ok: false,
      error: {
        code: "WORKSPACE_OPS_RUNTIME_WIRING_REQUIRED",
        command: "verify workspace",
        message: "Workspace ops command verify workspace requires injected operations; pure CLI handlers do not use hidden globals."
      }
    });
  });

  it("does not echo no-value secret flags in pure runtime-wiring errors", async () => {
    const lines: string[] = [];
    const exitCode = await runWorkspaceOpsCli(["verify", "workspace", "--authorization"], {
      stdout: (line) => lines.push(line),
      operations: {}
    });

    const output = lines.join("");
    expect(exitCode).toBe(1);
    expect(JSON.parse(output)).toEqual({
      ok: false,
      error: {
        code: "WORKSPACE_OPS_RUNTIME_WIRING_REQUIRED",
        command: "verify workspace",
        message: "Workspace ops command verify workspace requires injected operations; pure CLI handlers do not use hidden globals."
      }
    });
    expect(output).not.toContain("authorization");
  });

  it("returns JSON when an injected operation throws without leaking raw error text", async () => {
    const lines: string[] = [];
    const exitCode = await runWorkspaceOpsCli(["diagnostics", "inspect"], {
      stdout: (line) => lines.push(line),
      operations: {
        diagnosticsInspect: async () => {
          throw new Error("access_token=abc123");
        }
      }
    });

    const output = lines.join("");
    expect(exitCode).toBe(1);
    expect(JSON.parse(output)).toEqual({
      ok: false,
      error: {
        code: "WORKSPACE_OPS_OPERATION_FAILED",
        command: "diagnostics inspect",
        message: "Workspace ops command diagnostics inspect failed before producing a JSON envelope."
      }
    });
    expect(output).not.toContain("access_token");
    expect(output).not.toContain("abc123");
  });

  it("prints usage text for help", async () => {
    const lines: string[] = [];
    const exitCode = await runWorkspaceOpsCli(["--help"], {
      stdout: (line) => lines.push(line),
      operations: {}
    });

    expect(exitCode).toBe(0);
    expect(lines.join("")).toContain("Usage: cestus-workspace");
  });
});

describe("cestus-workspace executable", () => {
  it("exposes help without runtime wiring", async () => {
    const { stdout, stderr } = await execFileAsync("node", [
      "packages/workspace-ops/bin/cestus-workspace.mjs",
      "--help"
    ]);

    expect(stdout).toContain("Usage: cestus-workspace");
    expect(stderr).toBe("");
  });

  it("runs real executable detect and verify commands against a canonical workspace", async () => {
    const rootPath = mkdtempSync(join(tmpdir(), "cestus-workspace-cli-"));
    try {
      createPortableWorkspace({
        rootDir: rootPath,
        workspaceId: "ws_cli_ops",
        label: "CLI Ops Workspace",
        createdAt: "2026-07-06T12:00:00.000Z",
        createdBy: "workspace-ops-cli-test",
        coreVersion: "0.1.0"
      });

      const detected = await execFileAsync("node", [
        "packages/workspace-ops/bin/cestus-workspace.mjs",
        "detect",
        "drive",
        "--root",
        rootPath,
        "--workspace-id",
        "ws_cli_ops"
      ]);
      expect(JSON.parse(detected.stdout)).toMatchObject({
        schemaVersion: "workspace-ops.v1",
        command: "detect drive",
        status: "ready",
        workspace: { workspaceId: "ws_cli_ops" }
      });

      const verified = await execFileAsync("node", [
        "packages/workspace-ops/bin/cestus-workspace.mjs",
        "verify",
        "workspace",
        "--root",
        rootPath,
        "--workspace-id",
        "ws_cli_ops"
      ]);
      expect(JSON.parse(verified.stdout)).toMatchObject({
        schemaVersion: "workspace-ops.v1",
        command: "verify workspace",
        status: "ready",
        payload: { ledger: { eventCount: 0 } }
      });
      expect(verified.stderr).toBe("");
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  }, 15_000);

  it("blocks existing zero-byte ledgers without mutating the file or leaking raw SQLite errors", async () => {
    const rootPath = mkdtempSync(join(tmpdir(), "cestus-workspace-cli-"));
    try {
      createPortableWorkspace({
        rootDir: rootPath,
        workspaceId: "ws_zero_byte_cli_ops",
        label: "Zero Byte CLI Ops Workspace",
        createdAt: "2026-07-06T12:00:00.000Z",
        createdBy: "workspace-ops-cli-test",
        coreVersion: "0.1.0"
      });
      const ledgerPath = join(rootPath, "ledger", "ontology.sqlite");
      writeFileSync(ledgerPath, "");
      const before = statSync(ledgerPath);

      const error = await expectRejectedExecFile([
        "packages/workspace-ops/bin/cestus-workspace.mjs",
        "verify",
        "workspace",
        "--root",
        rootPath,
        "--workspace-id",
        "ws_zero_byte_cli_ops"
      ]);

      expect(error.code).toBe(3);
      expect(error.stderr).toBe("");
      expect(JSON.parse(error.stdout)).toMatchObject({
        schemaVersion: "workspace-ops.v1",
        command: "verify workspace",
        status: "blocked",
        payload: { ledger: { readable: false, eventCount: 0, highWaterMark: 0 } }
      });
      expect(error.stdout).not.toMatch(/SQLITE|no such table|database disk image|malformed/i);
      expect(statSync(ledgerPath).size).toBe(before.size);
      expect(readFileSync(ledgerPath, "utf8")).toBe("");
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("returns command-specific blocked JSON for disk usage against a missing root", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "cestus-workspace-cli-"));
    const missingRoot = join(tempRoot, "missing-workspace");
    try {
      const error = await expectRejectedExecFile([
        "packages/workspace-ops/bin/cestus-workspace.mjs",
        "disk",
        "usage",
        "--root",
        missingRoot
      ]);

      expect(error.code).toBe(3);
      expect(error.stderr).toBe("");
      const output = JSON.parse(error.stdout);
      expect(output).toMatchObject({
        schemaVersion: "workspace-ops.v1",
        command: "disk usage",
        status: "blocked"
      });
      expect(output.command).not.toBe("verify workspace");
      expect(output.payload).toBeUndefined();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("runs real executable projection rebuild-readiness commands against a canonical workspace", async () => {
    const rootPath = mkdtempSync(join(tmpdir(), "cestus-workspace-cli-"));
    try {
      createPortableWorkspace({
        rootDir: rootPath,
        workspaceId: "ws_projection_cli_ops",
        label: "Projection CLI Ops Workspace",
        createdAt: "2026-07-06T12:00:00.000Z",
        createdBy: "workspace-ops-cli-test",
        coreVersion: "0.1.0"
      });

      const result = await execFileAsync("node", [
        "packages/workspace-ops/bin/cestus-workspace.mjs",
        "projection",
        "rebuild-readiness",
        "--root",
        rootPath,
        "--workspace-id",
        "ws_projection_cli_ops"
      ]);

      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({
        schemaVersion: "workspace-ops.v1",
        command: "projection rebuild-readiness",
        status: "ready",
        payload: {
          mode: "readiness",
          requestedProjections: ["workspace"]
        }
      });
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("reports a blocked CLI Helix rebuild when the projection directory is missing", async () => {
    const rootPath = mkdtempSync(join(tmpdir(), "cestus-workspace-cli-"));
    try {
      createPortableWorkspace({
        rootDir: rootPath,
        workspaceId: "ws_missing_projection",
        label: "Missing projection",
        createdAt: "2026-07-06T12:00:00.000Z",
        createdBy: "workspace-ops-cli-test",
        coreVersion: "0.1.0"
      });
      const projectionRoot = join(rootPath, "projections");
      rmSync(projectionRoot, { recursive: true });

      const result = await expectRejectedExecFile([
        "packages/workspace-ops/bin/cestus-workspace.mjs", "projection", "rebuild",
        "--root", rootPath, "--projection", "helix", "--helix-url", "http://127.0.0.1:1"
      ]);

      expect(JSON.parse(result.stdout)).toMatchObject({
        status: "blocked",
        diagnostics: [expect.objectContaining({ diagnosticId: "diag_projection_root_unavailable" })]
      });
      expect(result.code).toBe(3);
      expect(existsSync(projectionRoot)).toBe(false);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("does not write Helix after interruption before replay and reclaims the dead owner's lock", async () => {
    const rootPath = mkdtempSync(join(tmpdir(), "cestus-workspace-interrupt-"));
    let writes = 0;
    const fakeHelix = createServer((_request, response) => {
      writes++;
      response.writeHead(500).end();
    });
    try {
      createPortableWorkspace({
        rootDir: rootPath,
        workspaceId: "ws_interrupted_projection",
        label: "Interrupted projection",
        createdAt: "2026-07-06T12:00:00.000Z",
        createdBy: "workspace-ops-cli-test",
        coreVersion: "0.1.0"
      });
      new SQLiteEventLedger(join(rootPath, "ledger", "ontology.sqlite")).close();
      await new Promise<void>(resolve => fakeHelix.listen(0, "127.0.0.1", resolve));
      const address = fakeHelix.address();
      if (!address || typeof address === "string") throw new Error("No fake Helix address");
      const marker = join(rootPath, "validation.started");
      const pauseValidation = `import { DatabaseSync } from "node:sqlite";
        import { writeFileSync } from "node:fs";
        const prepare = DatabaseSync.prototype.prepare;
        DatabaseSync.prototype.prepare = function (sql) {
          if (sql.includes("FROM ontology_events")) {
            writeFileSync(${JSON.stringify(marker)}, "");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
          }
          return prepare.call(this, sql);
        };`;
      const args = [
        "projection", "rebuild", "--root", rootPath, "--projection", "helix",
        "--helix-url", `http://127.0.0.1:${address.port}`
      ];
      const env = { ...process.env, DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" };
      const entrypoint = ["--import", "tsx", "packages/workspace-ops/src/node-cli.ts"];
      const running = execFileAsync("node", ["--import", `data:text/javascript,${encodeURIComponent(pauseValidation)}`,
        ...entrypoint, ...args
      ], { env, timeout: 3500, killSignal: "SIGKILL" });
      const settled = running.catch((error: RejectedExecFileError) => error);
      const lock = join(rootPath, "projections", ".helix-rebuild.lock");
      await vi.waitFor(() => expect(existsSync(marker) && existsSync(lock)).toBe(true), { timeout: 2500 });
      const live = await execFileAsync("node", [...entrypoint, ...args], { env }).catch((error: RejectedExecFileError) => error);
      expect(JSON.parse(live.stdout)).toMatchObject({
        status: "blocked",
        diagnostics: expect.arrayContaining([expect.objectContaining({ diagnosticId: "diag_helix_rebuild_locked" })])
      });
      running.child.kill("SIGINT");
      const interrupted = await settled;
      expect(writes).toBe(0);
      expect(interrupted).toMatchObject({ signal: "SIGINT" });
      expect(existsSync(lock)).toBe(true);
      await execFileAsync("node", [...entrypoint, ...args], { env }).catch((error: RejectedExecFileError) => error);
      expect(writes).toBeGreaterThan(0);
      expect(existsSync(lock)).toBe(false);
    } finally {
      await new Promise<void>(resolve => fakeHelix.close(() => resolve()));
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("blocks a second CLI Helix rebuild of the same workspace even under the alias", async () => {
    const rootPath = mkdtempSync(join(tmpdir(), "cestus-workspace-cli-"));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let requests = 0;
    const fakeHelix = createServer(async (_request, response) => {
      if (++requests === 1) {
        started.resolve();
        await release.promise;
      }
      response.writeHead(500).end();
    });
    let first: Promise<unknown> | undefined;
    try {
      createPortableWorkspace({
        rootDir: rootPath,
        workspaceId: "ws_locked_projection",
        label: "Locked projection",
        createdAt: "2026-07-06T12:00:00.000Z",
        createdBy: "workspace-ops-cli-test",
        coreVersion: "0.1.0"
      });
      await new Promise<void>(resolve => fakeHelix.listen(0, "127.0.0.1", resolve));
      const address = fakeHelix.address();
      if (!address || typeof address === "string") throw new Error("No fake Helix address");
      const run = (projection: string) => execFileAsync("node", [
        "packages/workspace-ops/bin/cestus-workspace.mjs", "projection", "rebuild",
        "--root", rootPath, "--projection", projection, "--helix-url", `http://127.0.0.1:${address.port}`
      ], { env: { ...process.env, DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" } })
        .catch((error: RejectedExecFileError) => error);
      first = run("helix");
      await Promise.race([started.promise, first.then(() => { throw new Error("First rebuild did not reach Helix"); })]);
      const second = await run("ontology-helix");
      expect(JSON.parse(second.stdout)).toMatchObject({
        status: "blocked",
        diagnostics: [expect.objectContaining({ diagnosticId: "diag_helix_rebuild_locked" })]
      });
      expect(requests).toBe(1);
      release.resolve();
      await first;
      expect(existsSync(join(rootPath, "projections", ".helix-rebuild.lock"))).toBe(false);
    } finally {
      release.resolve();
      await first;
      await new Promise<void>(resolve => fakeHelix.close(() => resolve()));
      rmSync(rootPath, { recursive: true, force: true });
    }
  }, 20_000);

  it("runs the operator diagnose command set against one portable workspace", async () => {
    const rootPath = mkdtempSync(join(tmpdir(), "cestus-workspace-cli-"));
    try {
      createPortableWorkspace({
        rootDir: rootPath,
        workspaceId: "ws_operator_cli",
        label: "Operator CLI Workspace",
        createdAt: "2026-07-06T12:00:00.000Z",
        createdBy: "workspace-ops-cli-test",
        coreVersion: "0.1.0"
      });

      for (const command of [
        ["detect", "drive", "--root", rootPath, "--workspace-id", "ws_operator_cli"],
        ["verify", "workspace", "--root", rootPath, "--workspace-id", "ws_operator_cli"],
        ["disk", "usage", "--root", rootPath],
        ["diagnostics", "inspect", "--root", rootPath, "--workspace-id", "ws_operator_cli"]
      ] as const) {
        const result = await execFileAsync("node", [
          "packages/workspace-ops/bin/cestus-workspace.mjs",
          ...command
        ]);
        const body = JSON.parse(result.stdout) as { schemaVersion: string; status: string };
        expect(body.schemaVersion).toBe("workspace-ops.v1");
        expect(["ready", "degraded"]).toContain(body.status);
        expect(result.stderr).toBe("");
      }
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  }, 30_000);

  it("returns blocked JSON for a swapped workspace identity without leaking the actual id", async () => {
    const rootPath = mkdtempSync(join(tmpdir(), "cestus-workspace-cli-"));
    try {
      createPortableWorkspace({
        rootDir: rootPath,
        workspaceId: "ws_actual_cli_ops",
        label: "Actual CLI Ops Workspace",
        createdAt: "2026-07-06T12:00:00.000Z",
        createdBy: "workspace-ops-cli-test",
        coreVersion: "0.1.0"
      });

      await expect(
        execFileAsync("node", [
          "packages/workspace-ops/bin/cestus-workspace.mjs",
          "detect",
          "drive",
          "--root",
          rootPath,
          "--workspace-id",
          "ws_expected_cli_ops"
        ])
      ).rejects.toMatchObject({
        code: 3,
        stderr: ""
      });
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("redacts secret-shaped argv in executable operation failures", async () => {
    await expect(
      execFileAsync("node", [
        "packages/workspace-ops/bin/cestus-workspace.mjs",
        "verify",
        "workspace",
        "--access-token",
        "abc123"
      ])
    ).rejects.toMatchObject({
      code: 1,
      stderr: "",
      stdout: `${JSON.stringify({
        ok: false,
        error: {
          code: "WORKSPACE_OPS_OPERATION_FAILED",
          command: "verify workspace",
          message: "Workspace ops command verify workspace failed before producing a JSON envelope."
        }
      }, null, 2)}\n`
    });
  });

  it("redacts no-value secret flags in executable operation failures", async () => {
    await expect(
      execFileAsync("node", [
        "packages/workspace-ops/bin/cestus-workspace.mjs",
        "verify",
        "workspace",
        "--authorization"
      ])
    ).rejects.toMatchObject({
      code: 1,
      stderr: "",
      stdout: `${JSON.stringify({
        ok: false,
        error: {
          code: "WORKSPACE_OPS_OPERATION_FAILED",
          command: "verify workspace",
          message: "Workspace ops command verify workspace failed before producing a JSON envelope."
        }
      }, null, 2)}\n`
    });
  });

  it("redacts secret-shaped argv in unsupported executable errors", async () => {
    await expect(
      execFileAsync("node", [
        "packages/workspace-ops/bin/cestus-workspace.mjs",
        "unknown",
        "--access-token",
        "abc123"
      ])
    ).rejects.toMatchObject({
      code: 1,
      stderr: "",
      stdout: `${JSON.stringify({
        ok: false,
        error: {
          code: "WORKSPACE_OPS_COMMAND_UNSUPPORTED",
          command: "unsupported command",
          message: "Unsupported workspace ops command unsupported command."
        }
      }, null, 2)}\n`
    });
  });

  it("redacts no-value secret flags in unsupported executable errors", async () => {
    await expect(
      execFileAsync("node", [
        "packages/workspace-ops/bin/cestus-workspace.mjs",
        "unknown",
        "--access-token"
      ])
    ).rejects.toMatchObject({
      code: 1,
      stderr: "",
      stdout: `${JSON.stringify({
        ok: false,
        error: {
          code: "WORKSPACE_OPS_COMMAND_UNSUPPORTED",
          command: "unsupported command",
          message: "Unsupported workspace ops command unsupported command."
        }
      }, null, 2)}\n`
    });
  });

});
