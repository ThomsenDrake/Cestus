import { unzipSync } from "fflate";

export const xlsxMediaType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const maxXlsxEntries = 200;
const maxXlsxUncompressedBytes = 64 * 1024 * 1024;

const readableTextMediaTypes = new Set([
  "application/json", "application/yaml", "text/csv", "text/html", "text/markdown", "text/plain"
]);

export function isReadableIngestionTextMediaType(mediaType: string | undefined): boolean {
  return readableTextMediaTypes.has(mediaType?.split(";")[0]?.trim().toLowerCase() ?? "");
}

export function isXlsxWorkbookBytes(content: Uint8Array): boolean {
  if (
    content.byteLength < 4 ||
    content[0] !== 0x50 ||
    content[1] !== 0x4b ||
    content[2] !== 0x03 ||
    content[3] !== 0x04
  ) {
    return false;
  }
  const view =
    content instanceof Uint8Array && content.constructor === Uint8Array
      ? content
      : new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  let entryCount = 0;
  let uncompressedBytes = 0;
  let unsafe = false;
  let hasWorkbook = false;
  let hasWorkbookRels = false;
  try {
    unzipSync(view, {
      filter(file) {
        entryCount += 1;
        if (
          entryCount > maxXlsxEntries ||
          file.name.includes("..") ||
          file.name.startsWith("/") ||
          file.name.startsWith("\\") ||
          file.name.endsWith("vbaProject.bin") ||
          file.name.includes("EncryptionInfo") ||
          file.name.includes("EncryptedPackage")
        ) {
          unsafe = true;
          return false;
        }
        if (!Number.isFinite(file.originalSize) || file.originalSize < 0) {
          unsafe = true;
          return false;
        }
        uncompressedBytes += file.originalSize;
        if (uncompressedBytes > maxXlsxUncompressedBytes) {
          unsafe = true;
          return false;
        }
        if (file.name === "xl/workbook.xml") {
          hasWorkbook = true;
        } else if (file.name === "xl/_rels/workbook.xml.rels") {
          hasWorkbookRels = true;
        }
        return false;
      }
    });
  } catch {
    return false;
  }
  return !unsafe && entryCount > 0 && hasWorkbook && hasWorkbookRels;
}

export function resolveIngestionMediaType(sourcePath: string, content?: Uint8Array): string {
  const byPath = ingestionMediaTypeForPath(sourcePath);
  if (byPath === "application/octet-stream" && content !== undefined && isXlsxWorkbookBytes(content)) {
    return xlsxMediaType;
  }
  return byPath;
}

export function ingestionMediaTypeForPath(sourcePath: string): string {
  const lowerPath = sourcePath.toLowerCase();

  if (lowerPath.endsWith(".json")) {
    return "application/json";
  }
  if (lowerPath.endsWith(".md") || lowerPath.endsWith(".markdown")) {
    return "text/markdown";
  }
  if (lowerPath.endsWith(".yaml") || lowerPath.endsWith(".yml")) {
    return "application/yaml";
  }
  if (lowerPath.endsWith(".csv")) {
    return "text/csv";
  }
  if (lowerPath.endsWith(".txt")) {
    return "text/plain";
  }
  if (lowerPath.endsWith(".html") || lowerPath.endsWith(".htm")) {
    return "text/html";
  }
  if (lowerPath.endsWith(".pdf")) {
    return "application/pdf";
  }
  if (lowerPath.endsWith(".xlsx")) {
    return xlsxMediaType;
  }
  if (lowerPath.endsWith(".png")) {
    return "image/png";
  }
  if (lowerPath.endsWith(".jpg") || lowerPath.endsWith(".jpeg")) {
    return "image/jpeg";
  }
  if (lowerPath.endsWith(".webp")) {
    return "image/webp";
  }
  if (lowerPath.endsWith(".tif") || lowerPath.endsWith(".tiff")) {
    return "image/tiff";
  }

  return "application/octet-stream";
}
