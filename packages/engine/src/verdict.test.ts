import { expect, test } from "vitest";
import { forbiddenWords } from "./forbidden-words.js";
import { runEngine } from "./index.js";
import { localizeVerdict } from "./localize.js";
import {
  hasUncheckedPages,
  hasUnreadableLabRanges,
  uncheckedVerdict,
  verdictCaveats,
} from "./verdict.js";

test("unreadable lab ranges are distinct from unchecked markers and pages", () => {
  const markers = "Markers that we could not check: 3.";
  const pages = "We could not check 1 page.";
  const ranges = "Lab ranges that we could not read: 2.";
  expect(hasUnreadableLabRanges(`${markers} ${ranges} ${pages}`)).toBe(true);
  expect(hasUnreadableLabRanges(`${markers} ${pages}`)).toBe(false);
  expect(hasUnreadableLabRanges(uncheckedVerdict())).toBe(false);
});

test.each([
  [1, "We could not check 1 page.", "हम रिपोर्ट का 1 पेज नहीं जाँच सके।"],
  [2, "We could not check 2 pages.", "हम रिपोर्ट के 2 पेज नहीं जाँच सके।"],
] as const)("the headline keeps the warning for %i unreadable pages", (count, warning, hindi) => {
  const verdict = uncheckedVerdict(count, true);
  expect(verdictCaveats(verdict)).toEqual([
    "We could not check any marker on this report against a calibrated range.",
    "Ask your doctor about each other value outside its calibrated range.",
    warning,
  ]);
  expect(localizeVerdict(warning, "hi")).toBe(hindi);
  expect(forbiddenWords(warning)).toEqual([]);
  expect(forbiddenWords(hindi)).toEqual([]);
});

test.each([
  ["We could not check 1 study page.", "We could not check 1 page."],
  ["We could not check 2 study pages.", "We could not check 2 pages."],
] as const)("saved and current verdicts keep the same warning as %s", (saved, current) => {
  const summary = "1 of 1 markers sit in your calibrated ranges.";
  for (const sentence of [saved, current]) {
    const verdict = `${summary} ${sentence}`;
    expect(hasUncheckedPages(verdict)).toBe(true);
    expect(verdictCaveats(verdict)).toEqual([sentence]);
  }
  expect(localizeVerdict(`${summary} ${current}`, "hi")).toBe(
    localizeVerdict(`${summary} ${saved}`, "hi"),
  );
});

test.each([0, 2])("duplicate ranges count once with %i unchecked pages", (pages) => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const glucose = { rawName: "Fasting glucose", value: 90, unit: "mg/dL" };
  const hemoglobin = { rawName: "Hemoglobin", value: 15, unit: "g/dL" };
  const reversed = { ...hemoglobin, labLow: 17, labHigh: 13 };
  const { verdict } = runEngine({
    profile,
    values: [glucose, reversed, reversed],
    uncheckedStudyPages: pages,
  });
  const summary = "1 of 1 markers sit in your calibrated ranges.";
  const markers = "Markers that we could not check: 1.";
  const ranges = "Lab ranges that we could not read: 1.";
  const warnings = [markers, ranges, ...(pages ? ["We could not check 2 pages."] : [])];
  expect(verdict).toBe([summary, ...warnings].join(" "));
  expect(verdictCaveats(verdict)).toEqual(warnings);
  expect(hasUncheckedPages(verdict)).toBe(true);
  expect(localizeVerdict(verdict, "hi")).toBe(
    "1 में से 1 मार्कर आपकी कैलिब्रेटेड रेंज में हैं। हम 1 मार्कर नहीं जाँच सके। हम लैब की 1 रेंज नहीं पढ़ सके।" +
      (pages ? " हम रिपोर्ट के 2 पेज नहीं जाँच सके।" : ""),
  );
  const missing = runEngine({ profile, values: [glucose, hemoglobin] });
  expect(missing.verdict).toBe(`${summary} ${markers}`);
  expect(hasUncheckedPages(missing.verdict)).toBe(false);
});

test("outside and between readings count as two unreadable ranges but only one unchecked marker", () => {
  const { verdict } = runEngine({
    profile: { ageYears: 30, sex: "other", ancestry: "unknown" },
    values: [
      { rawName: "Ferritin", value: 5, unit: "ng/mL", labLow: 30, labHigh: 13 },
      { rawName: "Ferritin", value: 50, unit: "ng/mL", labLow: 30, labHigh: 13 },
      { rawName: "Hemoglobin", value: 15, unit: "g/dL", labLow: 17, labHigh: 13 },
    ],
    uncheckedStudyPages: 1,
  });
  expect(verdictCaveats(verdict)).toEqual([
    "Markers that we could not check: 1.",
    "Lab ranges that we could not read: 2.",
    "We could not check 1 page.",
  ]);
});

test("the Hindi verdict keeps unreadable ranges even when no marker was checked", () => {
  const warning = "Lab ranges that we could not read: 2.";
  expect(localizeVerdict(warning, "hi")).toBe("हम लैब की 2 रेंज नहीं पढ़ सके।");
  expect(localizeVerdict(`${uncheckedVerdict()} ${warning}`, "hi")).toBe(
    "हम इस रिपोर्ट का कोई मार्कर कैलिब्रेटेड रेंज से नहीं जाँच सके। हम लैब की 2 रेंज नहीं पढ़ सके।",
  );
});

