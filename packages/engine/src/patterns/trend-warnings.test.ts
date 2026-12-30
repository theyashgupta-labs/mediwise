import { expect, test } from "vitest";
import { catalogByKey, patternText } from "../catalog/index.js";
import { buildFindings } from "../findings.js";
import { localizeSharedText } from "../localize.js";
import { openQuestions } from "../sequence.js";
import { rowTrendDirection } from "../status.js";
import type { VisitMarker } from "../types.js";
import { buildPatternTrends } from "./pattern-trends.js";
import { buildDoctorQuestions, runPatterns } from "./run-patterns.js";

function row(
  markerKey: string,
  value: number,
  status: VisitMarker["status"],
  calibratedLow: number | null,
  calibratedHigh: number | null,
): VisitMarker {
  const unit = catalogByKey.get(markerKey)!.unit;
  return { markerKey, value, status, calibratedLow, calibratedHigh, unit, valueText: null };
}

function trend(key: string, before: VisitMarker[], after: VisitMarker[]) {
  return buildPatternTrends([
    { date: "2026-01-01", reportId: "a", markers: before },
    { date: "2026-02-01", reportId: "b", markers: after },
  ]).find((item) => item.key === key);
}

test("a male-only estradiol range cannot supply a missing low for a woman", () => {
  const estradiol = row("estradiol", 5, "optimal", null, 32);
  expect(rowTrendDirection(catalogByKey.get("estradiol")!, 45, 5, estradiol)).toBe("improving");
  const tsh = row("tsh", 0.09, "optimal", null, 4.12);
  expect(rowTrendDirection(catalogByKey.get("tsh")!, 8, 0.09, tsh)).toBe("worsening");
});

test("lipid recovery cannot clear the triad when glucose crosses into low risk status", () => {
  const before = [
    row("triglycerides", 200, "watch", null, 150),
    row("hdl_cholesterol", 35, "watch", 40, null),
    row("glucose_fasting", 125, "watch", 70, 99),
  ];
  const after = [
    row("triglycerides", 120, "optimal", null, 150),
    row("hdl_cholesterol", 62, "optimal", 40, null),
    row("glucose_fasting", 45, "risk", 70, 99),
  ];
  expect(trend("metabolic_lipid_triad", before, after)).toMatchObject({
    change: "worsening",
    crossedRange: true,
    matched: [{ markerKey: "glucose_fasting", value: 45, reportId: "b" }],
  });
});

test("a one-sided glucose range cannot treat a fall below the watch band as recovery", () => {
  const entry = catalogByKey.get("glucose_fasting")!;
  const reading = row(entry.key, 50, "optimal", null, 100);
  expect(rowTrendDirection(entry, 125, 50, reading)).toBe("worsening");
  for (const value of [54, 75, 105]) {
    expect(rowTrendDirection(entry, 125, value, reading)).toBe("improving");
  }
  expect(rowTrendDirection(entry, 125, 50, { ...reading, unit: "mmol/L" })).toBe("improving");
});

test("a risk reading changes generated questions and questions rebuilt from watch patterns", () => {
  const glucose = row("glucose_fasting", 110, "watch", 70, 99);
  const a1c = row("hba1c", 7, "risk", null, 5.6);
  const markers = [glucose, a1c].map((item) => ({
    ...item,
    status: item.status!,
    value: item.value!,
    unit: item.unit!,
    calibrated: null,
    deviation: 1,
  }));
  const watch = runPatterns({ markers: markers.slice(0, 1), derived: [] });
  const original = "My blood sugar is in the prediabetes range. How often should I retest it?";
  expect(watch[0]?.askDoctor).toEqual([original]);
  const matches = runPatterns({ markers, derived: [] });
  const question = "A blood sugar value is at risk status. What should I do about this result?";
  for (const key of ["hba1c", "glucose_fasting"]) {
    const { name, aliases } = catalogByKey.get(key)!;
    const settled = [name, ...aliases].map((subject) => ({ subject }));
    expect(openQuestions(matches[0]!.askDoctor, settled)).toEqual([question]);
  }
  expect(matches).toEqual([{ ...watch[0], askDoctor: [question] }]);
  const visit = { markers: [glucose, a1c], studies: [], date: "2026-01-01", labName: null };
  for (const questions of [
    buildDoctorQuestions(markers, watch),
    buildFindings(visit, [], watch).doctorQuestions,
  ]) {
    expect(questions).toContain(question);
    expect(questions).not.toContain(original);
  }
  expect(localizeSharedText(question)).toBe(
    "ब्लड शुगर की एक वैल्यू जोखिम की स्थिति में है। इस नतीजे के बारे में मुझे क्या करना चाहिए?",
  );
});

test("a TSH reversal keeps the pattern name and replaces the old advice in both languages", () => {
  const before = [row("tsh", 8, "watch", 0.4, 4), row("free_t4", 1.2, "optimal", 0.8, 1.8)];
  const key = "subclinical_hypothyroidism";
  const warning = trend(key, before, [row("tsh", 0.2, "watch", 0.4, 4)])!;
  expect(warning).toMatchObject({
    change: "worsening",
    name: "Subclinical hypothyroidism pattern",
    description: "A value in this pattern moved to the other side of the range.",
    whatItSuggests: "",
    whatToDo: "Ask your doctor about this result.",
    askDoctor: ["What should I do about this result?"],
  });
  expect(patternText(warning, "hi")).toMatchObject({
    description: "इस पैटर्न में एक वैल्यू रेंज की दूसरी ओर चली गई।",
    whatItSuggests: "",
    whatToDo: "इस नतीजे के बारे में अपने डॉक्टर से पूछें।",
    askDoctor: ["इस नतीजे के बारे में मुझे क्या करना चाहिए?"],
  });
  expect(trend(key, before, [row("tsh", 3, "optimal", 0.4, 4)])?.change).toBe("cleared");
});

