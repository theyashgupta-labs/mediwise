import { describe, expect, test } from "vitest";
import { buildAttention, seriesOf } from "./attention.js";
import { findMarker, markers } from "./catalog/index.js";
import { buildEpisode, type EpisodeVisit } from "./episode.js";
import {
  assessReport,
  buildFindings,
  buildPatternTrends,
  buildSuggestions,
  type EngineValue,
  isPrintedCountUnit,
  localizeSharedText,
  localizeVerdict,
  runEngine,
  urgentLimit,
  urgentLimits,
} from "./index.js";
import {
  isUncheckedPrintedReading,
  labRangeUnitChanged,
  normaliseUnit,
  normaliseValues,
  toCanonical,
} from "./normalise.js";

test.each([
  ["hemoglobin", "gm%", true],
  ["esr", "mm/1st hr", true],
  ["wbc_count", "/cu.mm", false],
  ["glucose_fasting", "mg/dL", false],
] as const)("recognizes whether %s has unchecked printed readings", (markerKey, unit, expected) => {
  const row = { markerKey, unit, value: 14, status: null };
  expect(isUncheckedPrintedReading(row)).toBe(expected);
  expect(isUncheckedPrintedReading({ ...row, status: "unknown" })).toBe(expected);
  expect(isUncheckedPrintedReading({ ...row, value: null })).toBe(false);
  expect(isUncheckedPrintedReading({ ...row, status: "risk" })).toBe(false);
  expect(isUncheckedPrintedReading({ ...row, calibratedLow: 13 })).toBe(false);
  expect(isUncheckedPrintedReading({ ...row, calibratedHigh: 17 })).toBe(false);
});

const glucose = findMarker("glucose fasting")!;
const ratio = findMarker("tg hdl ratio")!;

test("printed count spellings match after folding case, spaces and superscripts", () => {
  for (const unit of ["/cu.mm", "Lakhs / Cu.mm", "cells/cu.mm", "X 10^3/µL", "×10³/µL"]) {
    expect(isPrintedCountUnit(unit)).toBe(true);
  }
  for (const unit of [null, undefined, "/cumm", "10^3/µL", "x1000/µL", "/cu.mm extra"]) {
    expect(isPrintedCountUnit(unit)).toBe(false);
  }
});

test("a multiplication sign before the power of ten keeps the lab range unit", () => {
  const printedValue = 6;
  const unit = "10^3/µL";
  expect(labRangeUnitChanged({ printedValue, printedUnit: "x10^3/µL", unit })).toBe(false);
  expect(labRangeUnitChanged({ printedValue, printedUnit: unit, unit: "×10^3/µL" })).toBe(false);
  expect(labRangeUnitChanged({ printedValue, printedUnit: "x10^6/µL", unit })).toBe(true);
});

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
      const nonUrgentHigh = rawName === "Hemoglobin" ? 18 : high;
      expect(results(clean, { ...clean, value: nonUrgentHigh })).toMatchObject([
        { value: normal, status: "unknown" },
      ]);
      if (rawName === "Hemoglobin") {
        expect(results(clean, { ...clean, value: high })).toMatchObject([
          { value: 20, status: "risk" },
        ]);
      }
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