test("an urgent limit checks hemoglobin without a printed or catalog range", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const hemoglobin = { rawName: "Hemoglobin", value: 5, unit: "g/dL" };
  const glucose = { rawName: "Fasting glucose", value: 90, unit: "mg/dL" };
  const single = runEngine({ profile, values: [hemoglobin] });
  expect(single.verdict).toBe(
    "0 of 1 markers sit in your calibrated ranges. Hemoglobin is the one to move first.",
  );
  expect(single.moveFirst[0]?.markerKey).toBe("hemoglobin");
  const mixed = runEngine({ profile, values: [glucose, hemoglobin] });
  expect(mixed.verdict).toBe(
    "1 of 2 markers sit in your calibrated ranges. Hemoglobin is the one to move first.",
  );
});

test("an urgent repeat keeps the first hemoglobin value and the unchecked warning", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const values = [
    { rawName: "Fasting glucose", value: 300, unit: "mg/dL" },
    { rawName: "Hemoglobin", value: 14, unit: "g/dL", labLow: 13, labHigh: 17 },
    { rawName: "Hemoglobin", value: 5, unit: "g/dL" },
  ];
  const output = runEngine({ profile, values });
  expect(output.markers[1]).toMatchObject({
    markerKey: "hemoglobin",
    value: 14,
    status: "optimal",
  });
  expect(output.verdict).toContain("Markers that we could not check: 1.");
});

test("urgent blood pressure keeps the unchecked warning alongside a child's lab result", () => {
  const profile = { ageYears: 8, sex: "other", ancestry: "unknown" } as const;
  const pressure = { rawName: "Systolic blood pressure", value: 190, unit: "mmHg" };
  const potassium = { rawName: "Potassium", value: 6, unit: "mmol/L", labLow: 3.5, labHigh: 5 };
  const output = runEngine({ profile, values: [potassium, pressure] });
  expect(output.markers[1]).toMatchObject({ status: "risk", calibrated: null });
  expect(output.verdict).toContain("Markers that we could not check: 1.");
  expect(runEngine({ profile, values: [pressure] }).verdict).toBe(
    "Markers in your calibrated ranges: 0 of 1. Ask your doctor to read the full report.",
  );
  expect(runEngine({ profile, values: [], measurements: [pressure] }).verdict).toBe(
    "Markers in your calibrated ranges: 0 of 1. Ask your doctor to read the full report. Markers that we could not check: 1.",
  );
});

test("a reversed repeat keeps the urgent hemoglobin verdict and both warnings", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const first = { rawName: "Hemoglobin", value: 5, unit: "g/dL" };
  const repeat = { ...first, value: 14, labLow: 17, labHigh: 13 };
  const output = runEngine({ profile, values: [first, repeat] });
  expect(output.verdict).toContain("Hemoglobin is the one to move first.");
  expect(output.verdict).toContain("Markers that we could not check: 1.");
  expect(output.verdict).toContain("Lab ranges that we could not read: 1.");
});

test("a flagged printed BMI alone asks the doctor to read the full report", () => {
  const { verdict } = runEngine({
    profile: { ageYears: 30, sex: "male", ancestry: "unknown" },
    values: [{ rawName: "BMI", value: 22, unit: "kg/m²", flag: "high" }],
  });
  expect(hasUncheckedPages(verdict)).toBe(true);
  expect(verdict).toBe(`${uncheckedVerdict()} Ask your doctor to read the full report.`);
  expect(localizeVerdict(verdict, "hi")).toContain("अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।");
});

test("a weight without height keeps the advice for a flagged printed BMI", () => {
  const { verdict } = runEngine({
    profile: { ageYears: 30, sex: "male", ancestry: "unknown" },
    values: [
      { rawName: "BMI", value: 22, unit: "kg/m²", flag: "high" },
      { rawName: "Weight", value: 64, unit: "kg" },
    ],
  });
  expect(verdict).toBe(`${uncheckedVerdict()} Ask your doctor to read the full report.`);
  expect(hasUncheckedPages(verdict)).toBe(true);
});

test("a flagged printed BMI and its repeat keep the unchecked report warning", () => {
  const bmi = { rawName: "BMI", value: 22, unit: "kg/m²" };
  const { verdict } = runEngine({
    profile: { ageYears: 30, sex: "male", ancestry: "unknown" },
    values: [{ ...bmi, flag: "high" }, bmi],
  });
  expect(verdict).toBe(uncheckedVerdict());
  expect(hasUncheckedPages(verdict)).toBe(true);
});

test("a withheld BMI keeps the request for a doctor to read the report", () => {
  const { verdict } = runEngine({
    profile: { ageYears: 30, sex: "male", ancestry: "unknown" },
    values: [
      { rawName: "Height", value: 170, unit: "cm", flag: "low" },
      { rawName: "Weight", value: 60, unit: "kg" },
    ],
  });
  expect(verdict).toContain("We could not check any marker");
  expect(hasUncheckedPages(verdict)).toBe(true);
  expect(hasUncheckedPages(`${verdict} We could not check 1 page.`)).toBe(true);
  expect(hasUncheckedPages(`${verdict} Lab ranges that we could not read: 1.`)).toBe(true);
  expect(hasUncheckedPages(uncheckedVerdict())).toBe(true);
  expect(verdictCaveats(verdict)).toContain("Ask your doctor to read the full report.");
  expect(localizeVerdict(verdict, "hi")).toBe(
    "हम इस रिपोर्ट का कोई मार्कर कैलिब्रेटेड रेंज से नहीं जाँच सके। अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।",
  );
});
