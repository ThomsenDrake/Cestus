import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { extractDocument, ExtractionFailure } from "../src/extraction.js";
import { syntheticPdf } from "./fixtures/synthetic-pdf.js";
const base = { evidenceId: "ev_test", extractionId: "parse_test", sourceContentHash: `sha256:${"a".repeat(64)}` };
describe("bounded actual local extraction", () => {
  it("keeps stable text spans and CSV cell coordinates", async () => {
    const text = await extractDocument({ ...base, mediaType: "text/plain", content: Buffer.from("first\n\nThe hidden phrase is here.") });
    expect(text.passages[1]).toEqual({ locator: { kind: "text", block: 2, start: 7, end: 33 }, text: "The hidden phrase is here." });
    const csv = await extractDocument({ ...base, mediaType: "text/csv", content: Buffer.from('name,note\r\nA,"quoted, cell"\r\nB,"two\nlines"') });
    expect(csv.passages).toContainEqual({ locator: { kind: "csv", row: 2, column: 2 }, text: "quoted, cell" });
    expect(csv.passages).toContainEqual({ locator: { kind: "csv", row: 3, column: 2 }, text: "two\nlines" });
  });
  it("extracts real PDF bytes with page locators", async () => {
    const result = await extractDocument({ ...base, mediaType: "application/pdf", content: syntheticPdf(["Page one", "Needle behind the harbor"]) });
    expect(result.passages).toContainEqual(expect.objectContaining({ locator: expect.objectContaining({ kind: "pdf", page: 2 }), text: "Needle behind the harbor" }));
    expect(result.extractor.engine).toBe("poppler-pdftotext");
  });
  it.each(["blank", "image-only"] as const)("keeps readable PDF pages when another page is %s without claiming the gap is blank", async (kind) => {
    const content = syntheticPdf(["First page evidence", kind === "blank" ? "" : { imageOnly: true }, "Third page evidence"]);
    const result = await extractDocument({ ...base, mediaType: "application/pdf", content });
    expect(result.pdfCoverage).toEqual({ status: "partial", pages: [{ page: 1, status: "text-extracted" }, { page: 2, status: "unextracted" }, { page: 3, status: "text-extracted" }] });
    expect(result.passages.map((passage) => passage.locator)).toEqual([
      expect.objectContaining({ kind: "pdf", page: 1 }), expect.objectContaining({ kind: "pdf", page: 3 })
    ]);
    expect(result.text).toContain("Third page evidence");
  });
  it("persists an explicit coverage gap when no PDF page has readable text", async () => {
    const result = await extractDocument({ ...base, mediaType: "application/pdf", content: syntheticPdf([{ imageOnly: true }]) });
    expect(result.pdfCoverage).toEqual({ status: "partial", pages: [{ page: 1, status: "unextracted" }] });
    expect(result.passages).toEqual([]);
    expect(result.text).toBe("");
  });
  it("reads cached xlsx cells and does not evaluate a formula", async () => {
    const files: Record<string, string> = {
      "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Rates" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/sharedStrings.xml": `<?xml version="1.0"?><sst><si><t>Housing per diem</t></si></sst>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><f>1+1</f><v>5</v></c><c r="C1"><f>1+1</f></c></row></sheetData></worksheet>`
    };
    const content = Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))));
    const result = await extractDocument({ ...base, mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", content });
    expect(result.format).toBe("xlsx");
    expect(result.passages).toEqual([
      { locator: { kind: "xlsx", sheet: 1, row: 1, column: 1, valueView: "cached" }, text: "Housing per diem" },
      { locator: { kind: "xlsx", sheet: 1, row: 1, column: 2, valueView: "cached" }, text: "5" }
    ]);
    expect(result.passages.map((passage) => passage.text)).not.toContain("2");
    expect(result.passages.some((passage) => passage.text === "")).toBe(false);
    const formulasOnly = Buffer.from(zipSync({
      "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Rates" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0"?><worksheet><sheetData><c r="A1"><f>1+1</f></c><c r="B1"><f>2+2</f><v></v></c></row></sheetData></worksheet>`)
    }));
    const emptySheet = await extractDocument({ ...base, mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", content: formulasOnly });
    expect(emptySheet.passages).toEqual([]);
    expect(emptySheet.text).toBe("");
    await expect(extractDocument({ ...base, mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", content: Buffer.from("not a workbook") })).rejects.toMatchObject({ message: expect.stringContaining("not supported") });
  });
  it("leaves an image unparsed until Mistral OCR is approved for that file", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    await expect(extractDocument({ ...base, mediaType: "image/png", content: png })).rejects.toMatchObject({ message: expect.stringContaining("no local parser") });
  });
  it("fails closed on invalid UTF8, incomplete CSV, corrupt PDFs and unsupported formats", async () => {
    for (const [mediaType, content] of [["text/plain", Buffer.from([0xff])], ["text/csv", Buffer.from('a,"unclosed')], ["application/pdf", Buffer.from("%PDF-1.4 broken")], ["application/octet-stream", Buffer.from("binary")]] as const) {
      await expect(extractDocument({ ...base, mediaType, content })).rejects.toBeInstanceOf(ExtractionFailure);
    }
  });
});
