// Held-out I-4 selections 64 (numbered record) and 73 (paginated agency search summary).
// Synthetic names, dates, amounts and layout variants; no scratch evidence is reproduced.
const number = "NUMBER: 2027-04\nSearch fee: $ 17.50; pages: 12.50\nNotice dated 04/19/2027. Received 05/08/2027.";
const agency = "Page 1 of 3\n\nCYPRESS COUNTY RECORDS OFFICE\nSearch summary\nFiled by “Avery Stone”\nProduced for a records request.";
const entity = (mentionId: string, value: string, quote: string, entityType = "organization") => ({
  kind: "entity", predicate: "name", mentionId, entityType, value: { type: "string", value }, citations: [{ passageIndex: 0, quote }]
});
const fact = (predicate: string, value: object, quote: string) => ({
  kind: "fact", predicate, subjectMentionId: "record", value, citations: [{ passageIndex: 0, quote }]
});
const withNumber = (proposal: object) => ({ proposals: [entity("record", "NUMBER: 2027-04", "NUMBER: 2027-04"), proposal] });
const amount = (value: number) => fact("amount", { type: "number", value, unit: "USD" }, "Search fee: $ 17.50; pages: 12.50");
const date = (value: string, quote: string) => fact("date", { type: "date", value }, quote);
const relationship = {
  kind: "relationship", predicate: "associated_with", subjectMentionId: "office",
  value: { type: "entity", mentionId: "filer" }, citations: [{ passageIndex: 0, quote: "CYPRESS COUNTY RECORDS OFFICE" }]
};

export const frozenSourceGrounding = [
  { name: "attached dollar marker", passage: number, output: withNumber(amount(17.5)), strict: false, off: true, on: true },
  { name: "wrong amount", passage: number, output: withNumber(amount(17.51)), strict: false, off: false, on: false },
  { name: "dollar belongs to another token", passage: number, output: withNumber(amount(12.5)), strict: false, off: false, on: false },
  { name: "unambiguous date", passage: number, output: withNumber(date("2027-04-19", "04/19/2027")), strict: false, off: true, on: true },
  { name: "ambiguous date", passage: number, output: withNumber(date("2027-05-08", "05/08/2027")), strict: false, off: false, on: true },
  { name: "incorrect month/day interpretation", passage: number, output: withNumber(date("2027-08-05", "05/08/2027")), strict: false, off: false, on: false },
  { name: "case and boundary", passage: agency, output: { proposals: [entity("office", "Cypress County Records Office", "CYPRESS COUNTY RECORDS OFFICE")] }, strict: false, off: true, on: true },
  { name: "case cannot match part of word", passage: agency, output: { proposals: [entity("office", "Cypress County Records Off", "CYPRESS COUNTY RECORDS OFFICE")] }, strict: false, off: false, on: false },
  { name: "unique typography and layout", passage: agency, output: { proposals: [entity("summary", 'Search summary Filed by "Avery Stone"', 'Search summary Filed by "Avery Stone"')] }, strict: false, off: true, on: true },
  { name: "ambiguous typography and layout", passage: agency + "\nSearch summary\nFiled by “Avery Stone”", output: { proposals: [entity("summary", 'Search summary Filed by "Avery Stone"', 'Search summary Filed by "Avery Stone"')] }, strict: false, off: false, on: false },
  { name: "skipped intervening words", passage: agency, output: { proposals: [entity("office", 'CYPRESS COUNTY RECORDS OFFICE Filed by “Avery Stone”', 'CYPRESS COUNTY RECORDS OFFICE Filed by “Avery Stone”')] }, strict: false, off: false, on: false },
  { name: "missing relationship endpoint", passage: agency, output: { proposals: [entity("office", "CYPRESS COUNTY RECORDS OFFICE", "CYPRESS COUNTY RECORDS OFFICE"), entity("filer", "Avery Stone", "Avery Stone", "person"), relationship] }, strict: false, off: false, on: false }
] as const;

export const frozenRequesterScope = {
  passage: "RECORDS REQUEST\nRequester: Jordan Example\nSearch fee: $ 15.00\nProduced record: Cypress County awarded a transport contract to Violet Transit.",
  omit: ["requester contacts", "request IDs and dates", "retrieval invoices", "fees", "deposits", "payments"],
  preserve: "actual agency contracts, invoices, and payments",
  outOfScope: entity("requester", "Jordan Example", "Jordan Example", "person"),
  inScope: entity("contractor", "Violet Transit", "Violet Transit")
} as const;
