import { expect, test } from "vitest";
import { forbiddenWords } from "./forbidden-words.js";
import { type EngineInput, runEngine } from "./index.js";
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

test("an urgent repeat takes priority and keeps advice for high glucose", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const values = [
    { rawName: "Fasting glucose", value: 300, unit: "mg/dL" },
    { rawName: "Hemoglobin", value: 14, unit: "g/dL", labLow: 13, labHigh: 17 },
    { rawName: "Hemoglobin", value: 5, unit: "g/dL" },
  ];
  const output = runEngine({ profile, values });
  expect(output.markers[1]).toMatchObject({
    markerKey: "hemoglobin",
    value: 5,
    status: "risk",
  });
  expect(output.verdict).toBe(
    "0 of 2 markers sit in your calibrated ranges. Hemoglobin is the one to move first. Ask your doctor about each other value outside its calibrated range.",
  );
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

const urgent = { rawName: "Hemoglobin", value: 5, unit: "g/dL" };
const ranged = { ...urgent, value: 14, labLow: 13, labHigh: 17 };
const panels = [
  { name: "none", rows: [] },
  { name: "hb 5", rows: [urgent] },
  { name: "ranged 14, 5", rows: [ranged, urgent] },
  { name: "bare 14, 5", rows: [{ ...urgent, value: 14 }, urgent] },
  { name: "ranged 10, 5", rows: [{ ...ranged, value: 10 }, urgent] },
];
const controls = [
  { rawName: "Fasting glucose", value: 90, unit: "mg/dL" },
  { rawName: "LDL cholesterol", value: 90, unit: "mg/dL" },
];
const counts = [0, 1, 2];
const cases = panels.flatMap((panel) =>
  counts.flatMap((c) => counts.flatMap((u) => [0, 1].map((p) => ({ ...panel, c, u, p })))),
);

test.each(cases)("verdict for $name with c=$c u=$u p=$p", ({ name, rows, c, u, p }) => {
  const unmapped = Array.from({ length: u }, (_, i) => ({ rawName: `Mystery ${i}`, value: 1 }));
  const output = runEngine({
    profile: { ageYears: 30, sex: "other", ancestry: "unknown" },
    values: [...rows, ...controls.slice(0, c), ...unmapped],
    uncheckedStudyPages: p,
  });
  const none = name === "none" && c === 0;
  const missing = u + (name === "bare 14, 5" ? 1 : 0);
  const partial = !none && c === 0 && missing > 0;
  let expected = `${c} of ${c} markers sit in your calibrated ranges.`;
  if (none) {
    expected = "We could not check any marker on this report against a calibrated range.";
  } else if (rows.length) {
    expected = `${c} of ${c + 1} markers sit in your calibrated ranges. Hemoglobin is the one to move first.`;
    if (name === "ranged 10, 5") {
      expected += " Ask your doctor about each other value outside its calibrated range.";
    }
    expect(output.markers[0]).toMatchObject({ markerKey: "hemoglobin", value: 5, status: "risk" });
  } else if (!u && !p) {
    expected = `All ${c} markers sit in your calibrated ranges. Nothing needs to move first.`;
  }
  if (partial) expected += " We could not check every value on this report.";
  if (!none && missing) expected += ` Markers that we could not check: ${missing}.`;
  if (p) expected += " We could not check 1 page.";
  expect(output.verdict).toBe(expected);
  expect(hasUncheckedPages(output.verdict)).toBe(none || partial || p === 1);
  const hindi = localizeVerdict(output.verdict, "hi");
  expect(hindi.replace("Hemoglobin", "")).not.toMatch(/[a-z]/i);
  expect(hindi.includes("हम इस रिपोर्ट का हर मान नहीं जाँच सके।")).toBe(partial);
});

test.each([
  { name: "5, 5", values: [urgent, urgent], partial: false },
  { name: "6, 5", values: [{ ...urgent, value: 6 }, urgent], partial: false },
  { name: "ranged 14, 5, 5", values: [ranged, urgent, urgent], partial: false },
  { name: "bare 14, 5", values: [{ ...urgent, value: 14 }, urgent], partial: true },
])("hemoglobin $name keeps the count and flags only unread values", ({ values, partial }) => {
  const { verdict } = runEngine({
    profile: { ageYears: 30, sex: "other", ancestry: "unknown" },
    values,
  });
  expect(verdict).toContain("Markers that we could not check: 1.");
  expect(verdict.includes("We could not check every value on this report.")).toBe(partial);
  expect(hasUncheckedPages(verdict)).toBe(partial);
});

test.each([5, 6])("after 14 and 5, hemoglobin %i needs advice only if distinct", (value) => {
  const { verdict } = runEngine({
    profile: { ageYears: 30, sex: "other", ancestry: "unknown" },
    values: [ranged, urgent, { ...urgent, value }],
  });
  const advice = "Ask your doctor about each other value outside its calibrated range.";
  expect(verdict.includes(advice)).toBe(value !== 5);
});

test.each([
  ["g/dL", "gm%"],
  ["gm%", "g/dL"],
])("equal hemoglobin readings in %s then %s need no other-value advice", (first, second) => {
  const pair = [
    { ...urgent, unit: first },
    { ...urgent, unit: second },
  ];
  for (const values of [pair, [ranged, ...pair]]) {
    const { verdict } = runEngine({
      profile: { ageYears: 30, sex: "other", ancestry: "unknown" },
      values,
    });
    expect(verdict).toContain("Hemoglobin is the one to move first.");
    expect(verdict).not.toContain("Ask your doctor about each other value");
  }
});

test("a less urgent gm% repeat still gets advice when the first reading stays", () => {
  const { markers, verdict } = runEngine({
    profile: { ageYears: 30, sex: "other", ancestry: "unknown" },
    values: [urgent, { ...urgent, value: 6, unit: "gm%" }],
  });
  expect(markers[0]?.value).toBe(5);
  expect(verdict).toContain("Ask your doctor about each other value outside its calibrated range.");
});

test("only a takeover makes a ranged urgent result qualify for the partial warning", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const critical = { ...ranged, value: 5 };
  const unknown = { rawName: "Mystery factor", value: 1 };
  const count = "Markers that we could not check: 1.";
  const warning = "We could not check every value on this report.";
  const caveats = (values: EngineInput["values"]) =>
    verdictCaveats(runEngine({ profile, values }).verdict);
  expect(caveats([critical, unknown])).toEqual([count]);
  expect(caveats([ranged, critical, unknown])).toEqual([warning, count]);
  expect(caveats([ranged, critical])).toEqual([]);
  const reversed = { ...ranged, labLow: 17, labHigh: 13 };
  expect(caveats([reversed, critical])).toEqual([count, "Lab ranges that we could not read: 1."]);
});

