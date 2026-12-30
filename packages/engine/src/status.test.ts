import { describe, expect, test } from "vitest";
import { findMarker } from "./catalog/index.js";
import { buildAttention, runEngine, type AttentionVisit } from "./index.js";
import { normaliseValues } from "./normalise.js";
import {
  assess,
  deviation,
  matchRange,
  rowTrendDirection,
  selectRange,
  showExtraWhiteCell,
  trendDirection,
} from "./status.js";
import type { CalibratedRange, EngineProfile, MarkerStatus } from "./types.js";

const adult: EngineProfile = { ageYears: 40, sex: "male", ancestry: "european" };
const southAsian: EngineProfile = { ...adult, ancestry: "south_asian" };
const ldl = findMarker("ldl cholesterol")!;

function status(rawName: string, value: number, profile = adult, labRange?: CalibratedRange) {
  const entry = findMarker(rawName)!;
  const range = labRange && { low: labRange.optimalLow, high: labRange.optimalHigh };
  return assess(
    { entry, value, unit: entry.unit, canonical: true, ...(range && { labRange: range }) },
    profile,
  ).result;
}

test("only status determines whether to show an extra white cell with reversed bounds", () => {
  const row = { markerKey: "neutrophils_pct", value: 55, labRangeLow: 70, labRangeHigh: 40 };
  expect(showExtraWhiteCell({ ...row, status: "optimal" })).toBe(false);
  expect(showExtraWhiteCell({ ...row, status: "watch" })).toBe(true);
  expect(showExtraWhiteCell({ ...row, status: "risk" })).toBe(true);
  expect(showExtraWhiteCell({ ...row, status: null })).toBe(true);
});

test("a reversed lab range preserves a text rule's watch status", () => {
  const reading = { rawName: "Anti Hbs Titre", value: "<2.0" };
  // Exercise the text rule without a catalog range taking precedence.
  const entry = { ...findMarker(reading.rawName)!, ranges: [] };
  const baseline = normaliseValues([reading]).normalised[0]!;
  const reversed = normaliseValues([{ ...reading, labLow: 30, labHigh: 13 }]).normalised[0]!;
  const expected = assess({ ...baseline, entry }, adult).result.status;
  expect(expected).toBe("watch");
  expect(assess({ ...reversed, entry }, adult)).toMatchObject({
    unreadableLabRange: true,
    result: { status: expected },
  });
});

describe("selectRange", () => {
  test("an ancestry range wins over the general range", () => {
    expect(selectRange(ldl, southAsian)?.ancestry).toBe("south_asian");
    expect(selectRange(ldl, adult)?.ancestry).toBeUndefined();
  });

  test("a child gets no adult range", () => {
    expect(selectRange(ldl, { ...adult, ageYears: 10 })).toBeUndefined();
  });
});

describe("matchRange", () => {
  const row = (value: number, status: MarkerStatus) => ({
    value,
    status,
    optimal: [null, 99] as [null, number],
  });

  test("a stored row finds the range with the same band, the profile's ancestry first", () => {
    expect(matchRange(ldl, southAsian, row(90, "optimal"))?.watch).toEqual([null, 129]);
    expect(matchRange(ldl, adult, row(90, "optimal"))?.watch).toEqual([null, 159]);
  });

  test("a range that contradicts the stored status is skipped after a profile change", () => {
    expect(matchRange(ldl, southAsian, row(140, "watch"))?.watch).toEqual([null, 159]);
  });

  test("a band from the lab range matches no catalog range", () => {
    expect(
      matchRange(ldl, adult, { value: 90, status: "optimal", optimal: [0, 130] }),
    ).toBeUndefined();
  });
});

describe("assess", () => {
  test("optimal, watch and risk follow the calibrated bands", () => {
    expect(status("ldl", 90).status).toBe("optimal");
    expect(status("ldl", 140).status).toBe("watch");
    expect(status("ldl", 140, southAsian).status).toBe("risk");
  });

  test("a value outside its printed range loses only an optimal assessment", () => {
    const reading = (value: number, outsidePrintedRange = true, profile = adult) => {
      const { normalised } = normaliseValues([
        { rawName: "LDL cholesterol", value, unit: ldl.unit, outsidePrintedRange },
      ]);
      return assess(normalised[0]!, profile).result;
    };
    expect(reading(90)).toMatchObject({ status: "unknown", calibrated: null, deviation: 0 });
    expect(reading(90, false).status).toBe("optimal");
    expect(reading(140)).toEqual(reading(140, false));
    expect(reading(140, true, southAsian)).toEqual(reading(140, false, southAsian));
  });

  test("a value with no calibrated range uses the lab range", () => {
    const lab = { optimalLow: 0, optimalHigh: 130, watchLow: 0, watchHigh: 130, source: "lab" };
    const child = { ...adult, ageYears: 10 };
    expect(status("ldl", 140, child, lab)).toMatchObject({ status: "risk" });
    expect(status("ldl", 140, child).status).toBe("unknown");
  });

  test("an unknown unit gives status unknown", () => {
    const result = assess({ entry: ldl, value: 3, unit: "furlongs", canonical: false }, adult);
    expect(result.result).toMatchObject({ status: "unknown", calibrated: null, deviation: 0 });
  });
});

