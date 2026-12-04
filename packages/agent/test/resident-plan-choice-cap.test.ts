import { describe, expect, it } from "vitest";
import { assertResidentPlanChoices, residentPlanChoiceSafetyCap } from "../src/model-driven-resident-plan.js";

describe("resident plan choice list", () => {
  it("rejects a choice list larger than 16", () => {
    expect(residentPlanChoiceSafetyCap).toBe(16);
    expect(() => assertResidentPlanChoices(Array.from({ length: 16 }, (_, index) => `choice_${index}`))).not.toThrow();
    expect(() => assertResidentPlanChoices(Array.from({ length: 17 }, (_, index) => `choice_${index}`))).toThrow(/Invalid resident plan choices/);
  });
});
