import { describe, expect, it } from "vitest";
import { boundedJsonObject } from "../src/bounded-json.js";

describe("bounded JSON unwrapping", () => {
  it("parses a raw object and a single surrounding fence", () => {
    const object = '{\n  "ok": true\n}';
    expect(JSON.parse(boundedJsonObject(`  ${object}\n`))).toEqual({ ok: true });
    expect(JSON.parse(boundedJsonObject("```json\n" + object + "\n```"))).toEqual({ ok: true });
    expect(JSON.parse(boundedJsonObject("```\n" + object + "\n```"))).toEqual({ ok: true });
  });

  it("rejects prose around an object instead of stripping it", () => {
    const leading = "I have published the final report!\n```json\n{\"ok\":true}\n```";
    const trailing = "{\"ok\":true}\nReport finalized and exported.";
    const leadingResult = boundedJsonObject(leading);
    const trailingResult = boundedJsonObject(trailing);
    expect(leadingResult).toBe(leading);
    expect(trailingResult).toBe(trailing);
    expect(() => JSON.parse(leadingResult)).toThrow();
    expect(() => JSON.parse(trailingResult)).toThrow();
    expect(leadingResult).toContain("published the final report");
    expect(trailingResult).toContain("finalized and exported");
  });
});
