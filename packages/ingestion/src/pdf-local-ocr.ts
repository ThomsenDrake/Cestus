import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const localPdfOcrDefaults = {
  dpi: 200,
  language: "eng",
  psm: 6,
  concurrency: 4,
  pageTimeoutMs: 30_000,
  probeTimeoutMs: 5_000
} as const;

export type LocalPdfOcrAvailability =
  | { readonly available: true; readonly tesseractVersion: string }
  | { readonly available: false; readonly missing: readonly ("pdftoppm" | "tesseract")[] };

export interface LocalPdfOcrAdapter {
  probe(): Promise<LocalPdfOcrAvailability>;
  renderPageToImage(input: {
    readonly pdfPath: string;
    readonly page: number;
    readonly outputPrefix: string;
    readonly dpi: number;
    readonly timeoutMs: number;
  }): Promise<string>;
  recognizeImage(input: {
    readonly imagePath: string;
    readonly language: string;
    readonly psm: number;
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
  }): Promise<string>;
}

export interface LocalPdfOcrConfig {
  readonly enabled?: boolean;
  readonly dpi?: number;
  readonly language?: string;
  readonly psm?: number;
  readonly concurrency?: number;
  readonly pageTimeoutMs?: number;
  readonly adapter?: LocalPdfOcrAdapter;
}

export interface LocalPdfOcrResult {
  readonly available: boolean;
  readonly tesseractVersion?: string;
  readonly language: string;
  readonly dpi: number;
  readonly psm: number;
  readonly attemptedPages: readonly number[];
  readonly extractedPages: readonly number[];
  readonly failedPages: readonly number[];
  readonly pageTexts: ReadonlyMap<number, string>;
  readonly warnings: readonly string[];
}

export class LocalPdfOcrBudgetError extends Error {
  constructor() {
    super("Local PDF OCR output exceeded maximum text budget.");
  }
}

const availabilityCache = new Map<string, Promise<LocalPdfOcrAvailability>>();

export function resetLocalPdfOcrAvailabilityCache(): void {
  availabilityCache.clear();
}

function runSubprocess(
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly maxBuffer: number }
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer,
        encoding: "utf8",
        env: { PATH: process.env.PATH, LC_ALL: "C", OMP_THREAD_LIMIT: "1" }
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

async function probeBinary(
  command: "pdftoppm" | "tesseract",
  args: readonly string[]
): Promise<{ readonly ok: true; readonly output: string } | { readonly ok: false }> {
  try {
    const result = await runSubprocess(command, args, {
      timeoutMs: localPdfOcrDefaults.probeTimeoutMs,
      maxBuffer: 256 * 1024
    });
    return { ok: true, output: `${result.stdout}\n${result.stderr}` };
  } catch {
    return { ok: false };
  }
}

export function parseTesseractVersion(output: string): string {
  const match = /tesseract\s+v?([\w.-]+)/i.exec(output);
  return match?.[1] ?? "unknown";
}

export async function probeSystemLocalPdfOcrTools(): Promise<LocalPdfOcrAvailability> {
  const key = process.env.PATH ?? "";
  let pending = availabilityCache.get(key);
  if (pending === undefined) {
    pending = (async (): Promise<LocalPdfOcrAvailability> => {
      const [pdftoppm, tesseract] = await Promise.all([
        probeBinary("pdftoppm", ["-v"]),
        probeBinary("tesseract", ["--version"])
      ]);
      const missing: ("pdftoppm" | "tesseract")[] = [];
      if (!pdftoppm.ok) missing.push("pdftoppm");
      if (!tesseract.ok) missing.push("tesseract");
      if (missing.length > 0) {
        return { available: false, missing };
      }
      return { available: true, tesseractVersion: parseTesseractVersion(tesseract.ok ? tesseract.output : "") };
    })();
    availabilityCache.set(key, pending);
  }
  return pending;
}

export function createSystemLocalPdfOcrAdapter(): LocalPdfOcrAdapter {
  return {
    probe: () => probeSystemLocalPdfOcrTools(),
    async renderPageToImage(input) {
      await runSubprocess(
        "pdftoppm",
        [
          "-png",
          "-gray",
          "-r",
          String(input.dpi),
          "-f",
          String(input.page),
          "-l",
          String(input.page),
          "-singlefile",
          input.pdfPath,
          input.outputPrefix
        ],
        { timeoutMs: input.timeoutMs, maxBuffer: 1_000_000 }
      );
      return `${input.outputPrefix}.png`;
    },
    async recognizeImage(input) {
      try {
        const result = await runSubprocess(
          "tesseract",
          [input.imagePath, "stdout", "-l", input.language, "--psm", String(input.psm)],
          { timeoutMs: input.timeoutMs, maxBuffer: input.maxOutputBytes }
        );
        return result.stdout;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          throw new LocalPdfOcrBudgetError();
        }
        throw error;
      }
    }
  };
}

function resolveEnabled(config: LocalPdfOcrConfig | undefined): boolean {
  if (config?.enabled !== undefined) return config.enabled;
  const envFlag = process.env.CESTUS_LOCAL_PDF_OCR?.trim().toLowerCase();
  return envFlag !== "0" && envFlag !== "false";
}

function resolveDpi(dpi: number | undefined): number {
  if (dpi === undefined || !Number.isInteger(dpi) || dpi < 72 || dpi > 600) {
    return localPdfOcrDefaults.dpi;
  }
  return dpi;
}

function resolveLanguage(language: string | undefined): string {
  if (language === undefined || !/^[a-zA-Z0-9_+-]{1,40}$/.test(language)) {
    return localPdfOcrDefaults.language;
  }
  return language;
}

