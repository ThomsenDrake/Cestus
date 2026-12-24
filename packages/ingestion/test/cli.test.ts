import { describe, expect, it, vi } from "vitest";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import { handleIngestionCommand, type IngestionCliRuntime } from "../src/cli.js";
import type { MountedWorkspace } from "../src/mount-contract.js";
import type { IngestionReviewDto } from "../src/read-api.js";
import { createIngestionRuntime } from "../src/runtime.js";

describe("ingestion CLI command handlers", () => {
  it("prints stable JSON for dry-run summaries", async () => {
    const dto = cliReviewDto();

    const output = await handleIngestionCommand({ command: "summary-json", dto });

    expect(output).toBe(`${JSON.stringify(dto, null, 2)}\n`);
    expect(JSON.parse(output)).toEqual(dto);
  });

  it("delegates --workspace to the mount resolver before running dry-run", async () => {
    const mountedWorkspace = fakeMountedWorkspaceForCli();
    const dryRunScan = vi.fn(async () => ({
      ok: true,
      scanBatchId: "scan_001",
      inventoryHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      review: cliReviewDto(),
      eventIds: ["evt_scan"]
    }));
    const mountResolver = {
      resolve: vi.fn(async () => ({
        ok: true as const,
        workspace: mountedWorkspace
      }))
    };
    const runtimeFactory = vi.fn(() => fakeRuntimeForCli({ dryRunScan }));

    const output = await handleIngestionCommand({
      command: "dry-run",
      argv: ["--workspace", "/Volumes/Cestus", "--source-id", "src_drive_001", "--scan", "scan_001"],
      mountResolver,
      runtimeFactory
    });

    expect(mountResolver.resolve).toHaveBeenCalledWith({
      workspaceRoot: "/Volumes/Cestus",
      env: expect.any(Object)
    });
    expect(runtimeFactory).toHaveBeenCalledWith({ mountedWorkspace });
    expect(dryRunScan).toHaveBeenCalledWith({
      sourceCollectionId: "src_drive_001",
      scanBatchId: "scan_001"
    });
    expect(output.endsWith("\n")).toBe(true);
    expect(JSON.parse(output)).toMatchObject({ ok: true, scanBatchId: "scan_001" });
  });

  it("returns stable JSON when the workspace is not mounted and performs no runtime call", async () => {
    const runtimeFactory = vi.fn();
    const output = await handleIngestionCommand({
      command: "dry-run",
      argv: ["--workspace", "/Volumes/Missing", "--source-id", "src_drive_001", "--scan", "scan_001"],
      mountResolver: {
        resolve: vi.fn(async () => ({
          ok: false as const,
          error: {
            code: "INGESTION_WORKSPACE_NOT_MOUNTED" as const,
            message: "Portable workspace is not mounted.",
            allowedRepairActions: ["mount the workspace"]
          }
        }))
      },
      runtimeFactory
    });

    expect(JSON.parse(output)).toEqual({
      ok: false,
      error: {
        code: "INGESTION_WORKSPACE_NOT_MOUNTED",
        message: "Portable workspace is not mounted.",
        allowedRepairActions: ["mount the workspace"],
        diagnostics: []
      }
    });
    expect(runtimeFactory).not.toHaveBeenCalled();
  });

  it("uses CESTUS_WORKSPACE_ROOT when --workspace is absent", async () => {
    const mountResolver = {
      resolve: vi.fn(async () => ({
        ok: true as const,
        workspace: fakeMountedWorkspaceForCli()
      }))
    };
    const runtimeFactory = vi.fn(() => fakeRuntimeForCli({
      diagnostics: vi.fn(async () => ({ ok: true, diagnostics: [] }))
    }));

    await handleIngestionCommand({
      command: "diagnostics",
      argv: ["--source-id", "src_drive_001"],
      env: { CESTUS_WORKSPACE_ROOT: "/Volumes/EnvCestus" },
      mountResolver,
      runtimeFactory
    });

    expect(mountResolver.resolve).toHaveBeenCalledWith({
      workspaceRoot: "/Volumes/EnvCestus",
      env: { CESTUS_WORKSPACE_ROOT: "/Volumes/EnvCestus" }
    });
  });

  it("returns stable JSON for unsupported commands without resolving a workspace", async () => {
    const mountResolver = { resolve: vi.fn() };
    const runtimeFactory = vi.fn();
    const output = await handleIngestionCommand({
      command: "unknown",
      argv: [],
      mountResolver,
      runtimeFactory
    });

    expect(JSON.parse(output)).toEqual({
      ok: false,
      error: {
        code: "INGESTION_COMMAND_UNSUPPORTED",
        command: "unknown",
        message: "Unsupported ingestion command unknown."
      }
    });
    expect(mountResolver.resolve).not.toHaveBeenCalled();
    expect(runtimeFactory).not.toHaveBeenCalled();
  });

  it("rejects missing option values before resolving a workspace", async () => {
    const mountResolver = { resolve: vi.fn() };
    const runtimeFactory = vi.fn();
    const output = await handleIngestionCommand({
      command: "dry-run",
      argv: ["--workspace", "--source-id", "src_drive_001", "--scan", "scan_001"],
      mountResolver,
      runtimeFactory
    });

    expect(JSON.parse(output)).toEqual({
      ok: false,
      error: {
        code: "INGESTION_CLI_INVALID_ARGUMENTS",
        command: "dry-run",
        message: "Missing value for ingestion CLI option --workspace.",
        diagnostics: []
      }
    });
    expect(mountResolver.resolve).not.toHaveBeenCalled();
    expect(runtimeFactory).not.toHaveBeenCalled();
  });

  it("rejects invalid numeric provider options before calling runtime", async () => {
    const approveProviderParsing = vi.fn();
    const mountResolver = {
      resolve: vi.fn(async () => ({
        ok: true as const,
        workspace: fakeMountedWorkspaceForCli()
      }))
    };
    const runtimeFactory = vi.fn(() => fakeRuntimeForCli({ approveProviderParsing }));

    const output = await handleIngestionCommand({
      command: "approve-provider",
      argv: [
        "--workspace", "/Volumes/Cestus",
        "--source-id", "src_drive_001",
        "--import", "imp_001",
        "--provider-job", "provider_001",
        "--provider", "mistral-document-ai",
        "--provider-version", "2026-07-06",
        "--approved-by", "cli_user",
        "--media-type", "application/pdf",
        "--max-bytes", "many"
      ],
      mountResolver,
      runtimeFactory
    });

    expect(JSON.parse(output)).toMatchObject({
      ok: false,
      error: {
        code: "INGESTION_CLI_INVALID_ARGUMENTS",
        command: "approve-provider",
        message: "Option --max-bytes must be a finite positive integer."
      }
    });
    expect(approveProviderParsing).not.toHaveBeenCalled();
  });

  it("maps operational commands to runtime methods", async () => {
    const calls: string[] = [];
    const runtime = {
      registerSource: vi.fn(async () => ({ ok: true, review: cliReviewDto(), eventIds: ["evt_register"] })),
      dryRunScan: vi.fn(async () => ({
        ok: true,
        scanBatchId: "scan_001",
        inventoryHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
        review: cliReviewDto(),
        eventIds: ["evt_scan"]
      })),
      approveRawImport: vi.fn(async () => ({ ok: true, review: cliReviewDto(), eventIds: ["evt_approve"] })),
      importApproved: vi.fn(async () => ({
        ok: true,
        importBatchId: "imp_001",
        totals: { evidenceCreated: 0, occurrencesLinked: 0, duplicatesReused: 0, skipped: 0 },
        review: cliReviewDto(),
        eventIds: ["evt_import"]
      })),
      listJobs: vi.fn(async () => ({ ok: true, jobs: [] })),
      retryJob: vi.fn(async () => ({
        ok: true,
        job: {
          jobId: "parse_001",
          kind: "local-parse" as const,
          state: "queued" as const,
          retryable: false,
          diagnosticIds: []
        },
        eventIds: []
      })),
      approveProviderParsing: vi.fn(async () => ({ ok: true, review: cliReviewDto(), eventIds: ["evt_provider"] })),
      diagnostics: vi.fn(async () => ({ ok: true, diagnostics: [] }))
    } satisfies IngestionCliRuntime;
    const commandCases = [
      ["register-source", "registerSource", ["--source-id", "src_drive_001", "--source", "/Volumes/Drive", "--label", "Drive"]],
      ["approve-import", "approveRawImport", ["--source-id", "src_drive_001", "--scan", "scan_001", "--import", "imp_001", "--approved-by", "cli_user"]],
      ["import", "importApproved", ["--source-id", "src_drive_001", "--scan", "scan_001", "--import", "imp_001"]],
      ["jobs", "listJobs", ["--source-id", "src_drive_001"]],
      ["retry", "retryJob", ["--job", "parse_001"]],
      ["approve-provider", "approveProviderParsing", [
        "--source-id", "src_drive_001",
        "--import", "imp_001",
        "--provider-job", "provider_001",
        "--provider", "mistral-document-ai",
        "--provider-version", "2026-07-06",
        "--approved-by", "cli_user",
        "--media-type", "application/pdf",
        "--max-bytes", "1024"
      ]],
      ["diagnostics", "diagnostics", ["--source-id", "src_drive_001"]]
    ] as const;

    for (const [command, methodName, argv] of commandCases) {
      const mountResolver = {
        resolve: vi.fn(async () => ({
          ok: true as const,
          workspace: fakeMountedWorkspaceForCli()
        }))
      };
      const runtimeFactory = vi.fn(() => runtime);

      await handleIngestionCommand({
        command,
        argv: ["--workspace", "/Volumes/Cestus", ...argv],
        mountResolver,
        runtimeFactory
      });
      calls.push(methodName);
    }

    expect(calls).toEqual([
      "registerSource",
      "approveRawImport",
      "importApproved",
      "listJobs",
      "retryJob",
      "approveProviderParsing",
      "diagnostics"
    ]);
    expect(runtime.registerSource).toHaveBeenCalledWith({
      sourceCollectionId: "src_drive_001",
      label: "Drive",
      rootUri: expect.stringMatching(/^file:\/\//),
      sourceRoot: "/Volumes/Drive"
    });
    expect(runtime.approveRawImport).toHaveBeenCalledWith({
      sourceCollectionId: "src_drive_001",
      scanBatchId: "scan_001",
      importBatchId: "imp_001",
      approvedBy: "cli_user"
    });
    expect(runtime.importApproved).toHaveBeenCalledWith({
      sourceCollectionId: "src_drive_001",
      scanBatchId: "scan_001",
      importBatchId: "imp_001"
    });
    expect(runtime.listJobs).toHaveBeenCalledWith({ sourceCollectionId: "src_drive_001" });
    expect(runtime.retryJob).toHaveBeenCalledWith({ jobId: "parse_001" });
    expect(runtime.approveProviderParsing).toHaveBeenCalledWith({
      providerJobId: "provider_001",
      sourceCollectionId: "src_drive_001",
      importBatchId: "imp_001",
      provider: { name: "mistral-document-ai", version: "2026-07-06" },
      approvedBy: "cli_user",
      eligibleMediaTypes: ["application/pdf"],
      maxBytesPerFile: 1024
    });
    expect(runtime.diagnostics).toHaveBeenCalledWith({ sourceCollectionId: "src_drive_001" });
  });

  it("delegates the parse command to runtime.runParseJobs", async () => {
    const runParseJobs = vi.fn(async () => ({
      ok: true,
      jobs: [],
      eventIds: ["evt_parse_completed"]
    }));
    const mountResolver = {
      resolve: vi.fn(async () => ({
        ok: true as const,
        workspace: fakeMountedWorkspaceForCli()
      }))
    };

    const output = await handleIngestionCommand({
      command: "parse",
      argv: ["--workspace", "/Volumes/Cestus", "--source-id", "src_drive_001"],
      mountResolver,
      runtimeFactory: () => fakeRuntimeForCli({ runParseJobs })
    });

    expect(runParseJobs).toHaveBeenCalledWith({ sourceCollectionId: "src_drive_001" });
    expect(JSON.parse(output)).toEqual({
      ok: true,
      jobs: [],
      eventIds: ["evt_parse_completed"]
    });
  });

  it("delegates the reparse command to runtime.reparseWorkbooks with optional source-id and evidence filters", async () => {
    const reparseWorkbooks = vi.fn(async () => ({
      ok: true,
      upgradedEvidenceIds: ["ev_wb_1"],
      skippedEvidenceIds: [],
      jobs: [],
      eventIds: ["evt_reparse_completed"]
    }));
    const mountResolver = {
      resolve: vi.fn(async () => ({
        ok: true as const,
        workspace: fakeMountedWorkspaceForCli()
      }))
    };

    const output = await handleIngestionCommand({
      command: "reparse",
      argv: ["--workspace", "/Volumes/Cestus", "--source-id", "src_drive_001", "--evidence", "ev_wb_1"],
      mountResolver,
      runtimeFactory: () => fakeRuntimeForCli({ reparseWorkbooks })
    });

    expect(reparseWorkbooks).toHaveBeenCalledWith({
      sourceCollectionId: "src_drive_001",
      evidenceId: "ev_wb_1"
    });
    expect(JSON.parse(output)).toEqual({
      ok: true,
      upgradedEvidenceIds: ["ev_wb_1"],
      skippedEvidenceIds: [],
      jobs: [],
      eventIds: ["evt_reparse_completed"]
    });
  });

  it("passes includePdfs when --pdfs is supplied to reparse and validates boolean --pdfs=<value>", async () => {
    const reparseWorkbooks = vi.fn(async () => ({
      ok: true,
      upgradedEvidenceIds: ["ev_pdf_1"],
      skippedEvidenceIds: [],
      jobs: [],
      eventIds: ["evt_reparse_pdf_completed"]
    }));
    const mountResolver = {
      resolve: vi.fn(async () => ({
        ok: true as const,
        workspace: fakeMountedWorkspaceForCli()
      }))
    };

    const withFlag = await handleIngestionCommand({
      command: "reparse",
      argv: ["--workspace", "/Volumes/Cestus", "--source-id", "src_drive_001", "--pdfs"],
      mountResolver,
      runtimeFactory: () => fakeRuntimeForCli({ reparseWorkbooks })
    });
    expect(reparseWorkbooks).toHaveBeenLastCalledWith({
      sourceCollectionId: "src_drive_001",
      includePdfs: true
    });
    expect(JSON.parse(withFlag)).toMatchObject({ ok: true, upgradedEvidenceIds: ["ev_pdf_1"] });

    const withFalse = await handleIngestionCommand({
      command: "reparse",
      argv: ["--workspace", "/Volumes/Cestus", "--pdfs=false", "--source-id", "src_drive_001"],
      mountResolver,
      runtimeFactory: () => fakeRuntimeForCli({ reparseWorkbooks })
    });
    expect(reparseWorkbooks).toHaveBeenLastCalledWith({
      sourceCollectionId: "src_drive_001"
    });
    expect(JSON.parse(withFalse)).toMatchObject({ ok: true });

    const invalid = await handleIngestionCommand({
      command: "reparse",
      argv: ["--workspace", "/Volumes/Cestus", "--pdfs=maybe"],
      mountResolver,
      runtimeFactory: () => fakeRuntimeForCli({ reparseWorkbooks })
    });
    expect(JSON.parse(invalid)).toMatchObject({
      ok: false,
      error: { code: "INGESTION_CLI_INVALID_ARGUMENTS" }
    });
  });

  it("delegates the recompose-ocr command to runtime.recomposeMistralOcr with optional source-id and evidence filters", async () => {
    const recomposeMistralOcr = vi.fn(async () => ({
      ok: true,
      recomposedEvidenceIds: ["ev_ocr_1"],
      skippedEvidenceIds: [],
      jobs: [],
      eventIds: ["evt_recompose_completed"]
    }));
    const mountResolver = {
      resolve: vi.fn(async () => ({
        ok: true as const,
        workspace: fakeMountedWorkspaceForCli()
      }))
    };

    const output = await handleIngestionCommand({
      command: "recompose-ocr",
      argv: ["--workspace", "/Volumes/Cestus", "--source-id", "src_drive_001", "--evidence", "ev_ocr_1"],
      mountResolver,
      runtimeFactory: () => fakeRuntimeForCli({ recomposeMistralOcr })
    });

    expect(recomposeMistralOcr).toHaveBeenCalledWith({
      sourceCollectionId: "src_drive_001",
      evidenceId: "ev_ocr_1"
    });
    expect(JSON.parse(output)).toEqual({
      ok: true,
      recomposedEvidenceIds: ["ev_ocr_1"],
      skippedEvidenceIds: [],
      jobs: [],
      eventIds: ["evt_recompose_completed"]
    });
  });

  it("delegates update-source to runtime.updateSource with optional rationale", async () => {
    const updateSource = vi.fn(async () => ({
      ok: true,
      review: { ...cliReviewDto(), label: "Osceola County Sheriff's Office" },
      eventIds: ["evt_source_label_updated"]
    }));
    const mountResolver = {
      resolve: vi.fn(async () => ({
        ok: true as const,
        workspace: fakeMountedWorkspaceForCli()
      }))
    };

    const output = await handleIngestionCommand({
      command: "update-source",
      argv: [
        "--workspace", "/Volumes/Cestus",
        "--source-id", "src_osceola_county",
        "--label", "Osceola County Sheriff's Office",
        "--rationale", "Use full official name"
      ],
      mountResolver,
      runtimeFactory: () => fakeRuntimeForCli({ updateSource })
    });

    expect(updateSource).toHaveBeenCalledWith({
      sourceCollectionId: "src_osceola_county",
      label: "Osceola County Sheriff's Office",
      rationale: "Use full official name"
    });
    expect(JSON.parse(output)).toMatchObject({
      ok: true,
      review: { label: "Osceola County Sheriff's Office" },
      eventIds: ["evt_source_label_updated"]
    });
  });

  it("returns INGESTION_SOURCE_NOT_REGISTERED when updateSource targets a missing source", async () => {
    const ledger = new InMemoryEventLedger();
    const mountedWorkspace = {
      ...fakeMountedWorkspaceForCli(),
      ledger
    } as unknown as MountedWorkspace;
    const runtime = createIngestionRuntime({
      mountedWorkspace,
      actor: { id: "actor_cli", kind: "human", label: "CLI Operator" }
    });

    const missing = await runtime.updateSource({
      sourceCollectionId: "src_missing",
      label: "New Label"
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe("INGESTION_SOURCE_NOT_REGISTERED");
    }

    await runtime.registerSource({
      sourceCollectionId: "src_osceola_county",
      label: "Osceola County",
      rootUri: "file:///mnt/osceola",
      sourceRoot: "/mnt/osceola"
    });
    const updated = await runtime.updateSource({
      sourceCollectionId: "src_osceola_county",
      label: "Osceola County Sheriff's Office",
      rationale: "Correct agency name"
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.review.label).toBe("Osceola County Sheriff's Office");
      expect(updated.eventIds).toHaveLength(1);
    }
    const stream = await ledger.readStream("ingestion_source_src_osceola_county");
    expect(stream.map((event) => event.type)).toEqual([
      "ingestion.source.registered",
      "ingestion.source.label.updated"
    ]);
  });

  it("surfaces a clear imp_ prefix error instead of INGESTION_RUNTIME_INTERNAL on approve-import", async () => {
    const ledger = new InMemoryEventLedger();
    const mountedWorkspace = {
      ...fakeMountedWorkspaceForCli(),
      ledger
    } as unknown as MountedWorkspace;
    const runtime = createIngestionRuntime({
      mountedWorkspace,
      actor: { id: "actor_cli", kind: "human", label: "CLI Operator" }
    });

    const result = await runtime.approveRawImport({
      sourceCollectionId: "src_001",
      scanBatchId: "scan_001",
      importBatchId: "bad_batch_001",
      approvedBy: "actor_cli"
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INGESTION_INVALID_IMPORT_BATCH_ID");
      expect(result.error.message).toContain("imp_");
    }
  });
});

function fakeMountedWorkspaceForCli(): MountedWorkspace {
  return {
    workspaceId: "ws_cli",
    label: "CLI Workspace",
    ledger: {},
    blobStore: {},
    derivativeStore: {},
    jobStateRoot: "/tmp/cestus-jobs",
    capabilities: {
      canReadLedger: true,
      canAppendLedger: true,
      canWriteBlobs: true,
      canWriteDerivatives: true,
      canWriteJobState: true
    }
  } as unknown as MountedWorkspace;
}

function fakeRuntimeForCli(overrides: Partial<IngestionCliRuntime> = {}): IngestionCliRuntime {
  return {
    registerSource: vi.fn(),
    dryRunScan: vi.fn(),
    approveRawImport: vi.fn(),
    importApproved: vi.fn(),
    listJobs: vi.fn(),
    retryJob: vi.fn(),
    approveProviderParsing: vi.fn(),
    diagnostics: vi.fn(),
    ...overrides
  };
}

function cliReviewDto(): IngestionReviewDto {
  return {
    sourceCollectionId: "src_drive_001",
    label: "External drive",
    latestScanBatchId: "scan_001",
    totals: {
      observedFiles: 1,
      uniqueContent: 1,
      duplicateOccurrences: 0,
      skipped: 0,
      bytes: 4,
      estimatedNewBlobBytes: 4
    },
    approvalRequired: true,
    duplicateGroups: [],
    evidenceLinks: [],
    parseJobs: [],
    diagnostics: []
  };
}