test("ALP recovery cannot clear a calcium reversal while vitamin D remains low", () => {
  const warning = trend(
    "vitamin_d_bone",
    [
      row("vitamin_d", 22, "watch", 30, 100),
      row("calcium", 5.5, "risk", 8.6, 10.2),
      row("alp", 420, "risk", null, 400),
    ],
    [row("calcium", 14, "risk", 8.6, 10.2), row("alp", 350, "optimal", null, 400)],
  );
  expect(warning).toMatchObject({
    change: "worsening",
    matched: [{ markerKey: "calcium", value: 14, reportId: "b" }],
    description: "A value in this pattern moved to the other side of the range.",
  });
});

test("the bone pattern clears after recovery but not when calcium crosses into risk", () => {
  const before = [
    row("vitamin_d", 22, "watch", 30, 100),
    row("calcium", 5.5, "risk", 8.6, 10.2),
    row("alp", 420, "risk", null, 400),
  ];
  const after = [row("vitamin_d", 35, "optimal", 30, 100), row("alp", 350, "optimal", null, 400)];
  const bone = (calcium: VisitMarker) => trend("vitamin_d_bone", before, [...after, calcium]);
  expect(bone(row("calcium", 14, "risk", 8.6, 10.2))).toMatchObject({
    change: "worsening",
    matched: [{ markerKey: "calcium", value: 14, reportId: "b" }],
    description: "A value in this pattern moved to the other side of the range.",
  });
  expect(bone(row("calcium", 9.5, "optimal", 8.6, 10.2))?.change).toBe("cleared");
});

test.each([50, 80])("flagged HDL cannot establish ratio recovery at HDL %i", (value) => {
  const tg = row("triglycerides", 210, "risk", null, 150);
  const statuses = [
    [null, "optimal"],
    ["optimal", null],
    [null, null],
  ] as const;
  for (const [earlier, latest] of statuses) {
    const warning = trend(
      "insulin_resistance",
      [tg, row("hdl_cholesterol", 40, earlier, 40, null)],
      [row("hdl_cholesterol", value, latest, 40, null)],
    );
    expect(warning?.change).toBe("stable");
  }
});

test("a carried HDL flag without an assessed baseline cannot prove ratio recovery", () => {
  const before = [
    row("triglycerides", 300, "risk", null, 150),
    row("hdl_cholesterol", 45, null, 40, null),
  ];
  for (const value of [100, 200]) {
    const after = [row("triglycerides", value, value > 150 ? "watch" : "optimal", null, 150)];
    expect(trend("insulin_resistance", before, after)?.change).toBe("stable");
  }
});

test("only the lowest numeric watch bound can override improvement", () => {
  const entry = catalogByKey.get("glucose_fasting")!;
  const reading = row(entry.key, 50, "optimal", null, 100);
  const move = (lows: (number | null)[]) =>
    rowTrendDirection(
      {
        ...entry,
        ranges: lows.map((low) => ({ ...entry.ranges[0]!, watch: [low, 125] })),
      },
      125,
      50,
      reading,
    );
  expect(move([])).toBe("improving");
  expect(move([null])).toBe("improving");
  expect(move([54, 48])).toBe("improving");
  expect(move([54, 52])).toBe("worsening");
});

test("positive printed floors allow recovery for creatinine and LH", () => {
  for (const [key, from, to, low, high] of [
    ["creatinine", 1.1, 0.4, 0.3, 0.7],
    ["lh", 18.2, 1, 0.56, 14],
  ] as const) {
    const reading = row(key, to, "optimal", low, high);
    expect(rowTrendDirection(catalogByKey.get(key)!, from, to, reading)).toBe("improving");
  }
  for (const low of [null, 0, 40]) {
    const key = "glucose_fasting";
    const reading = row(key, 50, "optimal", low, 100);
    expect(rowTrendDirection(catalogByKey.get(key)!, 125, 50, reading)).toBe("worsening");
  }
});

test("a worsening fall in glucose cannot clear the lipid triad", () => {
  const before = [
    row("triglycerides", 200, "watch", null, 150),
    row("hdl_cholesterol", 35, "watch", 40, null),
    row("glucose_fasting", 125, "watch", null, 100),
  ];
  const after = [row("glucose_fasting", 50, "optimal", null, 100)];
  expect(trend("metabolic_lipid_triad", before, after)).toMatchObject({
    change: "worsening",
    crossedRange: true,
    matched: [{ markerKey: "glucose_fasting", value: 50, reportId: "b" }],
  });
});

test("a continuing bone pattern keeps its description after a calcium reversal", () => {
  const before = [
    row("vitamin_d", 22, "watch", 30, 100),
    row("calcium", 5.5, "risk", 8.6, 10.2),
    row("alp", 420, "risk", null, 400),
  ];
  const after = [row("calcium", 14, "risk", 8.6, 10.2)];
  expect(trend("vitamin_d_bone", before, after)).toMatchObject({
    change: "worsening",
    description: "Low vitamin D with a change in calcium, phosphorus, ALP or PTH.",
  });
});
