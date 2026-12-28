import { expect, test } from "vitest";
import { runEngine } from "./index.js";
import { hindiScoreFormula, sameScoreScale, scoreFormula } from "./score.js";

test("two full panels share one score scale", () => {
  expect(sameScoreScale(81, 100)).toBe(true);
});

test("a glucose-only report and a full panel do not share a score scale", () => {
  expect(sameScoreScale(6, 88)).toBe(false);
});

test("a panel with a third of the core markers does not share a scale with a full panel", () => {
  expect(sameScoreScale(31, 88)).toBe(false);
});

test("the formula explains both ways a number can contribute 20 points", () => {
  expect(scoreFormula).toContain("A critical value with no range also scores 20.");
  expect(scoreFormula).toContain("A number with a lab range that we cannot read can score 20.");
  expect(hindiScoreFormula).toContain("बिना रेंज वाले गंभीर मान को भी 20 अंक मिलते हैं।");
  expect(hindiScoreFormula).toContain("जिस संख्या की लैब रेंज हम नहीं पढ़ सकते, उसे 20 अंक मिल सकते हैं।");
});

test("a reversed blood range contributes equally in gm% and g/dL", () => {
  const profile = { ageYears: 35, sex: "other", ancestry: "unknown" } as const;
  const score = (unit: string, panel = "Blood") =>
    runEngine({
      profile,
      values: [
        { rawName: "Hb", unit, panel, value: 14, labLow: 17, labHigh: 13 },
        { rawName: "MCV", unit: "fL", value: 90, labLow: 80, labHigh: 100 },
      ],
    }).score.byCategory.blood_count;
  expect(score("gm%")).toBe(score("g/dL"));
  expect(score("gm%", "Pleural Fluid")).toBe(100);
});
