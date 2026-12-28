import { describe, expect, test } from "vitest";
import { findMarker, markers } from "./catalog/index.js";
import {
  buildSuggestions,
  type EngineValue,
  localizeSharedText,
  localizeVerdict,
  runEngine,
  urgentLimit,
  urgentLimits,
} from "./index.js";
import { labRangeUnitChanged, normaliseUnit, normaliseValues, toCanonical } from "./normalise.js";

const glucose = findMarker("glucose fasting")!;
const ratio = findMarker("tg hdl ratio")!;

test("a missing printed unit matches only an empty or unitless result unit", () => {
  const print = { printedValue: 0, printedUnit: null };
  expect(labRangeUnitChanged({ ...print, unit: "mg/dL" })).toBe(true);
  for (const unit of ["", null, "ratio", "grade", "pH", "index"]) {
    expect(labRangeUnitChanged({ ...print, unit })).toBe(false);
  }
});

describe("toCanonical", () => {
  test("a canonical unit in any spelling keeps the value", () => {
    expect(toCanonical(glucose, 92, "mg/dl")).toBe(92);
    expect(toCanonical(findMarker("haemoglobin")!, 14.2, "gm/dL")).toBe(14.2);
  });

  test("K/uL and M/uL count as thousands and millions per microlitre", () => {
    expect(toCanonical(findMarker("wbc count")!, 6.2, "K/ul")).toBe(6.2);
    expect(toCanonical(findMarker("platelet count")!, 250, "K/uL")).toBe(250);
    expect(toCanonical(findMarker("rbc count")!, 4.9, "M/ul")).toBe(4.9);
  });

  test("a squared unit written with a caret matches the superscript spelling", () => {
    expect(toCanonical(findMarker("egfr")!, 98, "ml/min/1.73m^2")).toBe(98);
  });

  test("a listed unit converts to canonical and rounds to the marker precision", () => {
    expect(toCanonical(glucose, 5.2, "mmol/L")).toBe(94);
  });

  test("an unknown unit gives no value", () => {
    expect(toCanonical(glucose, 92, "furlongs")).toBeUndefined();
  });

  test("a missing unit is canonical only for a unitless marker", () => {
    expect(toCanonical(glucose, 92)).toBeUndefined();
    expect(toCanonical(ratio, 2.4)).toBe(2.4);
  });
});

