import { describe, expect, test } from "vitest";
import { findMarker, markers } from "./catalog/index.js";
import { assessReport, runEngine } from "./index.js";
import {
  fitUnit,
  normaliseUnit,
  normaliseValues,
  toCanonical,
  toCanonicalPrinted,
} from "./normalise.js";

const glucose = findMarker("glucose fasting")!;
const ratio = findMarker("tg hdl ratio")!;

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

describe("printed units", () => {
  const profile = { ageYears: 35, sex: "male", ancestry: "unknown" } as const;
  const counts = [
    [3500, "watch"],
    [6500, "optimal"],
    [14000, "risk"],
  ] as const;
  const wbc = [
    [3.5, "watch"],
    [6.5, "optimal"],
    [14, "risk"],
  ] as const;
  const platelets = [
    [1.2, "watch"],
    [2.5, "optimal"],
    [5, "risk"],
  ] as const;
  const rbc = [
    [4.2, "watch"],
    [5, "optimal"],
    [6.3, "risk"],
  ] as const;
  const hemoglobin = [
    [12, "watch"],
    [14, "optimal"],
    [19, "risk"],
  ] as const;
  const esr = [
    [1, "optimal"],
    [10, "optimal"],
    [35, "risk"],
  ] as const;

  test.each([
    ["WBC", "/cu.mm", "/cumm", counts],
    ["WBC", "cells/cu.mm", "cells/cumm", counts],
    ["WBC", "x10^3/µL", "10^3/µL", wbc],
    ["WBC", "x10³/µL", "10^3/µL", wbc],
    ["WBC", "×10^3/µL", "10^3/µL", wbc],
    ["WBC", "x 10^3/uL", "10^3/µL", wbc],
    ["WBC", "x10^9/L", "10^9/L", wbc],
    ["Platelet count", "lakhs/cu.mm", "lakhs/cumm", platelets],
    ["RBC count", "mill/cu.mm", "mill/cumm", rbc],
    ["RBC count", "x10^6/µL", "10^6/µL", rbc],
    ["RBC count", "x10^12/L", "10^12/L", rbc],
    ["Hemoglobin", "gm%", "g/dL", hemoglobin],
    ["Hemoglobin", "g%", "g/dL", hemoglobin],
    ["Hemoglobin", "gms%", "g/dL", hemoglobin],
    ["ESR", "mm/1st hr", "mm/hr", esr],
    ["ESR", "mm/h", "mm/hr", esr],
    ["ESR", "mm/1st hour", "mm/hr", esr],
    ["ESR", "mm/hour", "mm/hr", esr],
  ] as const)("%s in %s gives the same value and status as %s", (rawName, unit, twin, cases) => {
    const entry = findMarker(rawName)!;
    for (const [value, expected] of cases) {
      const status = (unit: string) =>
        runEngine({
          profile,
          values: [{ rawName, value, unit, labLow: value / 2, labHigh: value * 2 }],
        }).markers[0]?.status;
      expect(toCanonical(entry, value, unit)).toBeUndefined();
      expect(toCanonicalPrinted(entry, value, unit)).toBe(toCanonical(entry, value, twin));
      expect(status(twin)).toBe(expected);
      expect(status(unit)).toBe(expected);
    }
  });

  describe.each([
    ["WBC", "/cu.mm", 6500, 4000, 6000, 7000, 10000],
    ["WBC", "x10^3/µL", 6.5, 4, 6, 7, 10],
    ["Platelet count", "lakhs/cu.mm", 2.5, 1.5, 2.4, 2.6, 4],
    ["Hemoglobin", "gm%", 14, 12, 13.5, 14.5, 17],
    ["Hemoglobin", "g%", 14, 12, 13.5, 14.5, 17],
    ["ESR", "mm/1st hr", 10, 0, 8, 12, 20],
    ["ESR", "mm/h", 10, 0, 8, 12, 20],
  ] as const)("%s in %s", (rawName, unit, value, low, lowerHigh, higherLow, high) => {
    test.each([
      ["below", higherLow, high],
      ["above", low, lowerHigh],
    ] as const)("a value %s the printed range prevents an all-clear", (_, labLow, labHigh) => {
      const { markers, verdict } = runEngine({
        profile,
        values: [{ rawName, unit, value, labLow, labHigh }],
      });
      expect(markers).toHaveLength(1);
      expect.soft(markers[0]!.status).not.toBe("optimal");
      expect(verdict).not.toContain("Nothing needs to move first.");
    });

    test("the same value inside the printed range stays optimal", () => {
      const { markers } = runEngine({
        profile,
        values: [{ rawName, unit, value, labLow: low, labHigh: high }],
      });
      expect(markers[0]?.status).toBe("optimal");
    });
  });

  test.each([
    ["Bronchoalveolar lavage", "WBC", 14000, "cells/cu.mm"],
    ["Ascitic Fluid Analysis", "WBC", 6500, "/cu.mm"],
    ["CSF Examination", "WBC", 6.5, "x10^3/µL"],
    ["CSF Examination", "RBC", 5, "mill/cu.mm"],
    ["Pleural Fluid", "Platelet count", 2.5, "lakhs/cu.mm"],
    ["Urine Routine", "WBC", 6500, "/cu.mm"],
    ["Urine Routine", "RBC", 5, "mill/cu.mm"],
    ["Urine Routine", "Platelet count", 2.5, "lakhs/cu.mm"],
  ] as const)("%s keeps %s as printed without a blood status", (panel, rawName, value, unit) => {
    const { markers, unmapped } = runEngine({
      profile,
      values: [{ panel, rawName, value, unit }],
    });
    if (panel === "Urine Routine" && rawName === "Platelet count") {
      expect(markers).toEqual([]);
      expect(unmapped).toEqual([{ rawName, value, unit }]);
    } else {
      expect(markers).toMatchObject([{ status: "unknown", value, unit }]);
    }
  });

  test.each([
    ["WBC", 6500, "/cu.mm", "wbc_count", 6.5, "10^3/µL"],
    ["WBC", 6.5, "x10^3/µL", "wbc_count", 6.5, "10^3/µL"],
    ["RBC", 5, "mill/cu.mm", "rbc_count", 5, "10^6/µL"],
    ["Platelet count", 2.5, "lakhs/cu.mm", "platelet_count", 250, "10^3/µL"],
  ] as const)(
    "%s at %d %s gets a blood status in a complete blood count",
    (rawName, value, unit, markerKey, expected, canonicalUnit) => {
      const { markers } = runEngine({
        profile,
        values: [
          {
            panel: "Complete Blood Count",
            rawName,
            value,
            unit,
            labLow: value / 2,
            labHigh: value * 2,
          },
        ],
      });
      expect(markers).toMatchObject([
        { markerKey, value: expected, unit: canonicalUnit, status: "optimal" },
      ]);
    },
  );

  test.each([
    ["no printed range", 35, {}],
    ["a reversed range", 35, { labLow: 16, labHigh: 12 }],
    ["only a lab range for a child", 4, { labLow: 12, labHigh: 16 }],
    ["a doubtful range", 35, { labLow: 12, labHigh: 16, doubtfulRange: true }],
  ] as const)("hemoglobin in gm% stays unchecked with %s", (_, ageYears, range) => {
    const { markers, verdict } = runEngine({
      profile: { ...profile, ageYears },
      values: [{ rawName: "Hemoglobin", value: 14, unit: "gm%", ...range }],
    });
    expect(markers).toMatchObject([
      { value: 14, unit: "g/dL", status: "unknown", calibrated: null, deviation: 0 },
    ]);
    expect(verdict).not.toContain("Nothing needs to move first.");
  });

  test.each([
    [12, "watch"],
    [10, "risk"],
  ] as const)(
    "hemoglobin of %d keeps its %s status with or without a low flag",
    (value, status) => {
      for (const range of [{}, { labLow: 13, labHigh: 16 }]) {
        const { markers } = runEngine({
          profile,
          values: [{ rawName: "Hemoglobin", value, unit: "gm%", ...range }],
        });
        expect(markers[0]?.status).toBe(status);
      }
    },
  );

  test("a specimen in the printed name prevents conversion even with a stored blood key", () => {
    const { markers } = runEngine({
      profile,
      values: [{ markerKey: "wbc_count", rawName: "CSF WBC", value: 14000, unit: "/cu.mm" }],
    });
    expect(markers).toMatchObject([{ value: 14000, unit: "/cu.mm", status: "unknown" }]);
  });

  test("a single printed upper bound can confirm an optimal ESR", () => {
    const { markers } = runEngine({
      profile,
      values: [{ rawName: "ESR", value: 10, unit: "mm/h", labHigh: 15 }],
    });
    expect(markers[0]?.status).toBe("optimal");
  });

  test("a WBC count in /cumm stays optimal without a printed range", () => {
    const { markers } = runEngine({
      profile,
      values: [{ rawName: "WBC", value: 6500, unit: "/cumm" }],
    });
    expect(markers).toMatchObject([{ value: 6.5, unit: "10^3/µL", status: "optimal" }]);
  });

  test("a guarded count keeps the converted value, unit and range", () => {
    const { markers } = runEngine({
      profile,
      values: [{ rawName: "WBC", value: 6500, unit: "/cu.mm", labLow: 7000, labHigh: 9000 }],
    });
    expect(markers).toEqual([
      {
        markerKey: "wbc_count",
        value: 6.5,
        unit: "10^3/µL",
        labRange: { low: 7, high: 9 },
        status: "unknown",
        calibrated: null,
        deviation: 0,
      },
    ]);
  });

  test("guarded protein readings cannot supply globulin or the albumin to globulin ratio", () => {
    const { markers, derived } = runEngine({
      profile,
      values: [
        { rawName: "Total Protein", value: 6.8, unit: "gm%", labLow: 7, labHigh: 8.3 },
        { rawName: "Albumin", value: 3.8, unit: "gm%", labLow: 4, labHigh: 5 },
      ],
    });
    expect(markers).toMatchObject([
      { markerKey: "total_protein", status: "unknown", unit: "g/dL" },
      { markerKey: "albumin", status: "unknown", unit: "g/dL" },
    ]);
    expect(derived).toEqual([]);
  });

  const range = { labLow: 13, labHigh: 17 };
  test.each([
    [15, range, 10, "g/dL", 10, "g/dL", "risk"],
    [15, {}, 10, "g/dL", 10, "g/dL", "risk"],
    [15, range, 10, "gm%", 15, "g/dL", "unknown"],
    [10, {}, 15, "g/dL", 15, "g/dL", "optimal"],
  ] as const)(
    "hemoglobin at %d with range %j followed by %d %s keeps the primary reading and warning",
    (first, bounds, second, secondUnit, value, unit, status) => {
      const rawName = "Hemoglobin";
      const { markers, verdict } = runEngine({
        profile,
        values: [
          { rawName, value: first, unit: "gm%", ...bounds },
          { rawName, value: second, unit: secondUnit, ...bounds },
        ],
      });
      expect(markers).toMatchObject([{ value, unit, status }]);
      expect(verdict).not.toContain("Nothing needs to move first.");
      if (status === "optimal") expect(verdict).toContain("Ask your doctor about each other value");
    },
  );

  test.each(["repeat", "measurement"])("an unchecked %s blocks an optimal WBC count", (kind) => {
    const first = { rawName: "WBC", value: 6500, unit: "/cu.mm", labLow: 4000, labHigh: 10000 };
    const other = { rawName: "WBC", value: 7, unit: "unlisted" };
    const { markers } = runEngine({
      profile,
      values: kind === "repeat" ? [first, other] : [first],
      measurements: kind === "measurement" ? [other] : [],
    });
    expect(markers).toMatchObject([
      { value: 6.5, unit: "10^3/µL", status: "unknown", labRange: { low: 4, high: 10 } },
    ]);
  });

  test("an added spelling in a blood count cannot displace an earlier fluid reading", () => {
    const { markers } = runEngine({
      profile,
      values: [
        { rawName: "WBC", panel: "Pleural Fluid", value: 14000, unit: "/cu.mm" },
        {
          rawName: "WBC",
          panel: "Complete Blood Count",
          value: 6500,
          unit: "/cu.mm",
          labLow: 4000,
          labHigh: 10000,
        },
      ],
    });
    expect(markers).toMatchObject([{ value: 14000, unit: "/cu.mm", status: "unknown" }]);
  });

  test.each([
    ["C S F", false],
    ["Bronchial Washings", false],
    ["Thoracocentesis", false],
    ["CAPD Effluent", false],
    ["Cytology", false],
    ["Clinical Pathology", false],
    ["Microscopic Examination", false],
    ["Haematology", true],
    ["CBC", true],
    ["Complete Blood Count", true],
    [undefined, true],
  ] as const)("a WBC count under %s converts only for a blood sample", (panel, converts) => {
    const { markers } = runEngine({
      profile,
      values: [
        { panel, rawName: "WBC", value: 6500, unit: "/cu.mm", labLow: 4000, labHigh: 10000 },
      ],
    });
    expect(markers).toMatchObject([
      converts
        ? { value: 6.5, unit: "10^3/µL", status: "optimal" }
        : { value: 6500, unit: "/cu.mm", status: "unknown" },
    ]);
  });

  const neutrophils = { panel: "CBC", rawName: "Neutrophils", unit: "/cu.mm" };
  const count = { ...neutrophils, value: 4000, unit: "/cumm", labLow: 2000, labHigh: 7000 };
  const absolute = { ...count, rawName: "Absolute Neutrophil Count", unit: "/cu.mm" };
  const protein = { rawName: "Total protein", value: 7, unit: "gm%", labLow: 6, labHigh: 8.3 };
  const albumin = { rawName: "Albumin", value: 4.2, unit: "g/dL", labLow: 3.5, labHigh: 5 };
  const esrRow = { rawName: "ESR", unit: "mm/1st hr", labLow: 0, labHigh: 10 };
  const low = { ...neutrophils, value: 900 };
  const lowAlbumin = { rawName: "Albumin", value: 2.5, unit: "gm%" };

  test.each([
    {
      name: "confirmed count",
      values: [{ ...count, unit: "/cu.mm" }],
      expected: [["neutrophils_abs", 4, "10^3/µL", "optimal"]],
    },
    {
      name: "missing count range",
      values: [low, count],
      expected: [
        ["neutrophils_pct", 900, "/cu.mm", "unknown"],
        ["neutrophils_abs", 4, "10^3/µL", "unknown"],
      ],
    },
    {
      name: "hidden low repeat",
      values: [{ ...low, labLow: 800, labHigh: 7000 }, count],
      expected: [
        ["neutrophils_abs", 0.9, "10^3/µL", "risk"],
        ["neutrophils_abs", 4, "10^3/µL", "unknown"],
      ],
    },
    {
      name: "flagged count",
      values: [
        { ...neutrophils, value: 2100, labLow: 2500, labHigh: 7000 },
        { ...absolute, value: 4200 },
      ],
      expected: [
        ["neutrophils_pct", 2100, "/cu.mm", "unknown"],
        ["neutrophils_abs", 4.2, "10^3/µL", "unknown"],
      ],
    },
    {
      name: "optimal repeat after risk",
      values: [{ ...absolute, value: 900 }, absolute],
      expected: [
        ["neutrophils_abs", 0.9, "10^3/µL", "risk"],
        ["neutrophils_abs", 4, "10^3/µL", "unknown"],
      ],
    },
    {
      name: "protein and repeated albumin",
      values: [protein, lowAlbumin, albumin],
      expected: [
        ["total_protein", 7, "g/dL", "optimal"],
        ["albumin", 4.2, "g/dL", "optimal"],
      ],
    },
    {
      name: "only the albumin repeat uses a printed spelling",
      values: [{ ...protein, unit: "g/dL" }, lowAlbumin, albumin],
      expected: [
        ["total_protein", 7, "g/dL", "optimal"],
        ["albumin", 4.2, "g/dL", "optimal"],
      ],
    },
    {
      name: "unconfirmed count and percentage",
      values: [
        { ...neutrophils, value: 4500 },
        {
          panel: "CBC",
          rawName: "Neutrophil Count",
          value: 55,
          unit: "%",
          labLow: 40,
          labHigh: 75,
        },
      ],
      expected: [
        ["neutrophils_pct", 4500, "/cu.mm", "unknown"],
        ["neutrophils_pct", 55, "%", "unknown"],
      ],
    },
    ...["C S F Differential Count", "BALF Differential Count", "CAPD Effluent TLC/DLC"].map(
      (panel) => ({
        name: panel,
        values: [{ panel, rawName: "WBC", value: 3, unit: "/cu.mm" }],
        expected: [["wbc_count", 3, "/cu.mm", "unknown"]],
      }),
    ),
    ...["C S F", "C. S. F.", "BALF", "Washings", "Effluent", "CAPD"].map((sample) => ({
      name: sample,
      values: [{ markerKey: "wbc_count", rawName: `${sample} WBC`, value: 3, unit: "/cu.mm" }],
      expected: [["wbc_count", 3, "/cu.mm", "unknown"]],
    })),
    {
      name: "high ESR",
      values: [{ ...esrRow, value: 22 }],
      expected: [["esr", 22, "mm/hr", "watch"]],
    },
    {
      name: "lab-flagged ESR",
      values: [{ ...esrRow, value: 12 }],
      expected: [["esr", 12, "mm/hr", "unknown"]],
    },
  ])("$name keeps only supported statuses and calculations", ({ values, expected }) => {
    const { output, whiteCells } = assessReport({ profile, values });
    const stored = whiteCells.size ? values.map((_, i) => whiteCells.get(i)!) : output.markers;
    const readings = stored.map(({ markerKey, value, unit, status }) => [
      markerKey,
      value,
      unit,
      status,
    ]);
    expect(readings).toEqual(expected);
    const { rawName, unit } = values[0]!;
    if (rawName === "Neutrophils") {
      expect(fitUnit(findMarker(rawName)!, rawName, unit, "CBC").key).toBe("neutrophils_pct");
    }
    if (rawName === "Total protein") expect(output.verdict).toContain("Ask your doctor");
    if (expected.every(([, , , status]) => status === "optimal" || status === "unknown")) {
      expect(output.moveFirst).toEqual([]);
    }
    expect(output.derived).toEqual([]);
  });

  test.each([
    ["Glucose fasting", "mg%"],
    ["Hemoglobin", "mg%"],
    ["Hematocrit", "g%"],
    ["ESR", "mm/min"],
    ["ESR", "mm/2nd hr"],
    ["RBC count", "x10^3/µL"],
    ["Hemoglobin", "x10^3"],
    ["WBC", "x10^3/mL"],
    ["WBC", "x10^12/L"],
    ["WBC", "cu.mm"],
    ["WBC", "cells/cuXmm"],
  ])("%s does not convert %s", (name, unit) => {
    expect(toCanonical(findMarker(name)!, 5, unit)).toBeUndefined();
    expect(toCanonicalPrinted(findMarker(name)!, 5, unit)).toBeUndefined();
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
