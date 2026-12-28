import { bloodSugarCopy, localizeSharedText } from "@mediwise/engine";
import { expect, test } from "vitest";
import { settleReport } from "./links.service.js";

test("a stored blood sugar sentence keeps the lipid triad and its Hindi name", () => {
  const copy = bloodSugarCopy([{ markerKey: "glucose_fasting", status: "risk" }]);
  const items = copy.sentence({
    text: "The metabolic syndrome lipid triad appears with blood sugar in the prediabetes range.",
    markerKeys: ["prediabetes", "metabolic_lipid_triad"],
  });
  expect(items).toEqual([
    { text: "HbA1c or fasting glucose is at risk status.", markerKeys: ["glucose_fasting"] },
    {
      text: "Metabolic syndrome lipid triad has risk status",
      markerKeys: ["metabolic_lipid_triad"],
    },
  ]);
  expect(localizeSharedText(items[1]!.text)).toBe(
    "मेटाबॉलिक सिंड्रोम की लिपिड तिकड़ी जोखिम की श्रेणी में है",
  );
});

test("risk glucose replaces stale questions and narrative only on read", () => {
  const current = {
    date: "2026-01-01",
    labName: null,
    studies: [],
    markers: [
      {
        markerKey: "glucose_fasting",
        value: 50,
        valueText: null,
        status: "risk" as const,
        unit: "mg/dL",
        calibratedLow: 70,
        calibratedHigh: 99,
      },
    ],
  };
  const sentence = { text: "Your blood sugar is in the prediabetes range.", markerKeys: ["hba1c"] };
  const stored = {
    findings: [],
    doctorQuestions: ["My blood sugar is in the prediabetes range. How often should I retest it?"],
    narrative: {
      sections: [{ heading: "What stands out" as const, sentences: [sentence] }],
    },
  };
  const read = settleReport("a", { current, later: [], typicalGap: null }, stored);
  expect(read.doctorQuestions).toContain(
    "A blood sugar value is at risk status. What should I do about this result?",
  );
  expect(read.narrative?.sections[0]?.sentences[0]).toEqual({
    text: "HbA1c or fasting glucose is at risk status.",
    markerKeys: ["glucose_fasting"],
  });
  expect(sentence.text).toContain("prediabetes range");
  expect(stored.doctorQuestions[0]).toContain("prediabetes range");
});

test("a stale sugar sentence keeps other risk and watch citations in both languages", () => {
  const copy = bloodSugarCopy([
    { markerKey: "hba1c", status: "risk" },
    { markerKey: "ldl_cholesterol", status: "risk" },
    { markerKey: "glucose_fasting", status: "watch" },
  ]);
  const items = copy.sentence({
    text: "LDL cholesterol has risk status and HbA1c is in the prediabetes range.",
    markerKeys: ["ldl_cholesterol", "hba1c", "glucose_fasting"],
  });
  expect(items).toEqual([
    { text: "HbA1c or fasting glucose is at risk status.", markerKeys: ["hba1c"] },
    { text: "LDL cholesterol has risk status", markerKeys: ["ldl_cholesterol"] },
    { text: "Fasting glucose has watch status", markerKeys: ["glucose_fasting"] },
  ]);
  expect(items.slice(1).map(({ text }) => localizeSharedText(text))).toEqual([
    "LDL cholesterol जोखिम की श्रेणी में है",
    "Fasting glucose पर ध्यान दें",
  ]);
});

test("risk status retires a claim that sugar is below the diabetes range", () => {
  const copy = bloodSugarCopy([{ markerKey: "hba1c", status: "risk" }]);
  expect(copy.replace("Your blood sugar is below the diabetes range.")).toBe(
    "HbA1c or fasting glucose is at risk status.",
  );
});

test("a repeat risk finding replaces both the stored question and narrative", () => {
  const current = {
    date: "2026-01-01",
    labName: null,
    studies: [],
    markers: [
      {
        markerKey: "hba1c",
        value: 6,
        valueText: null,
        status: "watch" as const,
        unit: "%",
        calibratedLow: null,
        calibratedHigh: 5.6,
      },
    ],
  };
  const text = "Your blood sugar is in the prediabetes range.";
  const read = settleReport(
    "a",
    { current, later: [], typicalGap: null },
    {
      findings: [
        {
          kind: "risk",
          severity: "risk",
          title: "HbA1c 7 % has risk status",
          body: text,
          citedKeys: ["hba1c"],
          citedStudyIds: [],
        },
      ],
      doctorQuestions: [
        "My blood sugar is in the prediabetes range. How often should I retest it?",
      ],
      narrative: {
        sections: [{ heading: "What stands out", sentences: [{ text, markerKeys: ["hba1c"] }] }],
      },
    },
  );
  expect(read.doctorQuestions).toContain(
    "A blood sugar value is at risk status. What should I do about this result?",
  );
  expect(read.narrative?.sections[0]?.sentences[0]?.text).toBe(
    "HbA1c or fasting glucose is at risk status.",
  );
});
