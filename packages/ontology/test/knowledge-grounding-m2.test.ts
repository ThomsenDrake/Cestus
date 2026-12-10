import { describe, expect, it } from "vitest";
import { matchGroundedValue, matchSourceQuote } from "../src/knowledge-grounding.js";

describe("shared knowledge grounding", () => {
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
});
