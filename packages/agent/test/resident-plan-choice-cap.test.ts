import { describe, expect, it } from "vitest";
import { assertResidentPlanChoices, residentPlanChoiceSafetyCap } from "../src/model-driven-resident-plan.js";

describe("resident plan choice list", () => {
  it("accepts a choice list larger than 16 and rejects only the safety cap", () => {
    expect(() => assertResidentPlanChoices(Array.from({ length: 20 }, (_, index) => `choice_${index}`))).not.toThrow();
    expect(residentPlanChoiceSafetyCap).toBeGreaterThan(16);
    expect(() => assertResidentPlanChoices(Array.from({ length: residentPlanChoiceSafetyCap + 1 }, (_, index) => `choice_${index}`))).toThrow(/Invalid resident plan choices/);
  });
});
