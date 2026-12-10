import { strFromU8, unzipSync } from "fflate";

export interface XlsxSheetGrid {
  readonly name: string;
  readonly cells: readonly { readonly row: number; readonly column: number; readonly text: string }[];
  readonly omitted: readonly { readonly row: number; readonly column: number }[];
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
    const cells: { row: number; column: number; text: string }[] = [];
    const omitted: { row: number; column: number }[] = [];
    for (const cell of xml.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attributes = cell[1] ?? "";
      const body = cell[2] ?? "";
      const reference = /(?:^|\s)r="([A-Z]+)([1-9][0-9]*)"/.exec(attributes);
      if (reference === null) continue;
      const column = columnIndex(reference[1]!);
      const row = Number(reference[2]);
      const type = /(?:^|\s)t="([^"]+)"/.exec(attributes)?.[1];
      const formula = /<f\b[^>]*>([\s\S]*?)<\/f>/.exec(body);
      const cached = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
      const inline = /<is\b[^>]*>([\s\S]*?)<\/is>/.exec(body);
      if (formula !== null && cached === null && inline === null) {
        omitted.push({ row, column });
        continue;
      }
      if (cached !== null || inline !== null) {
        const text = cachedText(type, cached?.[1], inline?.[1], shared);
        if (text.length === 0) continue;
        cells.push({ row, column, text });
      }
    }
    return { name: sheet.name, cells, omitted };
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