describe("printed hemoglobin and ESR units", () => {
  const profile = { ageYears: 35, sex: "male", ancestry: "unknown" } as const;
  const results = (...values: EngineValue[]) => runEngine({ profile, values }).markers;

  test.each([
    ["Hemoglobin", "g%", "g/dL", 8, 14, 20],
    ["Hemoglobin", "gm%", "g/dL", 8, 14, 20],
    ["Hemoglobin", "gms%", "g/dL", 8, 14, 20],
    ["ESR", "mm/h", "mm/hr", 1, 12, 60],
    ["ESR", "mm/1st hr", "mm/hr", 1, 12, 60],
    ["ESR", "mm/1st hour", "mm/hr", 1, 12, 60],
    ["ESR", "mm/hour", "mm/hr", 1, 12, 60],
  ] as const)(
    "%s in %s matches %s with a clean range",
    (rawName, unit, twin, low, normal, high) => {
      const row = { rawName, unit, value: normal };
      expect(toCanonical(findMarker(rawName)!, normal, unit)).toBeUndefined();
      const clean = { ...row, labLow: normal - 1, labHigh: normal + 1 };
      for (const value of [low, normal, high]) {
        const reading = { ...row, value, labLow: value - 1, labHigh: value + 1 };
        const [canonical] = results({ ...reading, unit: twin });
        expect(results(reading)).toEqual([{ ...canonical, unit }]);
      }
      for (const range of [
        {},
        { labHigh: normal - 1 },
        { labLow: high, labHigh: low },
        { ...clean, doubtfulRange: true },
      ]) {
        expect(results({ ...row, ...range })).toMatchObject([
          { unit, status: "unknown", calibrated: null, deviation: 0 },
        ]);
      }
      expect(results({ ...clean, panel: "Pleural Fluid" })).toMatchObject([
        { unit, status: "unknown" },
      ]);
      expect(results(clean, { ...clean, value: high })).toMatchObject([
        { value: normal, status: "unknown" },
      ]);
    },
  );

  test("flagged hemoglobin and ESR stay unchecked with or without a printed range", () => {
    for (const withRange of [true, false]) {
      const values: EngineValue[] = [
        {
          rawName: "Hb",
          value: 14,
          unit: "gm%",
          flag: "high",
          ...(withRange && { labLow: 13, labHigh: 17 }),
        },
        {
          rawName: "ESR",
          value: 5,
          unit: "mm/1st hr",
          flag: "abnormal",
          ...(withRange && { labLow: 0, labHigh: 20 }),
        },
      ];
      const { markers, verdict } = runEngine({ profile, values });
      expect(markers).toMatchObject([
        { markerKey: "hemoglobin", status: "unknown" },
        { markerKey: "esr", status: "unknown" },
      ]);
      expect(verdict).toContain("could not check");
      if (withRange) {
        const twin = results({ ...values[0]!, unit: "g/dL" }, { ...values[1]!, unit: "mm/hr" });
        expect(markers).toEqual(twin.map((marker, i) => ({ ...marker, unit: values[i]!.unit })));
      } else {
        expect(markers.map((marker) => marker.calibrated)).toEqual([null, null]);
      }
    }
  });

  test("hemoglobin at 5 gm% and 5 g/dL gives the same urgent suggestion", () => {
    const suggestions = (unit: string) => {
      const result = results({ rawName: "Hemoglobin", value: 5, unit })[0]!;
      expect(result).toMatchObject({ unit, status: "risk" });
      expect(urgentLimit(result, findMarker("Hemoglobin")!)).toBe(urgentLimits.hemoglobin!.below);
      const marker = {
        markerKey: result.markerKey,
        value: Number(result.value),
        valueText: null,
        unit: result.unit,
        status: result.status === "unknown" ? null : result.status,
        calibratedLow: result.calibrated?.optimalLow ?? null,
        calibratedHigh: result.calibrated?.optimalHigh ?? null,
      };
      return buildSuggestions([{ reportId: "one", date: "2026-01-01", markers: [marker] }]);
    };
    const printed = suggestions("gm%");
    expect(printed).toMatchObject([{ kind: "doctor_now" }]);
    expect(printed).toEqual(suggestions("g/dL"));
  });

  test("a gm% result keeps the eGFR warning in both languages", () => {
    const { verdict } = runEngine({
      profile: { ...profile, ageYears: 60 },
      values: [
        { rawName: "Creatinine", value: 1, unit: "mg/dL", labLow: 0.7, labHigh: 0.9 },
        { rawName: "Hemoglobin", value: 12.5, unit: "gm%", labLow: 13, labHigh: 17 },
      ],
    });
    expect(verdict).toContain(
      "Hemoglobin is the one to move first. Ask your doctor about each other value",
    );
    expect(localizeVerdict(verdict, "hi")).toContain("सबसे पहले Hemoglobin पर काम करें। बाकी वैल्यू");
  });

  test("Hindi readings keep printed units with spaces", () => {
    expect(localizeSharedText("Erythrocyte sedimentation rate is 22 mm/1st hr.")).toBe(
      "Erythrocyte sedimentation rate का नतीजा 22 mm/1st hr है।",
    );
  });

  test("the spellings apply only to their own marker", () => {
    expect(
      results(
        { rawName: "Albumin", value: 4, unit: "gm%" },
        { rawName: "Total protein", value: 7, unit: "gm%" },
        { rawName: "Hemoglobin", value: 14, unit: "mm/h" },
      ),
    ).toMatchObject([
      { unit: "gm%", status: "unknown" },
      { unit: "gm%", status: "unknown" },
      { unit: "mm/h", status: "unknown" },
    ]);
  });

  test.each([
    ["Hemoglobin", 14, "g/dL", 8, "gm%"],
    ["ESR", 8, "mm/hr", 90, "mm/1st hr"],
  ] as const)(
    "%s counts the printed repeat as unchecked in either order",
    (rawName, value, unit, other, spelling) => {
      const primary = { rawName, value, unit };
      const printed = { rawName, value: other, unit: spelling };
      for (const values of [
        [primary, printed],
        [printed, primary],
      ]) {
        const { markers, verdict } = runEngine({ profile, values });
        expect(markers).toMatchObject([{ value, unit, status: "optimal" }]);
        expect(verdict).toContain("Markers that we could not check: 1.");
      }
    },
  );

  test("a low g/dL reading stays primary in either order", () => {
    const printed = { rawName: "Hemoglobin", value: 14, unit: "gm%", labLow: 13, labHigh: 17 };
    const low = { ...printed, value: 8, unit: "g/dL" };
    for (const rows of [
      [printed, low],
      [low, printed],
    ]) {
      expect(results(...rows)).toMatchObject([{ value: 8, status: "risk" }]);
    }
  });

  test("a flagged lab-only baseline retains bounds without displaying optimal", () => {
    const row = { rawName: "Hb", value: 14, unit: "gm%", labLow: 13, labHigh: 17 };
    const read = (panel: string) =>
      runEngine({
        profile: { ...profile, sex: "other" },
        values: [{ ...row, panel, flag: "high" }],
      }).markers[0];
    expect(read("Blood")).toMatchObject({
      status: "unknown",
      calibrated: { optimalLow: 13, optimalHigh: 17, source: "lab" },
    });
    expect(read("Pleural Fluid")).toMatchObject({ status: "unknown", calibrated: null });
  });

  test("an identical clean printed repeat leaves the primary blood reading checked", () => {
    const hb = { rawName: "Hb", value: 14, unit: "gm%", labLow: 13, labHigh: 17 };
    const { markers, verdict } = runEngine({ profile, values: [hb, hb] });
    expect(markers).toMatchObject([{ value: 14, status: "optimal" }]);
    expect(verdict).toContain("Markers that we could not check: 1.");
    expect(results(hb, { ...hb, panel: "Pleural Fluid" })).toMatchObject([{ status: "unknown" }]);
  });

  test("flagged hemoglobin keeps a moved white cell count unchecked", () => {
    const rows = results(
      { rawName: "Hemoglobin", value: 8, unit: "gm%", labLow: 13, labHigh: 17 },
      { rawName: "Neutrophils", value: 4500, unit: "/cumm", labLow: 2000, labHigh: 7000 },
    );
    expect(rows).toMatchObject([
      { markerKey: "hemoglobin", status: "risk" },
      { markerKey: "neutrophils_abs", status: "unknown" },
    ]);
  });
});