describe("printed blood counts", () => {
  const profile = { ageYears: 35, sex: "male", ancestry: "unknown" } as const;
  const report = (...values: EngineValue[]) => runEngine({ profile, values });
  const count = {
    rawName: "Neutrophils",
    unit: "/cu.mm",
    value: 4200,
    labLow: 2000,
    labHigh: 7000,
  };
  const percent = { rawName: "Neutrophils", unit: "%", value: 60 };

  test("protein and albumin in gm% cannot supply globulin or an all-clear", () => {
    const output = report(
      { rawName: "Total protein", value: 7, unit: "gm%" },
      { rawName: "Albumin", value: 2.5, unit: "gm%" },
    );
    expect(output.markers).toMatchObject([
      { markerKey: "total_protein", status: "unknown" },
      { markerKey: "albumin", status: "unknown" },
    ]);
    expect(output.derived).toEqual([]);
    expect(output.verdict).not.toContain("Nothing needs to move first");
  });

  function history(...readings: (EngineValue | EngineValue[])[]) {
    return readings.map((reading, index): EpisodeVisit => {
      const { markers } = report(...(Array.isArray(reading) ? reading : [reading]));
      return {
        reportId: String(index),
        date: `2026-01-0${index + 1}`,
        studies: [],
        labName: null,
        markers: markers.map((result) => ({
          markerKey: result.markerKey,
          value: Number(result.value),
          valueText: null,
          unit: result.unit,
          status: result.status === "unknown" ? null : result.status,
          calibratedLow: result.calibrated?.optimalLow ?? null,
          calibratedHigh: result.calibrated?.optimalHigh ?? null,
        })),
      };
    });
  }

  const countUnits = (prefixes: string[], suffixes: string[]) =>
    prefixes.flatMap((prefix) => suffixes.map((suffix) => prefix + suffix));
  const cubicUnits = ["", "/cu.mm", "/cumm"];
  const otherCountUnits = [...cubicUnits, "/uL"];
  const unsupportedCounts = [
    {
      markerKey: "wbc_count",
      rawName: "WBC count",
      values: [6, 14, 11, 20, 12],
      units: [
        ...countUnits(["10^3", "x10^3", "x10³", "K"], cubicUnits),
        ...countUnits(["thou", "thousand", "thousands", "10*3"], otherCountUnits),
        "x1000/uL",
        "x10^3/mm3",
      ],
      multiplier: 1,
    },
    {
      markerKey: "wbc_count",
      rawName: "WBC count",
      values: [6, 14, 11, 20, 12],
      units: ["/mm3"],
      multiplier: 1000,
    },
    {
      markerKey: "wbc_count",
      rawName: "WBC count",
      values: [6, 14, 11, 20, 12],
      units: ["/cc"],
      multiplier: 1_000_000,
    },
    {
      markerKey: "rbc_count",
      rawName: "RBC count",
      values: [5, 6.5, 5.8, 7, 6],
      units: [
        ...countUnits(["10^6", "x10^6", "M", "million"], cubicUnits),
        ...countUnits(["millions", "10⁶"], otherCountUnits),
      ],
      multiplier: 1,
    },
    {
      markerKey: "platelet_count",
      rawName: "Platelet count",
      values: [250, 500, 430, 550, 450],
      units: [...countUnits(["lakh"], cubicUnits), ...countUnits(["lac", "lacs"], otherCountUnits)],
      multiplier: 0.01,
    },
  ] as const;

  test.each(
    unsupportedCounts.flatMap(({ units, ...row }) => units.map((unit) => ({ ...row, unit }))),
  )(
    "$rawName in $unit stays unchecked and preserves earlier warnings",
    ({ markerKey, rawName, values: [normal, high, watch, risk, labHigh], multiplier, unit }) => {
      const canonical = findMarker(rawName)!.unit;
      const checked = (value: number) => ({ rawName, unit: canonical, value });
      const raw = (value: number) => ({
        rawName,
        panel: "CBC",
        unit,
        value: value * multiplier,
        labHigh: labHigh * multiplier,
      });
      for (const reading of [raw(high), raw(normal)]) {
        const { markers, verdict } = report(reading);
        expect(markers).toMatchObject([
          { markerKey, unit, value: reading.value, status: "unknown", calibrated: null },
        ]);
        expect(verdict).toContain("could not check");
      }

      const visits = history(checked(normal), raw(high), checked(watch));
      expect(buildAttention(visits)).toMatchObject([
        { markerKey, status: "watch", direction: "worsening", previous: { value: normal } },
      ]);

      const [first, second] = history(checked(risk), raw(normal));
      const repeat = { ...second!, date: "2026-01-03", linked: false };
      expect(buildAttention([first!, repeat])).toMatchObject([{ markerKey, status: "risk" }]);
      const { findings, doctorQuestions } = buildFindings(first!, [], [], [repeat]);
      expect(findings).toMatchObject([
        { citedKeys: [markerKey], kind: "risk", severity: "risk", askDoctor: expect.any(String) },
      ]);
      expect(findings[0]?.settlement).toBeUndefined();
      expect(doctorQuestions).toContain(findings[0]?.askDoctor);
    },
  );

  test.each([
    ["Neutrophils", "neutrophils_abs"],
    ["WBC count", "wbc_count"],
  ])("a low %s count replaces the older optimal value in attention", (rawName, markerKey) => {
    const visits = history({ ...count, rawName, unit: "/cumm" }, { ...count, rawName, value: 900 });
    expect(seriesOf(visits).get(markerKey)?.at(-1)?.row).toMatchObject({
      value: 0.9,
      unit: "10^3/µL",
      status: "risk",
    });
    expect(buildAttention(visits)).toMatchObject([
      { markerKey, value: 0.9, direction: "worsening", previous: { value: 4.2 } },
    ]);
  });

  const spellings = [
    ["/cu.mm", "/cumm", 1000],
    ["cells/cu.mm", "cells/cumm", 1000],
    ["x10^3/µL", "10^3/µL", 1],
    ["× 10^9/L", "10^9/L", 1],
  ] as const;
  const redCells = [
    ["mill/cu.mm", "mill/cumm", 1],
    ["x10^6/µL", "10^6/µL", 1],
    ["×10^12/L", "10^12/L", 1],
  ] as const;
  const platelets = [...spellings, ["lakhs/cu.mm", "lakhs/cumm", 0.01]] as const;

  const otherPanels = [
    "Body fluid",
    "CSF",
    "Urine",
    "C S F",
    "BALF",
    "CAPD Effluent",
    "Bronchial Washings",
    "CBC with BALF",
    "Cell Count and Differential",
  ];

  for (const [rawName, normal, units] of [
    ["WBC count", 6, spellings],
    ["RBC count", 5, redCells],
    ["Platelet count", 250, platelets],
    ["Absolute neutrophil count", 4, spellings],
    ["Absolute lymphocyte count", 2, spellings],
    ["Absolute monocyte count", 0.6, spellings],
    ["Absolute eosinophil count", 0.3, spellings],
    ["Absolute basophil count", 0.05, spellings],
  ] as const) {
    for (const [unit, twin, scale] of units) {
      const row = { rawName, unit, value: normal * scale, panel: "Complete Blood Count (CBC)" };
      const clean = { ...row, labLow: 0, labHigh: row.value * 10 };
      test(`${rawName} in ${unit} stays unconverted under other headings`, () => {
        const markerKey = findMarker(rawName)!.key;
        for (const panel of otherPanels) {
          expect(report({ ...clean, markerKey, panel }).markers).toMatchObject([
            {
              markerKey,
              value: row.value,
              unit,
              labRange: { low: clean.labLow, high: clean.labHigh },
              status: "unknown",
            },
          ]);
        }
      });

      test(`${rawName} in ${unit} matches ${twin} for optimal and out-of-range warnings`, () => {
        expect(toCanonical(findMarker(rawName)!, 1, unit)).toBeUndefined();
        const labLow = /eosinophil|basophil/i.test(rawName) ? 0 : row.value / 2;
        for (const value of [0, row.value, clean.labHigh]) {
          const reading = { ...clean, value, labLow, labHigh: row.value * 2 };
          expect(report(reading).markers).toEqual(report({ ...reading, unit: twin }).markers);
        }
        expect(report(clean).markers[0]?.status).toBe("optimal");
      });

      test(`${rawName} in ${unit} needs a clean lab range and a catalog range`, () => {
        for (const reading of [
          row,
          { ...clean, flag: "high" as const },
          { ...clean, labHigh: row.value / 2 },
          { ...clean, labLow: clean.labHigh, labHigh: 0 },
          { ...clean, doubtfulRange: true },
        ]) {
          expect(report(reading).markers[0]?.status).toBe("unknown");
        }
        const child = runEngine({ profile: { ...profile, ageYears: 8 }, values: [clean] });
        expect(child.markers[0]?.status).toBe("unknown");
      });
    }
  }

  test.each([
    "COMPLETE BLOOD PICTURE",
    "Complete Blood Count (CBC) with ESR",
    "Department of Haematology",
  ])("a count under %s uses the absolute count range", (panel) => {
    expect(report({ ...count, panel }).markers).toMatchObject([
      { markerKey: "neutrophils_abs", value: 4.2, unit: "10^3/µL", status: "optimal" },
    ]);
  });

  test.each(otherPanels)("a count under %s keeps its percentage key", (panel) => {
    expect(report({ ...count, markerKey: "neutrophils_pct", panel }).markers).toMatchObject([
      { markerKey: "neutrophils_pct", unit: count.unit, value: count.value, status: "unknown" },
    ]);
  });

  test("a non-blood name overrides an accepted panel heading", () => {
    const row = { ...count, rawName: "CSF WBC", markerKey: "wbc_count", panel: "CBC" };
    expect(report(row).markers).toMatchObject([
      { value: count.value, unit: count.unit, status: "unknown" },
    ]);
  });

  test.each([
    ["RBC count", "/cu.mm"],
    ["WBC count", "lakhs/cu.mm"],
    ["Neutrophils", "x10^6/µL"],
  ])("%s cannot borrow %s from another marker", (rawName, unit) => {
    expect(report({ ...count, rawName, unit }).markers).toMatchObject([
      { unit, value: count.value, status: "unknown" },
    ]);
  });

  test.each([
    ["Absolute Eosinophil Count", "eosinophils_abs", 0.7, 0.02, 0.8],
    ["WBC", "wbc_count", 6.5, 4, 11],
    ["Neutrophils", "neutrophils_pct", 4.2, 2, 7],
  ] as const)(
    "%s keeps the raw count when the range looks scaled",
    (rawName, markerKey, value, labLow, labHigh) => {
      const unit = "/cu.mm";
      expect(report({ rawName, unit, value, labLow, labHigh }).markers).toMatchObject([
        { markerKey, value, unit, status: "unknown", labRange: { low: labLow, high: labHigh } },
      ]);
    },
  );

  test("a lone small lower bound prevents conversion even with an absolute count key", () => {
    const row = { ...count, markerKey: "neutrophils_abs", value: 4, labLow: 2, labHigh: undefined };
    expect(report(row).markers).toMatchObject([{ value: 4, unit: "/cu.mm", status: "unknown" }]);
  });

  const platelet = { rawName: "Platelets", unit: "lakhs/cu.mm", value: 2.5 };
  test.each([
    ["/cu.mm", 250, 150, 450],
    ["/cu.mm", 430000, 150000, 450000],
    ["/cu.mm", 430000, undefined, 430000],
    ["/cu.mm", 100000, 100000, undefined],
    ["lakhs/cu.mm", 4.3, 1.5, 4.5],
    ["x10^3/µL", 430, 150, 450],
  ] as const)(
    "platelets in %s stay raw when the lab includes %s but conversion would warn",
    (unit, value, labLow, labHigh) => {
      const row = { ...platelet, unit, value, labLow, labHigh };
      const output = report(row);
      expect(output.markers).toMatchObject([
        {
          markerKey: "platelet_count",
          value,
          unit,
          status: "unknown",
          calibrated: null,
          labRange: { low: labLow ?? null, high: labHigh ?? null },
        },
      ]);
      expect(output.verdict).toBe(report({ ...row, unit: "unlisted" }).verdict);
    },
  );

  test.each([
    [250000, 150000, 450000, "optimal"],
    [100000, 150000, 450000, "watch"],
    [99000, 150000, 450000, "risk"],
    [100000, undefined, undefined, "watch"],
    [100000, 450000, 150000, "watch"],
  ] as const)(
    "platelets at %s /cu.mm convert with bounds %s to %s",
    (value, labLow, labHigh, status) => {
      const row = { ...platelet, unit: "/cu.mm", value, labLow, labHigh };
      expect(report(row).markers).toMatchObject([{ value: value / 1000, unit: "10^3/µL", status }]);
    },
  );

  test("100000 platelets outside the lab range remain risk when no catalog range applies", () => {
    const row = { ...platelet, unit: "/cu.mm", value: 100000, labLow: 150000, labHigh: 450000 };
    const output = runEngine({ profile: { ...profile, ageYears: 8 }, values: [row] });
    expect(output.markers).toMatchObject([{ value: 100, unit: "10^3/µL", status: "risk" }]);
  });

  test("an in-range neutrophil warning keeps the name's key even after alias matching", () => {
    const held = { ...count, markerKey: "neutrophils_abs", value: 7500, labHigh: 8000 };
    const raw = { ...held, markerKey: undefined, unit: "unlisted" };
    const cases: EngineValue[][] = [[held], [held, percent], [percent, held]];
    for (const values of cases) {
      const { whiteCells, output } = assessReport({ profile, values });
      const baseline = assessReport({ profile, values: values.map((v) => (v === held ? raw : v)) });
      expect(whiteCells.get(values.indexOf(held))).toMatchObject({
        markerKey: "neutrophils_pct",
        value: 7500,
        unit: "/cu.mm",
        status: "unknown",
      });
      expect(output.verdict).toBe(baseline.output.verdict);
      expect(output.markers.map((m) => m.markerKey)).toEqual(["neutrophils_pct"]);
      if (values.includes(percent)) {
        const index = values.indexOf(percent);
        expect(whiteCells.get(index)).toEqual(baseline.whiteCells.get(index));
        expect(output.markers).toEqual(baseline.output.markers);
      }
    }
  });

  test("an in-range alarm keeps the supplied count key when the name has no alias", () => {
    const row = { ...count, rawName: "Lab item 17", markerKey: "wbc_count", value: 2500 };
    expect(report(row).markers).toMatchObject([
      { markerKey: "wbc_count", value: 2500, unit: "/cu.mm", status: "unknown" },
    ]);
  });

  const neutrophils = { ...count, labHigh: 8000 };
  const heldCount = { ...neutrophils, value: 7500 };
  const lymphocytes = {
    rawName: "Lymphocytes",
    unit: "x10^3/µL",
    value: 2,
    labLow: 1,
    labHigh: 4,
  };
  const ordinaryPlatelets = {
    rawName: "Platelets",
    unit: "/cumm",
    value: 250000,
    labLow: 150000,
    labHigh: 450000,
  };
  test.each([
    ["neutrophils_abs", neutrophils, heldCount],
    [
      "neutrophils_abs",
      { ...neutrophils, rawName: "Absolute Neutrophil Count" },
      { ...heldCount, flag: "high" },
    ],
    ["lymphocytes_abs", lymphocytes, { ...lymphocytes, value: 3.5 }],
    ["neutrophils_abs", { ...neutrophils, unit: "/cumm" }, heldCount],
    ["platelet_count", ordinaryPlatelets, { ...ordinaryPlatelets, unit: "/cu.mm", value: 430000 }],
  ] as const)(
    "%s loses only its optimal status beside a held count in either order (case %#)",
    (markerKey, clean, held) => {
      const [alone] = report(clean).markers;
      expect(alone).toMatchObject({ markerKey, status: "optimal" });
      for (const values of [
        [clean, held],
        [held, clean],
      ]) {
        const { output, whiteCells } = assessReport({ profile, values });
        const expected = { ...alone, status: "unknown" };
        expect(output.markers.find((row) => row.markerKey === markerKey)).toEqual(expected);
        if (markerKey !== "platelet_count") {
          expect(whiteCells.get(values.indexOf(clean))).toEqual(expected);
        }
        for (const row of [...output.markers, ...whiteCells.values()]) {
          if (row.markerKey === markerKey) expect(row.status).not.toBe("optimal");
        }
        expect(output.verdict).toBe(
          "We could not check any marker on this report against a calibrated range.",
        );
      }
    },
  );

  test("a held count also withdraws optimal from an ordinary repeat of the same cell", () => {
    const ordinary = { ...neutrophils, unit: "/cumm" };
    const values = [ordinary, heldCount, { ...ordinary, value: 5000 }];
    const { whiteCells } = assessReport({ profile, values });
    expect(whiteCells.get(2)).toMatchObject({
      markerKey: "neutrophils_abs",
      value: 5,
      status: "unknown",
      calibrated: { optimalLow: 2, optimalHigh: 7 },
    });
  });

  const ranged = { ...platelet, labLow: 1.5, labHigh: 4.1 };
  const first = { ...ranged, value: 0.5, unit: "lakhs/cumm" };
  const last = { ...ranged, value: 1.2, unit: "lakhs/cumm" };
  test.each([
    { guard: "flag", rows: [{ ...ranged, flag: "high" as const }] },
    { guard: "missing range", rows: [platelet] },
    { guard: "reversed range", rows: [{ ...platelet, labLow: 4.1, labHigh: 1.5 }] },
    { guard: "repeat", rows: [ranged, ranged] },
  ])("a platelet count with a $guard remains the baseline for worsening", ({ rows }) => {
    const visits = history(first, rows, last);
    expect(seriesOf(visits).get("platelet_count")?.[1]).toMatchObject({
      flagged: true,
      row: { value: 250 },
    });
    expect(buildAttention(visits)).toMatchObject([
      { unit: "10^3/µL", direction: "worsening", previous: { value: 250 } },
    ]);
    expect(buildEpisode(visits.slice(1)).repeated).toMatchObject([
      {
        unit: "10^3/µL",
        direction: "worsening",
        points: [{ value: 250, status: null }, { value: 120 }],
      },
    ]);
  });

  test("an unchecked latest platelet count keeps the warning and stays unscored", () => {
    const pattern = [
      { rawName: "Hemoglobin", value: 11, unit: "g/dL" },
      { rawName: "Ferritin", value: 12, unit: "ng/mL" },
      { rawName: "MCV", value: 75, unit: "fL" },
    ];
    const visits = history([first, ...pattern], [platelet, ...pattern]);
    expect(visits[1]!.markers[0]).toMatchObject({ status: null, calibratedLow: 150 });
    const warning = buildAttention(visits).find(
      (item) => item.kind === "marker" && item.markerKey === "platelet_count",
    );
    expect(warning).toMatchObject({ value: 50, status: "risk" });
    const trends = buildPatternTrends(visits);
    expect(trends.find(({ key }) => key === "iron_deficiency_anaemia")?.change).toBe("stable");
    expect(trends.some(({ change }) => change === "cleared")).toBe(false);
    const episode = buildEpisode(visits).repeated.find((row) => row.markerKey === "platelet_count");
    expect(episode?.points.at(-1)).toMatchObject({ value: 250, status: null });
  });

  test("the percentage and the converted absolute count keep separate readings", () => {
    for (const values of [
      [percent, count],
      [count, percent],
    ]) {
      const { whiteCells } = assessReport({ profile, values });
      expect(whiteCells.get(values.indexOf(percent))).toMatchObject({
        markerKey: "neutrophils_pct",
        value: 60,
        status: "optimal",
      });
      expect(whiteCells.get(values.indexOf(count))).toMatchObject({
        markerKey: "neutrophils_abs",
        value: 4.2,
        labRange: { low: 2, high: 7 },
        status: "optimal",
      });
    }
  });

  test("a qualified printed count keeps a second moved count unchecked", () => {
    const qualified = {
      ...count,
      rawName: "Absolute lymphocyte count (Reactive)",
      markerKey: "lymphocytes_abs",
      value: 2500,
    };
    expect(report(qualified, count).markers[1]).toMatchObject({
      markerKey: "neutrophils_abs",
      status: "unknown",
    });
  });

  test.each([undefined, "low"] as const)(
    "a printed count with flag %s stays unchecked beside an ordinary count in either order",
    (flag) => {
      const printed = { ...count, value: 3000, flag };
      const ordinary = { ...count, unit: "/cumm" };
      for (const values of [
        [ordinary, printed],
        [printed, ordinary],
      ]) {
        const { output, whiteCells } = assessReport({ profile, values });
        expect(output.markers).toMatchObject([
          { markerKey: "neutrophils_abs", value: 4.2, status: flag ? "unknown" : "optimal" },
        ]);
        expect(whiteCells.get(values.indexOf(printed))).toMatchObject({
          value: 3,
          status: "unknown",
        });
        expect(output.verdict).not.toContain("Nothing needs to move first");
      }
    },
  );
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

test("a printed flag stays separate from an out-of-range value even for an unmapped row", () => {
  const { normalised, doubtfulUnmapped, flaggedUnmapped } = normaliseValues([
    { rawName: "Fasting glucose", value: 90, unit: "mg/dL", flag: "high" },
    { rawName: "Made-up test", value: 5, flag: "abnormal" },
  ]);
  expect(normalised).toMatchObject([{ flagged: true, flag: "high", doubtfulRange: false }]);
  expect(doubtfulUnmapped).toBe(false);
  expect(flaggedUnmapped).toBe(true);
});

test("the converted repeat keeps its original index across unmapped rows", () => {
  const { normalised, repeats } = normaliseValues([
    { rawName: "Hemoglobin", value: 14, unit: "cups" },
    { rawName: "Mystery factor", value: 3 },
    { rawName: "Hb", value: 50, unit: "g/L" },
  ]);
  expect(normalised).toMatchObject([{ index: 2, value: 5 }]);
  expect(repeats).toMatchObject([{ index: 0, value: 14 }]);
});
