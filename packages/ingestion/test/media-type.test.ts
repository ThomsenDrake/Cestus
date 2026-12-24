import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import {
  ingestionMediaTypeForPath,
  isXlsxWorkbookBytes,
  resolveIngestionMediaType,
  xlsxMediaType
} from "../src/media-type.js";

describe("ingestionMediaTypeForPath", () => {
  it.each([
    ["record.json", "application/json"],
    ["notes.md", "text/markdown"],
    ["notes.markdown", "text/markdown"],
    ["record.yaml", "application/yaml"],
    ["record.yml", "application/yaml"],
    ["rows.csv", "text/csv"],
    ["notes.txt", "text/plain"],
    ["page.html", "text/html"],
    ["page.htm", "text/html"],
    ["source.pdf", "application/pdf"],
    ["rates.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["scan.png", "image/png"],
    ["scan.jpg", "image/jpeg"],
    ["scan.jpeg", "image/jpeg"],
    ["scan.webp", "image/webp"],
    ["scan.tif", "image/tiff"],
    ["scan.tiff", "image/tiff"],
    ["opaque.bin", "application/octet-stream"]
  ])("classifies %s as %s", (sourcePath, expectedMediaType) => {
    expect(ingestionMediaTypeForPath(sourcePath)).toBe(expectedMediaType);
  });

  it("sniffs OOXML workbook bytes for octet-stream files and rejects non-workbook, macro, encrypted, and traversal archives", () => {
    const validXlsx = Buffer.from(zipSync({
      "xl/workbook.xml": strToU8("<workbook/>"),
      "xl/_rels/workbook.xml.rels": strToU8("<Relationships/>")
    }));
    const plainZip = Buffer.from(zipSync({ "readme.txt": strToU8("hello") }));
    const docxZip = Buffer.from(zipSync({ "word/document.xml": strToU8("<document/>") }));
    const macroXlsm = Buffer.from(zipSync({
      "xl/workbook.xml": strToU8("<workbook/>"),
      "xl/_rels/workbook.xml.rels": strToU8("<Relationships/>"),
      "xl/vbaProject.bin": strToU8("macro")
    }));
    const encrypted = Buffer.from(zipSync({
      "xl/workbook.xml": strToU8("<workbook/>"),
      "xl/_rels/workbook.xml.rels": strToU8("<Relationships/>"),
      "EncryptionInfo": strToU8("enc")
    }));
    const traversal = Buffer.from(zipSync({
      "xl/workbook.xml": strToU8("<workbook/>"),
      "xl/_rels/workbook.xml.rels": strToU8("<Relationships/>"),
      "../escape.txt": strToU8("bad")
    }));

    expect(isXlsxWorkbookBytes(validXlsx)).toBe(true);
    expect(resolveIngestionMediaType("download_001", validXlsx)).toBe(xlsxMediaType);
    expect(resolveIngestionMediaType("opaque.bin", validXlsx)).toBe(xlsxMediaType);
    expect(resolveIngestionMediaType("notes.txt", validXlsx)).toBe("text/plain");

    expect(isXlsxWorkbookBytes(Buffer.from("not-a-zip"))).toBe(false);
    expect(isXlsxWorkbookBytes(plainZip)).toBe(false);
    expect(isXlsxWorkbookBytes(docxZip)).toBe(false);
    expect(isXlsxWorkbookBytes(macroXlsm)).toBe(false);
    expect(isXlsxWorkbookBytes(encrypted)).toBe(false);
    expect(isXlsxWorkbookBytes(traversal)).toBe(false);
    expect(resolveIngestionMediaType("download_001", plainZip)).toBe("application/octet-stream");
  });
});