function resolvePsm(psm: number | undefined): number {
  if (psm === undefined || !Number.isInteger(psm) || psm < 0 || psm > 13) {
    return localPdfOcrDefaults.psm;
  }
  return psm;
}

function resolveConcurrency(concurrency: number | undefined): number {
  if (concurrency === undefined || !Number.isInteger(concurrency) || concurrency < 1) {
    return localPdfOcrDefaults.concurrency;
  }
  return Math.min(16, concurrency);
}

function resolvePageTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isInteger(timeoutMs) || timeoutMs < 100) {
    return localPdfOcrDefaults.pageTimeoutMs;
  }
  return timeoutMs;
}

export function sanitizeOcrPageText(raw: string): string {
  return raw.replace(/\f/g, "\n").replace(/[\x00-\x08\x0b\x0e-\x1f]/g, "");
}

export async function runLocalPdfOcrFallback(input: {
  readonly pdfPath: string;
  readonly zeroTextPages: readonly number[];
  readonly remainingCharBudget: number;
  readonly config?: LocalPdfOcrConfig;
}): Promise<LocalPdfOcrResult> {
  const dpi = resolveDpi(input.config?.dpi);
  const language = resolveLanguage(input.config?.language);
  const psm = resolvePsm(input.config?.psm);
  const concurrency = resolveConcurrency(input.config?.concurrency);
  const pageTimeoutMs = resolvePageTimeoutMs(input.config?.pageTimeoutMs);
  const pages = [...new Set(input.zeroTextPages)].filter((page) => Number.isInteger(page) && page >= 1).sort((a, b) => a - b);

  if (pages.length === 0) {
    return {
      available: false,
      language,
      dpi,
      psm,
      attemptedPages: [],
      extractedPages: [],
      failedPages: [],
      pageTexts: new Map(),
      warnings: []
    };
  }

  if (!resolveEnabled(input.config)) {
    return {
      available: false,
      language,
      dpi,
      psm,
      attemptedPages: [],
      extractedPages: [],
      failedPages: [],
      pageTexts: new Map(),
      warnings: [`Local OCR is disabled; ${pages.length} zero-text PDF page(s) remain unextracted.`]
    };
  }

  const adapter = input.config?.adapter ?? createSystemLocalPdfOcrAdapter();
  const availability = await adapter.probe();
  if (!availability.available) {
    const missingLabel = availability.missing.join(" and ");
    return {
      available: false,
      language,
      dpi,
      psm,
      attemptedPages: [],
      extractedPages: [],
      failedPages: [],
      pageTexts: new Map(),
      warnings: [`Local OCR unavailable: ${missingLabel} not installed; ${pages.length} zero-text PDF page(s) remain unextracted.`]
    };
  }

  const workDir = await mkdtemp(join(tmpdir(), "cestus-local-pdf-ocr-"));
  const pageTexts = new Map<number, string>();
  const failedSet = new Set<number>();
  const attemptedSet = new Set<number>();
  let usedChars = 0;
  let budgetExceeded = false;
  let cursor = 0;

  try {
    const workerCount = Math.min(concurrency, pages.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        if (budgetExceeded) return;
        const index = cursor;
        if (index >= pages.length) return;
        cursor += 1;
        const page = pages[index]!;
        attemptedSet.add(page);
        const outputPrefix = join(workDir, `page-${page}`);
        let imagePath: string | undefined;
        try {
          imagePath = await adapter.renderPageToImage({
            pdfPath: input.pdfPath,
            page,
            outputPrefix,
            dpi,
            timeoutMs: pageTimeoutMs
          });
          if (budgetExceeded) return;
          const remainingChars = Math.max(0, input.remainingCharBudget - usedChars);
          const maxOutputBytes = Math.max(4_096, Math.min(input.remainingCharBudget * 4, remainingChars * 4 + 4_096));
          const rawText = await adapter.recognizeImage({
            imagePath,
            language,
            psm,
            timeoutMs: pageTimeoutMs,
            maxOutputBytes
          });
          const cleaned = sanitizeOcrPageText(rawText);
          if (cleaned.trim().length === 0) continue;
          usedChars += cleaned.length;
          if (usedChars > input.remainingCharBudget) {
            budgetExceeded = true;
            return;
          }
          pageTexts.set(page, cleaned);
        } catch (error) {
          if (error instanceof LocalPdfOcrBudgetError) {
            budgetExceeded = true;
            return;
          }
          failedSet.add(page);
        } finally {
          if (imagePath !== undefined) {
            await rm(imagePath, { force: true }).catch(() => undefined);
          }
        }
      }
    });

    await Promise.all(workers);
    if (budgetExceeded) {
      throw new LocalPdfOcrBudgetError();
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  const attemptedPages = [...attemptedSet].sort((a, b) => a - b);
  const extractedPages = [...pageTexts.keys()].sort((a, b) => a - b);
  const failedPages = [...failedSet].sort((a, b) => a - b);
  const emptyCount = attemptedPages.length - extractedPages.length - failedPages.length;
  const warnings: string[] = [];
  if (failedPages.length > 0) {
    warnings.push(`Local OCR failed or timed out on ${failedPages.length} PDF page(s); those pages remain unextracted.`);
  }
  if (emptyCount > 0) {
    warnings.push(`Local OCR found no text on ${emptyCount} PDF page(s); those pages remain unextracted.`);
  }

  return {
    available: true,
    tesseractVersion: availability.tesseractVersion,
    language,
    dpi,
    psm,
    attemptedPages,
    extractedPages,
    failedPages,
    pageTexts,
    warnings
  };
}