describe("international units", () => {
  test.each([
    ["Glucose fasting", 5.5, "mmol/L", 99, 0],
    ["Glucose fasting", 0.99, "g/L", 99, 0],
    ["Total cholesterol", 5.2, "mmol/L", 201, 0],
    ["Total cholesterol", 2.01, "g/L", 201, 0],
    ["Triglycerides", 1.5, "g/L", 150, 0],
    ["Creatinine", 88.4, "umol/L", 1, 1],
    ["Creatinine", 10, "mg/L", 1, 1],
    ["BUN", 5, "mmol/L", 14, 0],
    ["Urea", 5, "mmol/L", 30, 0],
    ["Urea", 0.3, "g/L", 30, 0],
    ["Uric acid", 357, "µmol/L", 6, 1],
    ["Uric acid", 0.36, "mmol/L", 6, 1],
    ["Uric acid", 60, "mg/L", 6, 1],
    ["Bilirubin", 17.1, "umol/L", 1, 1],
    ["Bilirubin", 10, "mg/L", 1, 1],
    ["Calcium", 2.5, "mmol/L", 10, 1],
    ["Calcium", 100, "mg/L", 10, 1],
    ["Haemoglobin", 140, "g/L", 14, 1],
    ["Haemoglobin", 8.7, "mmol/L", 14, 1],
    ["TSH", 2.1, "mU/L", 2.1, 1],
    ["TSH", 2.1, "mIU/L", 2.1, 1],
    ["Free T4", 15, "pmol/L", 1.16, 1],
    ["Vitamin D", 75, "nmol/L", 30, 0],
    ["Vitamin B12", 300, "ng/L", 300, 0],
    ["Vitamin B12", 300, "pmol/L", 407, 0],
    ["Ferritin", 80, "ug/L", 80, 0],
    ["ALT", 0.5, "ukat/L", 30, 0],
    ["Iron", 18, "umol/L", 101, 0],
    ["HbA1c", 48, "mmol/mol", 6.5, 1],
    ["HbA1c", 53, "mmol/mol", 7, 1],
    ["HbA1c", 5.9, "% of total Hgb", 5.9, 1],
  ] as const)(
    "%s %d %s converts to %d in the canonical unit",
    (name, value, unit, expected, digits) => {
      expect(toCanonical(findMarker(name)!, value, unit)).toBeCloseTo(expected, digits);
    },
  );

  test("HbA1c converts only from mmol/mol and percent, never with a glucose factor", () => {
    const hba1c = findMarker("HbA1c")!;
    expect(hba1c.conversions.map((c) => c.from)).toEqual(["mmol/mol", "% of total Hgb"]);
    expect(toCanonical(hba1c, 48, "mmol/L")).toBeUndefined();
    expect(toCanonical(hba1c, 48, "mg/dL")).toBeUndefined();
  });

  test("an ambiguous unit stays unconverted", () => {
    expect(toCanonical(findMarker("Vitamin D")!, 50, "IU")).toBeUndefined();
    expect(toCanonical(findMarker("Creatinine")!, 1, "mmol/mol")).toBeUndefined();
  });

  test("no unit converts two ways on one marker", () => {
    for (const marker of markers) {
      const rules = new Map([[normaliseUnit(marker.unit), "1+0"]]);
      for (const { from, factor, offset } of marker.conversions) {
        const rule = `${factor}+${offset ?? 0}`;
        expect(rules.get(normaliseUnit(from)) ?? rule, `${marker.key} ${from}`).toBe(rule);
        rules.set(normaliseUnit(from), rule);
      }
    }
  });
});