describe("text results", () => {
  function textStatus(rawName: string, text: string) {
    const entry = findMarker(rawName)!;
    return assess({ entry, value: text, unit: "", canonical: false }, adult).result;
  }

  test.each([
    ["HBsAg", "Reactive", "risk"],
    ["HBsAg", "Weakly reactive", "risk"],
    ["HBsAg", "Non Reactive", "optimal"],
    ["HBsAg", "Non-reactive", "optimal"],
    ["HBsAg", "Negative", "optimal"],
    ["HCV, IgG", "POSITIVE", "risk"],
    ["HCV, IgG", "NON REACTIVE", "optimal"],
    ["HCV, IgG", "Nonreactive", "optimal"],
    ["HCV, IgG", "Equivocal", "unknown"],
    ["Anti Hbs Titre", "<2.0", "watch"],
    ["Anti Hbs Titre", "< 10", "watch"],
    ["Anti Hbs Titre", "<100", "unknown"],
    ["Anti Hbs Titre", ">1000", "unknown"],
    ["Urine Colour", "PALE YELLOW", "unknown"],
    ["Peripheral Smear Examination - Hemoparasite", "No hemoparasite seen", "unknown"],
  ])("%s printed as %j gives status %s", (rawName, text, expected) => {
    expect(textStatus(rawName, text)).toMatchObject({
      value: text,
      status: expected,
      calibrated: null,
      deviation: 0,
    });
  });

  test("a numeric anti-HBs under 10 is watch at any age, and 10 or more is optimal", () => {
    const child = { ...adult, ageYears: 5 };
    expect(status("anti hbs", 4, child).status).toBe("watch");
    expect(status("anti hbs", 0, adult).status).toBe("watch");
    expect(status("anti hbs", 10, adult).status).toBe("optimal");
  });
});

describe("deviation", () => {
  const closed: CalibratedRange = {
    optimalLow: 30,
    optimalHigh: 100,
    watchLow: 20,
    watchHigh: 150,
    source: "x",
  };

  test("inside optimal is zero, below is negative, above is positive", () => {
    expect(deviation(50, closed)).toBe(0);
    expect(deviation(16, closed)).toBe(-0.2);
    expect(deviation(135, closed)).toBe(0.5);
  });

  test("a value just below the optimal bound keeps a negative deviation", () => {
    expect(deviation(29.99, closed)).toBe(-0.001);
  });

  test("a value just above the optimal bound keeps a positive deviation", () => {
    expect(deviation(100.01, closed)).toBe(0.001);
  });

  test("a one-sided range measures against the bound itself", () => {
    expect(deviation(150, { ...closed, optimalLow: null })).toBe(0.5);
  });

  test.each([
    [20, 30, 13, 0.588],
    [5, 30, 13, -1.471],
    [50, 30, 13, 2.176],
    [0.5, 0, 0, Infinity],
    [-0.5, 0, 0, -Infinity],
  ])(
    "deviation preserves magnitude and the outside direction for %s (%s to %s)",
    (value, optimalLow, optimalHigh, expected) => {
      expect(deviation(value, { optimalLow, optimalHigh })).toBe(expected);
    },
  );
});

test("urgent hemoglobin keeps worsening in gm% without sex or lab ranges", () => {
  const profile = { ageYears: 35, sex: "other", ancestry: "unknown" } as const;
  const visits = [6.4, 6, 5].map((value, index): AttentionVisit => {
    const unit = index === 2 ? "gm%" : "g/dL";
    const values = [{ rawName: "Hemoglobin", value, unit }];
    const result = runEngine({ profile, values }).markers[0]!;
    expect(result.calibrated).toBeNull();
    return {
      reportId: String(index),
      date: `2026-01-0${index + 1}`,
      markers: [
        {
          markerKey: result.markerKey,
          value,
          valueText: null,
          unit: result.unit,
          status: result.status === "unknown" ? null : result.status,
          calibratedLow: null,
          calibratedHigh: null,
        },
      ],
    };
  });
  expect(buildAttention(visits)).toMatchObject([
    { unit: "gm%", direction: "worsening", previous: { value: 6 } },
  ]);
});

