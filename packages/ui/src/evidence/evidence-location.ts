import type { EvidenceLocator } from "../../../ontology/src/extraction-contracts.js";

export function locatorLabel(locator: EvidenceLocator) {
  if ((locator.kind === "csv" || locator.kind === "xlsx") && "headerRow" in locator) {
    const headers = locator.headers ?? locator.cells.map((cell) => cell.header);
    const chunkSuffix =
      locator.chunkIndex !== undefined && locator.chunkCount !== undefined
        ? `, chunk ${locator.chunkIndex}/${locator.chunkCount}`
        : "";
    return `Sheet ${locator.sheet}, row ${locator.row}${chunkSuffix}, headers ${headers.join(", ")}`;
  }
  if (locator.kind === "csv") return `Row ${locator.row}, cell ${locator.column}`;
  if (locator.kind === "xlsx") return `Sheet ${locator.sheet}, row ${locator.row}, column ${locator.column}`;
  return `${locator.kind === "pdf" ? `Page ${locator.page}, ` : ""}block ${locator.block}, characters ${locator.start}–${locator.end}`;
}