describe("normaliseValues", () => {
  test.each([
    ["Insulin (PP)", "insulin_fasting"],
    ["Cortisol (PM)", "cortisol"],
  ])("%s stays unmapped even with the stored key %s", (rawName, markerKey) => {
    const result = normaliseValues([{ rawName, markerKey, value: 15 }]);
    expect(result.normalised).toEqual([]);
    expect(result.unmapped).toEqual([{ rawName, value: 15, unit: "" }]);
  });

  test("a name the catalog does not know is unmapped", () => {
    const { normalised, unmapped } = normaliseValues([{ rawName: "Mystery factor", value: 3 }]);
    expect(normalised).toEqual([]);
    expect(unmapped).toEqual([{ rawName: "Mystery factor", value: 3, unit: "" }]);
  });

  test("the first value for a marker wins", () => {
    const { normalised } = normaliseValues([
      { rawName: "FBS", value: 92, unit: "mg/dL" },
      { rawName: "Glucose Fasting", value: 120, unit: "mg/dL" },
    ]);
    expect(normalised.map((item) => item.value)).toEqual([92]);
  });

  test("lab range bounds convert with the value", () => {
    const { normalised } = normaliseValues([
      { rawName: "FBS", value: 5.2, unit: "mmol/L", labLow: 3.9, labHigh: 5.5 },
    ]);
    expect(normalised[0]?.labRange).toEqual({ low: 70, high: 99 });
  });
});

describe("misprinted units", () => {
  test("mg/Lt reads as mg/L", () => {
    expect(toCanonical(findMarker("hs crp")!, 0.78, "mg/Lt")).toBe(0.78);
  });

  test("a repeat in a unit the catalog converts replaces a first value it cannot convert", () => {
    const { normalised } = normaliseValues([
      { rawName: "TSH", value: 9.98, unit: "mIU/ml" },
      { rawName: "Glucose fasting", value: 92, unit: "mg/dL" },
      { rawName: "TSH", value: 9.98, unit: "uIU/mL" },
    ]);
    expect(normalised.map(({ entry, unit, canonical }) => [entry.key, unit, canonical])).toEqual([
      ["tsh", "µIU/mL", true],
      ["glucose_fasting", "mg/dL", true],
    ]);
  });

  test("a first value that converts stays first when the range is missing", () => {
    const { normalised } = normaliseValues([
      { rawName: "TSH", value: 5.41, unit: "µIU/mL" },
      { rawName: "TSH", value: 6, unit: "mIU/L" },
    ]);
    expect(normalised.map(({ value }) => value)).toEqual([5.41]);
  });
});
