import { strFromU8, unzipSync } from "fflate";

export interface XlsxSheetCell {
  readonly row: number;
  readonly column: number;
  readonly text: string;
  readonly unformattedNumeric?: boolean;
}

export interface XlsxSheetGrid {
  readonly name: string;
  readonly cells: readonly XlsxSheetCell[];
  readonly omitted: readonly { readonly row: number; readonly column: number }[];
  readonly date1904?: boolean;
}

const maxEntries = 200;
const maxUncompressedBytes = 64 * 1024 * 1024;

export class XlsxReadError extends Error {
  constructor(readonly reason: "unsupported" | "limit") {
    super(reason);
  }
}

export function readXlsxSheets(content: Buffer): XlsxSheetGrid[] {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(content));
  } catch {
    throw new XlsxReadError("unsupported");
  }
  const names = Object.keys(entries);
  if (names.length === 0 || names.length > maxEntries || names.some((name) => name.includes("..") || name.startsWith("/") || name.startsWith("\\"))) throw new XlsxReadError("unsupported");
  if (names.some((name) => name.endsWith("vbaProject.bin") || name.includes("EncryptionInfo") || name.includes("EncryptedPackage"))) throw new XlsxReadError("unsupported");
  const uncompressed = names.reduce((sum, name) => sum + (entries[name]?.byteLength ?? 0), 0);
  if (uncompressed > maxUncompressedBytes) throw new XlsxReadError("limit");
  const workbook = textAt(entries, "xl/workbook.xml");
  const relationships = textAt(entries, "xl/_rels/workbook.xml.rels");
  if (workbook === undefined || relationships === undefined) throw new XlsxReadError("unsupported");
  const shared = sharedStrings(textAt(entries, "xl/sharedStrings.xml") ?? "");
  const styleFormats = parseStyleFormats(textAt(entries, "xl/styles.xml"));
  const date1904 = /<workbookPr\b[^>]*\bdate1904="(?:1|true)"/i.test(workbook);
  const sheets = [...workbook.matchAll(/<sheet\b[^>]*\/?>/g)].map((match) => {
    const tag = match[0] ?? "";
    const relationshipId = /\br:id="([^"]+)"/.exec(tag)?.[1];
    const name = decodeXml(/\bname="([^"]*)"/.exec(tag)?.[1] ?? "");
    return { relationshipId, name };
  });
  if (sheets.length === 0 || sheets.some((sheet) => sheet.relationshipId === undefined || sheet.name.trim() === "")) throw new XlsxReadError("unsupported");
  if (new Set(sheets.map((sheet) => sheet.name)).size !== sheets.length) throw new XlsxReadError("unsupported");
  return sheets.map((sheet) => {
    const target = relationshipTarget(relationships, sheet.relationshipId!);
    const sheetPath = target === undefined ? undefined : normalizeSheetPath(target);
    const xml = sheetPath === undefined ? undefined : textAt(entries, sheetPath);
    if (xml === undefined) throw new XlsxReadError("unsupported");
    const cells: XlsxSheetCell[] = [];
    const omitted: { row: number; column: number }[] = [];
    const open = /<c\b([^>]*?)(\/?)>/g;
    for (let match = open.exec(xml); match !== null; match = open.exec(xml)) {
      const attributes = match[1] ?? "";
      const selfClosing = match[2] === "/";
      let body = "";
      if (!selfClosing) {
        const close = xml.indexOf("</c>", open.lastIndex);
        if (close < 0) throw new XlsxReadError("unsupported");
        body = xml.slice(open.lastIndex, close);
        open.lastIndex = close + 4;
      }
      const reference = /(?:^|\s)r="([A-Z]+)([1-9][0-9]*)"/.exec(attributes);
      if (reference === null) continue;
      const column = columnIndex(reference[1]!);
      const row = Number(reference[2]);
      if (row > 100_001) throw new XlsxReadError("limit");
      const type = /(?:^|\s)t="([^"]+)"/.exec(attributes)?.[1];
      const styleMatch = /(?:^|\s)s="(\d+)"/.exec(attributes);
      const hasStyle = styleMatch !== null;
      const style = hasStyle ? Number(styleMatch[1]) : -1;
      const formula = /<f\b[^>]*\/>/.test(body) || /<f\b[^>]*>[\s\S]*?<\/f>/.test(body);
      const cached = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
      const inline = /<is\b[^>]*>([\s\S]*?)<\/is>/.exec(body);
      const cachedValue = cached?.[1] ?? "";
      if (formula && cachedValue.trim() === "" && inline === null) {
        omitted.push({ row, column });
        continue;
      }
      if (cached !== null || inline !== null) {
        let text = cachedText(type, cached?.[1], inline?.[1], shared);
        const isNumeric = type === undefined || type === "n";
        let convertedDate = false;
        if (isNumeric && hasStyle && styleFormats.dateStyles.has(style)) {
          const iso = excelSerialToIso(text, date1904);
          if (iso !== undefined) {
            text = iso;
            convertedDate = true;
          }
        }
        if (text.length === 0) continue;
        const unformattedNumeric =
          isNumeric &&
          !convertedDate &&
          (!hasStyle || (!styleFormats.dateStyles.has(style) && !styleFormats.nonGeneralStyles.has(style)));
        cells.push(unformattedNumeric ? { row, column, text, unformattedNumeric: true } : { row, column, text });
      }
    }
    return { name: sheet.name, cells, omitted, date1904 };
  });
}

