import { describe, expect, it } from "vitest";
import { matchGroundedValue, matchSourceQuote } from "../src/knowledge-grounding.js";

describe("shared knowledge grounding", () => {
  it("uses only the cited occurrence for dollar qualification when an exact offset is available", () => {
    const source = "CAD $55; later paid $55.";
    const quote = "$55";
    const value = { type: "number" as const, value: 55, unit: "USD" };
    expect(matchGroundedValue(value, quote, false, source, source.lastIndexOf(quote))).toBeDefined();
    expect(matchGroundedValue(value, quote, false, source, source.indexOf(quote))).toBeUndefined();
    expect(matchGroundedValue(value, quote, false, source)).toBeUndefined();
  });

  it("folds unicode dashes and whitespace while keeping the source slice and offsets", () => {
    const source = "Notice\u2013North  paid   12%";
    const matched = matchSourceQuote(source, "Notice-North paid 12%");
    expect(matched).toMatchObject({ quote: "Notice\u2013North  paid   12%", startUtf16: 0, endUtf16: source.length });
    expect(matched?.applied).toEqual(expect.arrayContaining(["dashes"]));
  });

  it("uses a passage offset to choose one repeated span and fails when the hint does not resolve one", () => {
    const source = "Ada paid Ada";
    expect(matchSourceQuote(source, "Ada")).toBeUndefined();
    expect(matchSourceQuote(source, "Ada", { startUtf16: 0 })?.quote).toBe("Ada");
    expect(matchSourceQuote(source, "Ada", { startUtf16: source.lastIndexOf("Ada") })?.startUtf16).toBe(source.lastIndexOf("Ada"));
    expect(matchSourceQuote(source, "missing")).toBeUndefined();
    expect(matchSourceQuote("Ada paid", "Ada", { startUtf16: 1, exactStart: true })).toBeUndefined();
  });

  it("grounds numeric dates under the human date-order setting and percent or per-diem units", () => {
    expect(matchGroundedValue({ type: "date", value: "2024-03-04" }, "signed 03-04-2024", true)).toEqual(["numeric-date-us"]);
    expect(matchGroundedValue({ type: "date", value: "2024-03-04" }, "signed 3/4/24", true)).toEqual(["numeric-date-us"]);
    expect(matchGroundedValue({ type: "date", value: "2024-03-04" }, "signed 2024/03/04", false)).toEqual(["numeric-date"]);
    expect(matchGroundedValue({ type: "date", value: "2024-03-04" }, "signed 03/04/2024", false)).toBeUndefined();
    expect(matchGroundedValue({ type: "number", value: 12, unit: "percent" }, "raised 12%", false)).toEqual([]);
    expect(matchGroundedValue({ type: "number", value: 12, unit: "percent" }, "12 officers (8%)", false)).toBeUndefined();
    expect(matchGroundedValue({ type: "number", value: 8, unit: "percent" }, "12 officers (8%)", false)).toEqual([]);
    expect(matchGroundedValue({ type: "number", value: 48, unit: "per-diem" }, "48 per diem", false)).toEqual([]);
    expect(matchGroundedValue({ type: "number", value: 6, unit: "hours" }, "held 6 hours", false)).toEqual([]);
  });

  it("does not report changes to verbatim typography and layout", () => {
    const quote = "“Notice”—North\npaid 12%";
    expect(matchSourceQuote(quote, quote)?.applied).toEqual([]);
  });

  it.each(["2024/03/04", "03-04-2024", "3/4/24"])("requires the declared date expression to match %s", (quote) => {
    const date = { type: "date" as const, value: "2024-03-04" };
    expect(matchGroundedValue({ ...date, normalization: { method: "written-date.v1", sourceExpression: quote, citationIndex: 0 } }, quote, true)).toBeDefined();
    expect(matchGroundedValue({ ...date, normalization: { method: "written-date.v1", sourceExpression: "March 4, 2024", citationIndex: 0 } }, quote, true)).toBeUndefined();
  });

  it("rejects mixed date separators and units not attached to the amount", () => {
    expect(matchGroundedValue({ type: "date", value: "2024-03-04" }, "signed 3/4-24", true)).toBeUndefined();
    expect(matchGroundedValue({ type: "number", value: 12, unit: "m" }, "12 members", false)).toBeUndefined();
    expect(matchGroundedValue({ type: "number", value: 12, unit: "days" }, "12 officers attended the day shift", false)).toBeUndefined();
  });
});