test("unassessed ESR can improve without bounds", () => {
  const row = { status: null, unit: "mm/hr", calibratedLow: null, calibratedHigh: null };
  expect(rowTrendDirection(findMarker("esr")!, 60, 10, row)).toBe("improving");
});

test("unassessed pressure needs bounds to show improvement", () => {
  const entry = findMarker("systolic")!;
  const row = { status: null, unit: "mmHg", calibratedLow: null, calibratedHigh: null };
  expect(rowTrendDirection(entry, 118, 88, row)).toBe("stable");
  expect(rowTrendDirection(entry, 118, 88, { ...row, status: "unknown" })).toBe("stable");
  expect(rowTrendDirection(entry, 118, 130, row)).toBe("worsening");
  expect(rowTrendDirection(entry, 130, 118, row, { low: null, high: 119 })).toBe("improving");
});

test.each([
  ["calcium", 9.5, 14, "risk", "mg/dL", null, "worsening"],
  ["calcium", 9.5, 5.5, "risk", "mg/dL", null, "worsening"],
  ["calcium", 14, 5.5, "risk", "mg/dL", null, "worsening"],
  ["calcium", 5.5, 5, "risk", "mg/dL", null, "worsening"],
  ["calcium", 5.5, 5.46, "risk", "mg/dL", null, "stable"],
  ["calcium", 5, 5.5, "risk", "mg/dL", null, "stable"],
  ["calcium", 9.5, 5.5, "watch", "mg/dL", null, "stable"],
  ["calcium", 9.5, 5.5, "risk", "mg/dL", 10, "worsening"],
  ["fasting glucose", 125, 50, "risk", "mg/dL", 99, "worsening"],
  ["calcium", 2.4, 2, "risk", "mmol/L", null, "stable"],
  ["phosphorus", 4, 1, "risk", "mg/dL", null, "stable"],
] as const)(
  "%s moving from %s to %s with %s status in %s and upper bound %s reads %s",
  (name, from, to, status, unit, calibratedHigh, expected) => {
    const row = { status, unit, calibratedLow: null, calibratedHigh };
    expect(rowTrendDirection(findMarker(name)!, from, to, row)).toBe(expected);
  },
);

describe("trendDirection", () => {
  test.each([
    [14, 5.5, 8.6, 10.2],
    [6.5, 2.5, 3.5, 5],
    [125, 50, 70, 99],
    [14, 8.5, 8.6, 10.2],
    [5.5, 10.3, 8.6, 10.2],
    [4, 0, 1, 3],
  ])("a swing from %s to %s across %s to %s worsens", (from, to, low, high) => {
    expect(trendDirection("both", from, to, 1, { low, high })).toBe("worsening");
  });

  const band = { low: 135, high: 145 };

  test("a drop in HbA1c below reversed bounds is worsening", () => {
    expect(trendDirection("high_is_bad", 5, 3.5, 1, { low: 6, high: 4 })).toBe("worsening");
  });

  test.each([
    [20, 5, "worsening"],
    [12, 5, "worsening"],
    [5, 12, "stable"],
    [50, 40, "stable"],
  ] as const)("ferritin from %i to %i with reversed bounds is %s", (from, to, expected) => {
    expect(trendDirection("both", from, to, 1, { low: 30, high: 13 })).toBe(expected);
  });

  test("a marker that is bad both ways improves when it moves toward the optimal range", () => {
    expect(trendDirection("both", 130, 133, 0, band)).toBe("improving");
    expect(trendDirection("both", 150, 155, 0, band)).toBe("worsening");
    expect(trendDirection("both", 138, 142, 0, band)).toBe("stable");
  });

  test("urine creatinine worsens when it falls from 19.9 to 19.7", () => {
    expect(trendDirection("both", 19.9, 19.7, 1, { low: 20, high: 300 })).toBe("worsening");
  });

  test("a move that stays inside the optimal range is stable, whatever the direction", () => {
    expect(trendDirection("high_is_bad", 0.4, 0, 1, { low: null, high: 1 })).toBe("stable");
    expect(trendDirection("both", 158.6, 75, 1, { low: 65, high: 175 })).toBe("stable");
    expect(trendDirection("low_is_bad", 62, 80, 0, { low: 60, high: null })).toBe("stable");
  });

  test("a one-sided marker improves toward its optimal range and worsens away from it", () => {
    expect(trendDirection("high_is_bad", 131, 106, 0, { low: null, high: 99 })).toBe("improving");
    expect(trendDirection("high_is_bad", 0.4, 1.4, 1, { low: null, high: 1 })).toBe("worsening");
    expect(trendDirection("low_is_bad", 45, 38, 0, { low: 60, high: null })).toBe("worsening");
  });

  test("without an optimal range the catalog direction decides", () => {
    const open = { low: null, high: null };
    expect(trendDirection("high_is_bad", 131, 106, 0, open)).toBe("improving");
    expect(trendDirection("low_is_bad", 131, 106, 0, open)).toBe("worsening");
    expect(trendDirection("both", 131, 106, 0, open)).toBe("stable");
  });

  test("a move is stable when the change rounds to zero or both values round alike", () => {
    const range = { low: null, high: 99 };
    expect(trendDirection("high_is_bad", 99.4, 99.6, 0, range)).toBe("stable");
    expect(trendDirection("high_is_bad", 99.4, 100.4, 0, range)).toBe("worsening");
    expect(trendDirection("high_is_bad", 99.6, 100.4, 0, range)).toBe("stable");
    expect(trendDirection("both", 5.41, 5.45, 1, { low: 0.45, high: 4.12 })).toBe("stable");
  });

  test("two values that look the same at the marker precision are stable", () => {
    const tsh = { low: 0.45, high: 4.12 };
    expect(trendDirection("both", 5.41, 5.44, 1, tsh)).toBe("stable");
    expect(trendDirection("both", 5.41, 5.46, 1, tsh)).toBe("worsening");
  });
});