test("an urgent takeover keeps advice for a reactive repeat of another marker", () => {
  const antigen = { rawName: "HBsAg", value: "Non-reactive" };
  const { verdict } = runEngine({
    profile: { ageYears: 30, sex: "other", ancestry: "unknown" },
    values: [antigen, { ...antigen, value: "Reactive" }, ranged, urgent],
  });
  expect(verdict).toContain(
    "Hemoglobin is the one to move first. Ask your doctor about each other value outside its calibrated range.",
  );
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

test("a held gm% repeat keeps the partial warning even with a printed range", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const held = { ...ranged, value: 8, unit: "gm%" };
  for (const values of [
    [urgent, held],
    [held, urgent],
  ]) {
    const { verdict } = runEngine({ profile, values });
    expect(verdict).toContain("We could not check every value on this report.");
    expect(verdict).toContain("Markers that we could not check: 1.");
    expect(hasUncheckedPages(verdict)).toBe(true);
  }
});

test("a checked gm% takeover leaves no partial warning when the first row was checked", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const printed = { ...urgent, unit: "gm%" };
  for (const values of [
    [ranged, printed],
    [printed, ranged],
  ]) {
    const { markers, verdict } = runEngine({ profile, values });
    expect(markers[0]).toMatchObject({ value: 5, unit: "gm%", status: "risk" });
    expect(verdict).not.toContain("We could not check every value on this report.");
    expect(hasUncheckedPages(verdict)).toBe(false);
  }
});