function textAt(entries: Record<string, Uint8Array>, path: string): string | undefined {
  const bytes = entries[path];
  return bytes === undefined ? undefined : strFromU8(bytes);
}

function relationshipTarget(relationships: string, id: string): string | undefined {
  const pattern = new RegExp(`<Relationship\\b[^>]*Id="${id}"[^>]*>`, "g");
  const tag = pattern.exec(relationships)?.[0];
  return tag === undefined ? undefined : /Target="([^"]+)"/.exec(tag)?.[1];
}

function normalizeSheetPath(target: string): string | undefined {
  const relative = target.replace(/^\/?xl\//, "");
  if (relative.includes("..") || relative.startsWith("/")) return undefined;
  return `xl/${relative}`;
}

function sharedStrings(xml: string): string[] {
  return [...xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((item) => [...(item[1] ?? "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((text) => decodeXml(text[1] ?? "")).join(""));
}

const builtInDateFormatIds = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const nonDateHeaderGuardPattern = /(?:[%$€£]|\b(?:days|hours|minutes|seconds|months|years|duration|age|count|qty|quantity|amount|cost|fee|rate|price|total|sum|budget|usd|dollar|dollars|id|code|zip|postal|phone|fax|num|number|no|format|diff|delta|percent|pct|score|rank|index|row|line)\b)/i;
const explicitDateHeaderPattern = /\b(?:date|dates|dob|dated|date_of_birth|birthdate)\b/i;
const standaloneDateEventHeaderPattern = /^(?:signed|executed|effective|expir(?:es|ed|ation)|renewed|amended|terminated|booked|released|filed|received|issued)(?:\s+(?:on|at))?$/i;

interface ParsedStyleFormats {
  readonly dateStyles: Set<number>;
  readonly nonGeneralStyles: Set<number>;
}

function parseStyleFormats(styles: string | undefined): ParsedStyleFormats {
  const dateStyles = new Set<number>();
  const nonGeneralStyles = new Set<number>();
  if (styles === undefined) return { dateStyles, nonGeneralStyles };
  const custom = new Map<number, string>();
  for (const format of styles.matchAll(/<numFmt\b([^>]*)\/?>/g)) {
    const id = Number(/(?:^|\s)numFmtId="(\d+)"/.exec(format[1] ?? "")?.[1]);
    const code = /(?:^|\s)formatCode="([^"]*)"/.exec(format[1] ?? "")?.[1];
    if (Number.isInteger(id) && code !== undefined) custom.set(id, decodeXml(code));
  }
  const baseStyleNumFmts: number[] = [];
  const styleFormats = /<cellStyleXfs\b[^>]*>([\s\S]*?)<\/cellStyleXfs>/.exec(styles)?.[1] ?? "";
  for (const format of styleFormats.matchAll(/<xf\b([^>]*)\/?>/g)) {
    const id = Number(/(?:^|\s)numFmtId="(\d+)"/.exec(format[1] ?? "")?.[1] ?? "0");
    baseStyleNumFmts.push(Number.isInteger(id) ? id : 0);
  }
  const cellFormats = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? "";
  for (const [index, format] of [...cellFormats.matchAll(/<xf\b([^>]*)\/?>/g)].entries()) {
    const attrs = format[1] ?? "";
    const numFmtIdRaw = /(?:^|\s)numFmtId="(\d+)"/.exec(attrs)?.[1];
    const applyRaw = /(?:^|\s)applyNumberFormat="(0|1|true|false)"/i.exec(attrs)?.[1]?.toLowerCase();
    const xfIdRaw = /(?:^|\s)xfId="(\d+)"/.exec(attrs)?.[1];
    const explicitId = numFmtIdRaw === undefined ? undefined : Number(numFmtIdRaw);
    const inheritedId = xfIdRaw === undefined ? undefined : baseStyleNumFmts[Number(xfIdRaw)];
    const inheritFromBase = applyRaw === "0" || applyRaw === "false" || explicitId === undefined;
    const id = inheritFromBase && inheritedId !== undefined ? inheritedId : (explicitId ?? 0);
    const code = custom.get(id);
    const customDate = code !== undefined && isDateFormatCode(code);
    if (customDate || (code === undefined && builtInDateFormatIds.has(id))) {
      dateStyles.add(index);
    } else if (id !== 0) {
      nonGeneralStyles.add(index);
    }
  }
  return { dateStyles, nonGeneralStyles };
}

function isDateFormatCode(code: string): boolean {
  const stripped = code
    .replace(/"[^"]*"/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\\./g, "")
    .replace(/\b(?:USD|CAD|JPY)\b/gi, "");
  return /(?:yyyy|yy|dd|mmm|m\/d|d\/m|m-d|d-m)/i.test(stripped);
}

export function isDateColumnHeader(header: string): boolean {
  const trimmed = header.trim();
  if (trimmed.length === 0) return false;
  if (nonDateHeaderGuardPattern.test(trimmed)) return false;
  return explicitDateHeaderPattern.test(trimmed) || standaloneDateEventHeaderPattern.test(trimmed);
}

export function isPlausibleHeaderInferredExcelDateSerial(raw: string, date1904: boolean): boolean {
  if (!/^[1-9]\d*(?:\.\d+)?$/.test(raw)) return false;
  const whole = Math.floor(Number(raw));
  if (!Number.isSafeInteger(whole)) return false;
  const minSerial = date1904 ? 16_802 : 18_264;
  const maxSerial = date1904 ? 71_953 : 73_415;
  return whole >= minSerial && whole <= maxSerial;
}

export function excelSerialToIso(raw: string, date1904: boolean): string | undefined {
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return undefined;
  const whole = Math.floor(Number(raw));
  if (!Number.isSafeInteger(whole) || whole < 0 || whole > 2_958_465) return undefined;
  if (!date1904 && (whole < 1 || whole === 60)) return undefined;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : whole < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
  const date = new Date(epoch + whole * 86_400_000);
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${date.getUTCFullYear()}-${month}-${day}`;
}

function cachedText(type: string | undefined, value: string | undefined, inline: string | undefined, shared: readonly string[]): string {
  if (type === "inlineStr") return [...(inline ?? "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((text) => decodeXml(text[1] ?? "")).join("");
  const decoded = decodeXml(value ?? "");
  if (type === "s") {
    const index = Number(decoded);
    if (!Number.isInteger(index) || shared[index] === undefined) throw new XlsxReadError("unsupported");
    return shared[index]!;
  }
  if (type === "b") return decoded === "1" ? "true" : decoded === "0" ? "false" : decoded;
  return decoded;
}

function columnIndex(letters: string): number {
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index;
}

function decodeXml(value: string): string {
  return value.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (entity, token: string) => {
    if (token === "amp") return "&";
    if (token === "lt") return "<";
    if (token === "gt") return ">";
    if (token === "quot") return "\"";
    if (token === "apos") return "'";
    const codePoint = token.startsWith("#x") ? Number.parseInt(token.slice(2), 16) : Number(token.slice(1));
    return Number.isInteger(codePoint) ? String.fromCodePoint(codePoint) : entity;
  });
}