test("lab-only ESR retains bounds only for a usable blood range", () => {
  const read = (panel: string, doubtfulRange = false) =>
    runEngine({
      profile: { ...adult, sex: "other" },
      values: [
        { rawName: "ESR", unit: "mm/h", value: 10, labLow: 0, labHigh: 15, panel, doubtfulRange },
      ],
    }).markers[0];
  expect(read("Blood")).toMatchObject({
    status: "unknown",
    calibrated: { optimalLow: 0, optimalHigh: 15, source: "lab" },
  });
  expect(read("Blood", true)).toMatchObject({ status: "unknown", calibrated: null });
  expect(read("Pleural Fluid")).toMatchObject({ status: "unknown", calibrated: null });
});

test("an unchecked latest printed ESR cannot show improvement", () => {
  const entry = findMarker("ESR")!;
  const row = { unit: "mm/h", status: null, calibratedLow: null, calibratedHigh: null };
  expect(rowTrendDirection(entry, 25, 5, row)).toBe("stable");
  expect(rowTrendDirection(entry, 5, 25, row)).toBe("worsening");
  expect(rowTrendDirection(entry, 25, 5, { ...row, unit: "mm/hr" })).toBe("improving");
});

test("only held counts lose an improving direction and keep a worsening direction", () => {
  const row = { status: null, unit: "/cu.mm", calibratedLow: 4, calibratedHigh: 10 };
  for (const name of ["WBC count", "Neutrophils"]) {
    const entry = findMarker(name)!;
    expect(rowTrendDirection(entry, 20, 8, row)).toBe("stable");
    expect(rowTrendDirection(entry, 20, 25, row)).toBe("worsening");
    expect(rowTrendDirection(entry, 20, 8, { ...row, status: "optimal" })).toBe("improving");
  }
  const pct = findMarker("Neutrophils")!;
  expect(rowTrendDirection(pct, 20, 8, { ...row, unit: "%" })).toBe("improving");
  expect(rowTrendDirection(ldl, 20, 8, row)).toBe("improving");
});

test("a held absolute eosinophil count without bounds can worsen but cannot improve", () => {
  const entry = findMarker("Absolute eosinophil count")!;
  const row = { status: null, unit: entry.unit, calibratedLow: null, calibratedHigh: null };
  expect(rowTrendDirection(entry, 0.9, 0.3, row)).toBe("stable");
  expect(rowTrendDirection(entry, 0.9, 1.2, row)).toBe("worsening");
});

test("a held WBC below the urgent floor still worsens", () => {
  const entry = findMarker("WBC count")!;
  const row = { status: null, unit: entry.unit, calibratedLow: 1, calibratedHigh: 10 };
  expect(rowTrendDirection(entry, 20, 1.5, row)).toBe("worsening");
});

test.each([
  [0.05, 18, 0.45, null, "risk", "worsening"],
  [0.05, 18, 0.45, null, "optimal", "worsening"],
  [8, 0.09, null, 4.12, "risk", "worsening"],
  [0.05, 2, 0.45, null, "optimal", "improving"],
  [0.05, 10, 0.45, null, "watch", "improving"],
  [18, 2, null, 4.12, "optimal", "improving"],
  [0.01, 0.05, 0.45, null, "risk", "improving"],
] as const)(
  "TSH from %s to %s with bounds %s and %s and status %s reads %s",
  (from, to, calibratedLow, calibratedHigh, status, expected) => {
    const entry = findMarker("TSH")!;
    const row = { status, unit: entry.unit, calibratedLow, calibratedHigh };
    expect(rowTrendDirection(entry, from, to, row)).toBe(expected);
  },
);
