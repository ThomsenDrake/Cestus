import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { extractDocument, ExtractionFailure, MAX_TABLE_ROW_PASSAGE_CHARS } from "../src/extraction.js";
import { syntheticPdf } from "./fixtures/synthetic-pdf.js";
import { containsCredentialShapedEvidenceText } from "../../ontology/src/credential-text.js";
import { diffTabularSnapshots, tabularSheetFromArtifact } from "../../ontology/src/knowledge-table.js";
const base = { evidenceId: "ev_test", extractionId: "parse_test", sourceContentHash: `sha256:${"a".repeat(64)}` };
describe("bounded actual local extraction", () => {
  it("keeps the declared header comparable when a removed row was the only user of a trailing unnamed column", async () => {
    const extract = async (text: string) => tabularSheetFromArtifact(await extractDocument({
      ...base, mediaType: "text/csv", sheetLabel: "roster.csv", content: Buffer.from(text)
    }), "roster.csv", 1);
    const before = await extract("id,name\n1,Ada,note\n");
    const after = await extract("id,name\n");
    expect(diffTabularSnapshots(before, after, [1]).removed.map(item => item.key)).toEqual(["1"]);
    const namedBefore = await extract("id,name,Column 3\n1,Ada,note\n");
    expect(() => diffTabularSnapshots(namedBefore, after, [1])).toThrow(/approved headers/);
  });
  it("keeps stable text spans and CSV cell coordinates", async () => {
    const text = await extractDocument({ ...base, mediaType: "text/plain", content: Buffer.from("first\n\nThe hidden phrase is here.") });
    expect(text.passages[1]).toEqual({ locator: { kind: "text", block: 2, start: 7, end: 33 }, text: "The hidden phrase is here." });
    const csv = await extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "notes.csv", content: Buffer.from('name,note\r\nA,"quoted, cell"\r\nB,"two\nlines"') });
    expect(csv.passages).toContainEqual(expect.objectContaining({ locator: expect.objectContaining({ kind: "csv", sheet: "notes.csv", row: 2 }), text: "name: A\nnote: quoted, cell" }));
    expect(csv.passages).toContainEqual(expect.objectContaining({ locator: expect.objectContaining({ kind: "csv", sheet: "notes.csv", row: 3 }), text: "name: B\nnote: two\nlines" }));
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
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>amount</t></is></c></row><row r="2"><c r="A2"><v>9</v></c><c r="B2"><f>1+1</f><v>5</v></c><c r="C2"><f>1+1</f></c></row></sheetData></worksheet>`
    };
    const content = Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))));
    const result = await extractDocument({ ...base, mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", content });
    expect(result.format).toBe("xlsx");
    expect(result.passages).toEqual([
      expect.objectContaining({
        locator: expect.objectContaining({ kind: "xlsx", sheet: "Rates", headerRow: 1, row: 2, omittedColumns: [3] }),
        text: "Housing per diem: 9\namount: 5"
      })
    ]);
    expect(result.text).not.toContain("\n2");
    expect(result.passages.some((passage) => passage.text === "")).toBe(false);
    const withoutDataRows = (dataRows: string) => Buffer.from(zipSync(Object.fromEntries(
      Object.entries({ ...files, "xl/worksheets/sheet1.xml": files["xl/worksheets/sheet1.xml"]!.replace(/<row r="2">.*?<\/row>/, dataRows) })
        .map(([name, xml]) => [name, strToU8(xml)])
    )));
    for (const incompleteRows of [false, true]) {
      const headerOnly = await extractDocument({ ...base, mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        content: withoutDataRows(incompleteRows ? '<row r="2"><c r="A2"><f>1+1</f></c></row>' : "") });
      expect(headerOnly.passages).toEqual([]);
      expect(headerOnly.tableHeaders).toEqual([{ sheet: "Rates", headerRow: 1, columnStart: 1, columnEnd: 2,
        headers: ["Housing per diem", "amount"], incompleteRows,
        declaredHeaders: [{ column: 1, name: "Housing per diem" }, { column: 2, name: "amount" }] }]);
    }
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
  it("keeps one header-bound passage per data row and the sheet name", async () => {
    const csv = await extractDocument({
      ...base,
      mediaType: "text/csv",
      sheetLabel: "roster.csv",
      content: Buffer.from('name,county\r\nAda,Orange\r\nBea,"two\nlines"\r\n,\r\n')
    });
    expect(csv.passages).toEqual([
      {
        locator: {
          kind: "csv", sheet: "roster.csv", headerRow: 1, row: 2, columnStart: 1, columnEnd: 2,
          headers: ["name", "county"], omittedColumns: [],
          cells: [{ column: 1, header: "name", value: "Ada" }, { column: 2, header: "county", value: "Orange" }]
        },
        text: "name: Ada\ncounty: Orange"
      },
      {
        locator: {
          kind: "csv", sheet: "roster.csv", headerRow: 1, row: 3, columnStart: 1, columnEnd: 2,
          headers: ["name", "county"], omittedColumns: [],
          cells: [{ column: 1, header: "name", value: "Bea" }, { column: 2, header: "county", value: "two\nlines" }]
        },
        text: "name: Bea\ncounty: two\nlines"
      }
    ]);
    const files: Record<string, string> = {
      "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Roster" sheetId="1" r:id="rId1"/><sheet name="Rates" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>county</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Ada</t></is></c><c r="B2"><f>1+1</f></c></row></sheetData></worksheet>`,
      "xl/worksheets/sheet2.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>rate</t></is></c></row><row r="3"><c r="A3"><v>5</v></c></row></sheetData></worksheet>`
    };
    const workbook = Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))));
    const xlsx = await extractDocument({ ...base, mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", content: workbook });
    expect(xlsx.passages.map(passage => passage.locator)).toEqual([
      expect.objectContaining({ kind: "xlsx", sheet: "Roster", headerRow: 1, row: 2, omittedColumns: [2] }),
      expect.objectContaining({ kind: "xlsx", sheet: "Rates", headerRow: 1, row: 3 })
    ]);
    expect(xlsx.passages[0]?.text).toBe("name: Ada");
    expect(xlsx.passages[1]?.text).toBe("rate: 5");
    expect(xlsx.text).not.toContain("2");
    const tooMany = ["name", ...Array.from({ length: 100_001 }, () => "Ada")].join("\n");
    await expect(extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "big.csv", content: Buffer.from(tooMany) })).rejects.toMatchObject({ code: "limit" });
  });
  it("fails closed on invalid UTF8, incomplete CSV, corrupt PDFs and unsupported formats", async () => {
    await expect(extractDocument({ ...base, mediaType: "text/plain", content: Buffer.from([0xff]) })).rejects.toBeInstanceOf(ExtractionFailure);
    await expect(extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "broken.csv", content: Buffer.from('a,"unclosed') })).rejects.toMatchObject({ code: "invalidCsv" });
    await expect(extractDocument({ ...base, mediaType: "application/pdf", content: Buffer.from("%PDF-1.4 broken") })).rejects.toBeInstanceOf(ExtractionFailure);
    await expect(extractDocument({ ...base, mediaType: "application/octet-stream", content: Buffer.from("binary") })).rejects.toBeInstanceOf(ExtractionFailure);
  });
  it("keeps the cell after a self-closing empty cell, skips banners and formula-only rows, and reads date serials", async () => {
    const xlsxType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    const files: Record<string, string> = {
      "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Roster" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Roster of deputies</t></is></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>name</t></is></c><c r="B3" t="inlineStr"><is><t>signed</t></is></c></row><row r="4"><c r="A4" s="1"/><c r="B4" t="inlineStr"><is><t>Ada</t></is></c></row><row r="5"><c r="A5" t="inlineStr"><is><t>Bea</t></is></c><c r="B5" s="1"><v>45694</v></c></row><row r="6"><c r="A6"><f t="shared" si="0"/><v></v></c></row></sheetData></worksheet>`
    };
    const workbook = Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))));
    const xlsx = await extractDocument({ ...base, mediaType: xlsxType, content: workbook });
    expect(xlsx.passages.map(passage => passage.text)).toEqual(["signed: Ada", "name: Bea\nsigned: 2025-02-06"]);
    expect(xlsx.passages.every(passage => passage.text.trim().length > 0)).toBe(true);
    expect(xlsx.passages[1]?.locator).toEqual(expect.objectContaining({ headerRow: 3, row: 5 }));
    const banner = "Roster of deputies\n\nname,county\nAda,Orange\n";
    const csv = await extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "roster.csv", content: Buffer.from(banner) });
    expect(csv.passages).toEqual([expect.objectContaining({ text: "name: Ada\ncounty: Orange", locator: expect.objectContaining({ headerRow: 3 }) })]);
    const spaced = await extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "spaced.csv", content: Buffer.from('"   ","  "\nname,county\nAda,Orange\n') });
    expect(spaced.passages[0]?.locator).toEqual(expect.objectContaining({ headerRow: 2, headers: ["name", "county"] }));
    const override = await extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "override.csv", headerRow: 2, content: Buffer.from("Report,2024\nname,county\nAda,Orange\n") } as Parameters<typeof extractDocument>[0]);
    expect(override.passages[0]).toEqual(expect.objectContaining({ text: "name: Ada\ncounty: Orange", locator: expect.objectContaining({ headerRow: 2 }) }));
  });
  it("fails closed while parsing too many rows, too many columns, or a header over 500 characters", async () => {
    const cells = Array.from({ length: 100_002 }, (_, index) => `<c r="A${index + 1}"/>`).join("");
    const files: Record<string, string> = {
      "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Wide" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1">${cells}</row></sheetData></worksheet>`
    };
    const workbook = Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))));
    await expect(extractDocument({ ...base, mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", content: workbook })).rejects.toMatchObject({ code: "limit" });
    const wide = ["h", ...Array.from({ length: 120_000 }, () => "x")].join(",") + "\n" + ["a", ...Array.from({ length: 120_000 }, () => "1")].join(",");
    await expect(extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "wide.csv", content: Buffer.from(wide) })).rejects.toBeInstanceOf(ExtractionFailure);
    const longHeader = `${"h".repeat(501)}\nvalue\n`;
    await expect(extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "long.csv", content: Buffer.from(longHeader) })).rejects.toMatchObject({ code: "limit" });
    await expect(extractDocument({ ...base, mediaType: "text/csv", sheetLabel: `${"s".repeat(501)}.csv`, content: Buffer.from("name\nAda\n") })).rejects.toMatchObject({ code: "limit" });
  });
  it("extracts a 5000 by 20 workbook", async () => {
    const rows = Array.from({ length: 5001 }, (_, row) => Array.from({ length: 20 }, (_, col) =>
      `<c r="${String.fromCharCode(65 + col)}${row + 1}"><v>${row === 0 ? col + 1 : row}</v></c>`).join("")).join("");
    const content = Buffer.from(zipSync({
      "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="Grid" r:id="rId1"/></sheets></workbook>'),
      "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
      "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${rows}</sheetData></worksheet>`)
    }));
    const result = await extractDocument({ ...base, mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", content });
    expect(result.passages).toHaveLength(5000);
  });

  it("does not skip the first data record after a sparse header", async () => {
    const result = await extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "roster.csv",
      content: Buffer.from("name,\nAda,Orange\nBea,Seminole\n") });
    expect(result.passages.map(passage => passage.text)).toEqual(["name: Ada\nColumn 2: Orange", "name: Bea\nColumn 2: Seminole"]);
  });

  it("rejects locator metadata that would amplify a small sparse CSV", async () => {
    const header = Array.from({ length: 200 }, (_, n) => `${n}-${"h".repeat(497 - String(n).length)}`).join(",");
    const content = Buffer.from(`${header}\n${Array.from({ length: 1000 }, () => "Ada").join("\n")}`);
    await expect(extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "wide.csv", content })).rejects.toMatchObject({ code: "limit" });
  });

  it("decodes header-indicated Excel serial dates in 1900 and 1904 workbooks without corrupting contract numbers, zip codes, or amounts", async () => {
    const buildWorkbook = (date1904: boolean) => Buffer.from(zipSync({
      "xl/workbook.xml": strToU8(
        `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${date1904 ? '<workbookPr date1904="1"/>' : ""}<sheets><sheet name="Agreements" sheetId="1" r:id="rId1"/></sheets></workbook>`
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
      ),
      "xl/styles.xml": strToU8(
        `<?xml version="1.0"?><styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="USD #,##0.00"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`
      ),
      "xl/worksheets/sheet1.xml": strToU8(
        `<?xml version="1.0"?><worksheet><sheetData>` +
        `<row r="1">` +
        `<c r="A1" t="inlineStr"><is><t>Agency</t></is></c>` +
        `<c r="B1" t="inlineStr"><is><t>Contract Number</t></is></c>` +
        `<c r="C1" t="inlineStr"><is><t>Zip Code</t></is></c>` +
        `<c r="D1" t="inlineStr"><is><t>Amount</t></is></c>` +
        `<c r="E1" t="inlineStr"><is><t>Signed Date</t></is></c>` +
        `<c r="F1" t="inlineStr"><is><t>Effective Date</t></is></c>` +
        `</row>` +
        `<row r="2">` +
        `<c r="A2" t="inlineStr"><is><t>Orange County</t></is></c>` +
        `<c r="B2" s="0"><v>45721</v></c>` +
        `<c r="C2" s="0"><v>32801</v></c>` +
        `<c r="D2" s="0"><v>45721</v></c>` +
        `<c r="E2" s="0"><v>45721</v></c>` +
        `<c r="F2" s="1"><v>45721</v></c>` +
        `</row>` +
        `</sheetData></worksheet>`
      )
    }));

    const result1900 = await extractDocument({
      ...base,
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      content: buildWorkbook(false)
    });
    expect(result1900.passages).toHaveLength(1);
    expect(result1900.passages[0]!.text).toBe(
      "Agency: Orange County\nContract Number: 45721\nZip Code: 32801\nAmount: 45721\nSigned Date: 2025-03-05\nEffective Date: 45721"
    );

    const result1904 = await extractDocument({
      ...base,
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      content: buildWorkbook(true)
    });
    expect(result1904.passages[0]!.text).toContain("Signed Date: 2029-03-06");
    expect(result1904.passages[0]!.text).toContain("Contract Number: 45721");
    expect(result1904.passages[0]!.text).toContain("Zip Code: 32801");
  });

  it("extracts valid OOXML workbooks recorded as application/octet-stream while still rejecting non-workbook zips", async () => {
    const workbook = Buffer.from(zipSync({
      "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Roster" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Agency</t></is></c><c r="B1" t="inlineStr"><is><t>Signed Date</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Seminole County</t></is></c><c r="B2"><v>45721</v></c></row></sheetData></worksheet>`)
    }));
    const extracted = await extractDocument({ ...base, mediaType: "application/octet-stream", content: workbook });
    expect(extracted.format).toBe("xlsx");
    expect(extracted.passages).toHaveLength(1);
    expect(extracted.passages[0]!.text).toBe("Agency: Seminole County\nSigned Date: 2025-03-05");

    const plainZip = Buffer.from(zipSync({ "notes.txt": strToU8("hello") }));
    await expect(
      extractDocument({ ...base, mediaType: "application/octet-stream", content: plainZip })
    ).rejects.toMatchObject({ code: "unsupported" });
  });

  it("chunks oversized spreadsheet rows cleanly at <=1200 chars while preserving verbatim cells and tabular diff compatibility", async () => {
    const longNarrative = Array.from({ length: 180 }, (_, index) => `Detention clause segment ${index}`).join(" ");
    const buildSheet = (status: string) => Buffer.from(zipSync({
      "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Notes" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(
        `<?xml version="1.0"?><worksheet><sheetData>` +
        `<row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>status</t></is></c><c r="C1" t="inlineStr"><is><t>narrative</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>ROW-1</t></is></c><c r="B2" t="inlineStr"><is><t>${status}</t></is></c><c r="C2" t="inlineStr"><is><t>${longNarrative}</t></is></c></row>` +
        `</sheetData></worksheet>`
      )
    }));

    const beforeArtifact = await extractDocument({
      ...base,
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      content: buildSheet("active")
    });
    expect(beforeArtifact.passages.length).toBeGreaterThan(2);
    for (let index = 0; index < beforeArtifact.passages.length; index += 1) {
      const passage = beforeArtifact.passages[index]!;
      expect(passage.text.length).toBeLessThanOrEqual(MAX_TABLE_ROW_PASSAGE_CHARS);
      expect(passage.locator).toMatchObject({
        kind: "xlsx",
        sheet: "Notes",
        row: 2,
        chunkIndex: index + 1,
        chunkCount: beforeArtifact.passages.length
      });
      if (passage.locator.kind === "xlsx" && "cells" in passage.locator) {
        expect(passage.text).toBe(passage.locator.cells.map((cell) => `${cell.header}: ${cell.value}`).join("\n"));
      }
    }

    const afterArtifact = await extractDocument({
      ...base,
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      content: buildSheet("renewed")
    });
    const beforeSheet = tabularSheetFromArtifact(beforeArtifact, "Notes", 1);
    const afterSheet = tabularSheetFromArtifact(afterArtifact, "Notes", 1);
    expect(beforeSheet.rows).toHaveLength(1);
    expect(afterSheet.rows).toHaveLength(1);
    const diff = diffTabularSnapshots(beforeSheet, afterSheet, [1]);
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0]!.cells).toEqual([{ column: 2, header: "status", before: "active", after: "renewed" }]);
  });

  it("reconstructs split cells losslessly across whitespace and hard-cut boundaries and detects boundary separator edits", async () => {
    const prefix = "a".repeat(900);
    const suffix = "b".repeat(500);
    const withNewline = `${prefix}\n${suffix}`;
    const withSpace = `${prefix} ${suffix}`;
    const contiguous = "x".repeat(2_600);

    const makeCsv = (note: string, token: string) =>
      Buffer.from(`id,note,token\n1,"${note}",${token}\n`);

    const artNewline = await extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "lossless.csv", content: makeCsv(withNewline, contiguous) });
    const artSpace = await extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "lossless.csv", content: makeCsv(withSpace, contiguous) });

    const sheetNewline = tabularSheetFromArtifact(artNewline, "lossless.csv", 1);
    const sheetSpace = tabularSheetFromArtifact(artSpace, "lossless.csv", 1);
    expect(sheetNewline.rows[0]!.cells.find((c) => c.header === "note")?.value).toBe(withNewline);
    expect(sheetSpace.rows[0]!.cells.find((c) => c.header === "note")?.value).toBe(withSpace);
    expect(sheetNewline.rows[0]!.cells.find((c) => c.header === "token")?.value).toBe(contiguous);

    const wsDiff = diffTabularSnapshots(sheetNewline, sheetSpace, [1]);
    expect(wsDiff.changed).toHaveLength(1);
    expect(wsDiff.changed[0]!.cells).toEqual([
      { column: 2, header: "note", before: withNewline, after: withSpace }
    ]);

    const legacyUnchunked = {
      ...artNewline,
      passages: [{
        locator: {
          kind: "csv" as const,
          sheet: "lossless.csv",
          headerRow: 1,
          row: 2,
          columnStart: 1,
          columnEnd: 3,
          headers: ["id", "note", "token"],
          omittedColumns: [],
          cells: [
            { column: 1, header: "id", value: "1" },
            { column: 2, header: "note", value: withNewline },
            { column: 3, header: "token", value: contiguous }
          ]
        },
        text: `id: 1\nnote: ${withNewline}\ntoken: ${contiguous}`
      }]
    };
    const legacyDiff = diffTabularSnapshots(tabularSheetFromArtifact(legacyUnchunked, "lossless.csv", 1), sheetNewline, [1]);
    expect(legacyDiff.changed).toEqual([]);
  });

  it("extracts wide 100-column workbooks without exceeding the 32 MiB artifact budget via repeated chunk headers", async () => {
    const colCount = 100;
    const rowCount = 2_350;
    const headers = Array.from({ length: colCount }, (_, i) => `header_${String(i).padStart(3, "0")}`).join(",");
    const dataRow = Array.from({ length: colCount }, (_, i) => `value_${String(i).padStart(14, "0")}`).join(",");
    const content = Buffer.from(`${headers}\n${Array.from({ length: rowCount }, () => dataRow).join("\n")}\n`);
    const result = await extractDocument({ ...base, mediaType: "text/csv", sheetLabel: "wide-export.csv", content });
    expect(result.tableHeaders?.[0]?.headers).toHaveLength(colCount);
    expect(result.passages.length).toBeGreaterThan(rowCount);
    const firstChunk = result.passages[0]!.locator;
    expect(firstChunk.kind === "csv" && "chunkCount" in firstChunk && firstChunk.headers === undefined).toBe(true);
  });

  it("never splits a credential-bearing row across chunks in a way that defeats credential screening", async () => {
    const boundarySecret = `${"a".repeat(1_180)} Bearer fixture-authorization-value`;
    const workbook = Buffer.from(zipSync({
      "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Secrets" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(
        `<?xml version="1.0"?><worksheet><sheetData>` +
        `<row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>notes</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>1</t></is></c><c r="B2" t="inlineStr"><is><t>${boundarySecret}</t></is></c></row>` +
        `</sheetData></worksheet>`
      )
    }));
    const extracted = await extractDocument({
      ...base,
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      content: workbook
    });
    expect(extracted.passages).toHaveLength(1);
    expect(containsCredentialShapedEvidenceText(extracted.text)).toBe(true);
    expect(containsCredentialShapedEvidenceText(extracted.passages[0]!.text)).toBe(true);
  });
});
