import { runEngine } from "@mediwise/engine";
import { expect, test } from "vitest";
import { stepUsage } from "../extraction/index.js";
import { writeNarrative } from "./narrative.service.js";

test("the prompt and narrative use risk wording even with a stored watch pattern", async () => {
  const profile = { ageYears: 40, sex: "male", ancestry: "unknown" } as const;
  const watch = { rawName: "HbA1c", markerKey: "hba1c", value: 6, unit: "%" };
  const risk = { rawName: "FBS", markerKey: "glucose_fasting", value: 140, unit: "mg/dL" };
  const output = runEngine({ profile, values: [watch, risk] });
  output.patterns = runEngine({ profile, values: [watch] }).patterns;
  const description = "HbA1c or fasting glucose is at risk status.";
  const narrative = await writeNarrative(
    output,
    profile,
    stepUsage("stub"),
    async (_tool, _system, facts) => {
      expect(JSON.stringify(facts)).toContain(description);
      expect(JSON.stringify(facts)).not.toContain("Prediabetes range");
      return {
        sentences: [
          {
            section: "The headline",
            text: "Your blood sugar is in the prediabetes range.",
            citedKeys: ["hba1c"],
          },
        ],
      };
    },
  );
  expect(narrative?.sections[0]?.sentences).toEqual([
    { text: description, markerKeys: ["glucose_fasting"] },
    { text: "HbA1c has watch status", markerKeys: ["hba1c"] },
  ]);
});

test("a repeat at risk status changes the question and narrative but keeps the watch pattern", async () => {
  const watch = { rawName: "HbA1c", markerKey: "hba1c", value: 6, unit: "%" };
  const profile = { ageYears: 40, sex: "male", ancestry: "unknown" } as const;
  const report = runEngine({
    profile,
    values: [watch, { ...watch, value: 7 }],
  });
  expect(report.patterns[0]).toMatchObject({ name: "Prediabetes range", severity: "watch" });
  expect(report.doctorQuestions).toContain(
    "A blood sugar value is at risk status. What should I do about this result?",
  );
  const narrative = await writeNarrative(
    report,
    profile,
    stepUsage("stub"),
    async (_tool, _system, facts) => {
      expect(JSON.stringify(facts)).toContain("Blood sugar | risk");
      expect(JSON.stringify(facts)).not.toContain("Prediabetes range");
      return {
        sentences: [
          {
            section: "The headline",
            text: "Your blood sugar is in the prediabetes range.",
            citedKeys: ["prediabetes"],
          },
        ],
      };
    },
  );
  expect(narrative?.sections[0]?.sentences).toEqual([
    { text: "HbA1c or fasting glucose is at risk status.", markerKeys: ["prediabetes"] },
  ]);
});
