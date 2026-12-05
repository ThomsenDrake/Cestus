import { describe, expect, it } from "vitest";
import { assertResidentPlanChoices, residentPlanChoiceSafetyCap } from "../src/model-driven-resident-plan.js";

describe("resident plan choice list", () => {
  it("accepts a choice list above 16 and rejects one past the cap", () => {
    expect(residentPlanChoiceSafetyCap).toBeGreaterThan(16);
    expect(() => assertResidentPlanChoices(Array.from({ length: 17 }, (_, index) => `choice_${index}`))).not.toThrow();
    expect(() => assertResidentPlanChoices(Array.from({ length: residentPlanChoiceSafetyCap }, (_, index) => `choice_${index}`))).not.toThrow();
    expect(() => assertResidentPlanChoices(Array.from({ length: residentPlanChoiceSafetyCap + 1 }, (_, index) => `choice_${index}`))).toThrow(/Invalid resident plan choices/);
  });
});
