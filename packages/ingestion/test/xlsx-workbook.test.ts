import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import {
  isDateColumnHeader,
  isPlausibleHeaderInferredExcelDateSerial,
  readXlsxSheets
} from "../src/xlsx-workbook.js";

function cellTexts(input: { workbook?: string; styles: string; cells: string }): string[] {
  const files: Record<string, string> = {
    "xl/workbook.xml": input.workbook ?? `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/styles.xml": input.styles,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1">${input.cells}</row></sheetData></worksheet>`
  };
  const content = Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))));
  return readXlsxSheets(content)[0]!.cells.map((cell) => cell.text);
}

const custom = (formatCode: string) => `<?xml version="1.0"?><styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="${formatCode}"/></numFmts><cellXfs count="1"><xf numFmtId="164"/></cellXfs></styleSheet>`;
const builtIn = (id: number) => `<?xml version="1.0"?><styleSheet><cellXfs count="1"><xf numFmtId="${id}"/></cellXfs></styleSheet>`;
const workbook1904 = (flag: string) => `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="${flag}"/><sheets><sheet name="Sheet" sheetId="1" r:id="rId1"/></sheets></workbook>`;

describe("xlsx date formats", () => {
  it("keeps a USD currency serial numeric", () => {
    expect(cellTexts({ styles: custom("USD #,##0.00"), cells: `<c r="A1" s="0"><v>45694</v></c>` })).toEqual(["45694"]);
  });

  it("keeps CAD and JPY currency serials numeric", () => {
    expect(cellTexts({ styles: custom("CAD #,##0.00"), cells: `<c r="A1" s="0"><v>45694</v></c>` })).toEqual(["45694"]);
    expect(cellTexts({ styles: custom("JPY #,##0"), cells: `<c r="A1" s="0"><v>45694</v></c>` })).toEqual(["45694"]);
  });

  it("keeps an escaped days format numeric", () => {
    expect(cellTexts({ styles: custom("0\\ \\d\\a\\y\\s"), cells: `<c r="A1" s="0"><v>30</v></c>` })).toEqual(["30"]);
  });

  it.each([18, 19, 20, 21, 45, 46, 47])("keeps built-in time or duration format %s numeric", (id) => {
    expect(cellTexts({ styles: builtIn(id), cells: `<c r="A1" s="0"><v>1.5</v></c>` })).toEqual(["1.5"]);
  });

  it("converts numeric date serials and leaves formula strings unchanged", () => {
    expect(cellTexts({
      styles: builtIn(14),
      cells: `<c r="A1" t="str" s="0"><f>DATE(2025,2,6)</f><v>45694</v></c><c r="B1" t="n" s="0"><v>45694</v></c><c r="C1" s="0"><v>45694</v></c>`
    })).toEqual(["45694", "2025-02-06", "2025-02-06"]);
  });

  it("converts a custom format that has real date tokens", () => {
    expect(cellTexts({ styles: custom("yyyy-mm-dd"), cells: `<c r="A1" s="0"><v>45694</v></c>` })).toEqual(["2025-02-06"]);
  });

  it("corrects Lotus 1900 serials and leaves the phantom serial unconverted", () => {
    expect(cellTexts({
      styles: builtIn(14),
      cells: `<c r="A1" s="0"><v>1</v></c><c r="B1" s="0"><v>59</v></c><c r="C1" s="0"><v>60</v></c><c r="D1" s="0"><v>61</v></c>`
    })).toEqual(["1900-01-01", "1900-02-28", "60", "1900-03-01"]);
  });

  it.each(["1", "true"])("reads workbookPr date1904=%s", (flag) => {
    expect(cellTexts({
      workbook: workbook1904(flag),
      styles: builtIn(14),
      cells: `<c r="A1" s="0"><v>1</v></c>`
    })).toEqual(["1904-01-02"]);
  });

  it("inherits date formats from cellStyleXfs when cellXfs omits or disables applyNumberFormat", () => {
    const inheritedStyles = `<?xml version="1.0"?><styleSheet><cellStyleXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellStyleXfs><cellXfs count="2"><xf xfId="1" applyNumberFormat="0"/><xf xfId="1"/></cellXfs></styleSheet>`;
    expect(cellTexts({
      styles: inheritedStyles,
      cells: `<c r="A1" s="0"><v>45721</v></c><c r="B1" s="1"><v>45721</v></c>`
    })).toEqual(["2025-03-05", "2025-03-05"]);
  });

  it("marks only unformatted General numeric cells as unformattedNumeric candidates", () => {
    const styles = `<?xml version="1.0"?><styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="USD #,##0.00"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>`;
    const files: Record<string, string> = {
      "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/styles.xml": styles,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" s="0"><v>45721</v></c><c r="B1"><v>45721</v></c><c r="C1" s="1"><v>45721</v></c><c r="D1" s="2"><v>45721</v></c><c r="E1" t="str" s="0"><v>45721</v></c></row></sheetData></worksheet>`
    };
    const content = Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))));
    const sheet = readXlsxSheets(content)[0]!;
    expect(sheet.cells.map((cell) => ({ text: cell.text, unformattedNumeric: cell.unformattedNumeric === true }))).toEqual([
      { text: "45721", unformattedNumeric: true },
      { text: "45721", unformattedNumeric: true },
      { text: "2025-03-05", unformattedNumeric: false },
      { text: "45721", unformattedNumeric: false },
      { text: "45721", unformattedNumeric: false }
    ]);
  });

  it("identifies date column headers while guarding non-date integer headers and serial bounds", () => {
    for (const positive of ["Signed Date", "Date Signed", "Effective Date", "Agreement Date", "DOB", "Signed", "Executed On"]) {
      expect(isDateColumnHeader(positive)).toBe(true);
    }
    for (const negative of ["Contract Number", "Zip Code", "Amount", "Total Cost", "Per Diem Rate", "Date Count", "Days Since Date", "Signed By", "Year", "Contract ID"]) {
      expect(isDateColumnHeader(negative)).toBe(false);
    }
    expect(isPlausibleHeaderInferredExcelDateSerial("45721", false)).toBe(true);
    expect(isPlausibleHeaderInferredExcelDateSerial("45721.5", false)).toBe(true);
    expect(isPlausibleHeaderInferredExcelDateSerial("45721", true)).toBe(true);
    expect(isPlausibleHeaderInferredExcelDateSerial("2025", false)).toBe(false);
    expect(isPlausibleHeaderInferredExcelDateSerial("045721", false)).toBe(false);
    expect(isPlausibleHeaderInferredExcelDateSerial("20250305", false)).toBe(false);
    expect(isPlausibleHeaderInferredExcelDateSerial("30", false)).toBe(false);
  });
});
