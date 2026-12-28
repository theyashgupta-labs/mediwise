import { describe, expect, test } from "vitest";
import fixture from "../../fixtures/dense-history.json";
import type { AttentionVisit } from "../attention.js";
import { runEngine } from "../index.js";
import type { EngineProfile, EngineValue, VisitMarker } from "../types.js";
import { buildPatternTrends } from "./pattern-trends.js";

function row(
  markerKey: string,
  value: number,
  status: VisitMarker["status"],
  [calibratedLow, calibratedHigh]: [number | null, number | null],
  unit: string,
): VisitMarker {
  return { markerKey, value, valueText: null, unit, status, calibratedLow, calibratedHigh };
}

const homocysteine = (value: number) => row("homocysteine", value, "risk", [5, 10], "µmol/L");
const b12 = (value: number, unit = "pg/mL") =>
  row("vitamin_b12", value, value < 400 ? "watch" : "optimal", [400, 900], unit);
const ferritin = row("ferritin", 80, "optimal", [30, 150], "ng/mL");
const lowHemoglobin = row("hemoglobin", 11, "watch", [13, 17], "g/dL");
const highHsCrp = row("hs_crp", 4, "watch", [0, 1], "mg/L");
const highCrp = row("crp", 12, "risk", [0, 5], "mg/L");
const lowVitaminD = row("vitamin_d", 22, "watch", [30, 100], "ng/mL");
const highPth = row("pth", 78, "watch", [15, 65], "pg/mL");

function visit(reportId: string, date: string, markers: VisitMarker[]): AttentionVisit {
  return { reportId, date, markers };
}

function trend(visits: AttentionVisit[], key: string) {
  return buildPatternTrends(visits).find((item) => item.key === key);
}

describe("buildPatternTrends", () => {
  test("a retained risk precedes watch patterns without changing their order", () => {
    const visits = [
      visit("a", "2026-01-01", [homocysteine(18), b12(300)]),
      visit("b", "2026-02-01", [
        row("homocysteine", 8, null, [5, 10], "µmol/L"),
        row("homa_ir", 4, "risk", [0, 2], "index"),
        row("glucose_fasting", 110, "watch", [70, 99], "mg/dL"),
      ]),
    ];
    expect(buildPatternTrends(visits).map(({ key }) => key)).toEqual([
      "b12_deficiency",
      "insulin_resistance",
      "prediabetes",
    ]);
  });

  test.each([
    [30, null, true],
    [null, 150, true],
    [null, null, false],
  ] as const)("null ferritin status uses bounds %s and %s", (low, high, matches) => {
    const stored = row("ferritin", 80, null, [low, high], "ng/mL");
    const report = visit("a", "2026-01-05", [stored, lowHemoglobin, highCrp]);
    expect(Boolean(trend([report], "anaemia_of_inflammation"))).toBe(matches);
    expect(stored.status).toBeNull();
  });

  test("critical hemoglobin without calibrated bounds matches the low hemoglobin condition", () => {
    const critical = row("hemoglobin", 6, "risk", [null, null], "g/dL");
    const report = visit("a", "2026-01-05", [critical, ferritin, highCrp]);
    expect(trend([report], "anaemia_of_inflammation")).toBeDefined();
  });

  test("a pattern matches on markers from different reports, each linked to the report of its latest value", () => {
    const visits = [
      visit("a", "2026-01-05", [homocysteine(18)]),
      visit("b", "2026-02-05", [b12(300)]),
    ];
    const match = trend(visits, "b12_deficiency");
    expect(match?.matched).toEqual([
      expect.objectContaining({ markerKey: "homocysteine", value: 18, reportId: "a" }),
      expect.objectContaining({ markerKey: "vitamin_b12", value: 300, reportId: "b" }),
    ]);
    expect(match?.change).toBe("new");
  });

  test("with one visit date a pattern has no change label", () => {
    const visits = [
      visit("a", "2026-01-05", [homocysteine(18)]),
      visit("b", "2026-01-05", [b12(300)]),
    ];
    expect(trend(visits, "b12_deficiency")?.change).toBeNull();
  });

  test("a matched marker that moves further from optimal makes the pattern worsening", () => {
    const visits = [
      visit("a", "2026-01-05", [homocysteine(15), b12(300)]),
      visit("b", "2026-03-05", [homocysteine(20)]),
    ];
    expect(trend(visits, "b12_deficiency")?.change).toBe("worsening");
  });

  test("a pattern stays stable when its matched marker's change rounds to zero", () => {
    const visits = [
      visit("a", "2026-01-05", [homocysteine(18.04), b12(300)]),
      visit("b", "2026-03-05", [homocysteine(18.06)]),
    ];
    expect(trend(visits, "b12_deficiency")?.change).toBe("stable");
  });

  test("a matched marker that moves closer to optimal makes the pattern improving", () => {
    const visits = [
      visit("a", "2026-01-05", [homocysteine(20), b12(300)]),
      visit("b", "2026-03-05", [homocysteine(15)]),
    ];
    expect(trend(visits, "b12_deficiency")?.change).toBe("improving");
  });

  test("a newest visit that measures none of the pattern's markers keeps it stable", () => {
    const visits = [
      visit("a", "2026-01-05", [homocysteine(18), b12(300)]),
      visit("b", "2026-03-05", [row("ldl_cholesterol", 90, "optimal", [0, 100], "mg/dL")]),
    ];
    expect(trend(visits, "b12_deficiency")?.change).toBe("stable");
  });

  test("one more matched condition makes the pattern worsening, one fewer makes it improving", () => {
    const three = [ferritin, lowHemoglobin, highHsCrp];
    const more = [visit("a", "2026-01-05", three), visit("b", "2026-03-05", [highCrp])];
    expect(trend(more, "anaemia_of_inflammation")?.change).toBe("worsening");

    const fewer = [
      visit("a", "2026-01-05", [...three, highCrp]),
      visit("b", "2026-03-05", [row("crp", 2, "optimal", [0, 5], "mg/L")]),
    ];
    expect(trend(fewer, "anaemia_of_inflammation")?.change).toBe("improving");
  });

  test("a PTH rise worsens the pattern when calcium and phosphorus leave on rounded zeros", () => {
    const visits = [
      visit("a", "2026-01-05", [
        lowVitaminD,
        row("calcium", 8.56, "watch", [8.6, 10.2], "mg/dL"),
        row("phosphorus", 2.46, "watch", [2.5, 4.5], "mg/dL"),
        row("pth", 40, "optimal", [15, 65], "pg/mL"),
      ]),
      visit("b", "2026-03-05", [
        row("calcium", 8.6, "optimal", [8.6, 10.2], "mg/dL"),
        row("phosphorus", 2.5, "optimal", [2.5, 4.5], "mg/dL"),
        highPth,
      ]),
    ];
    expect(trend(visits, "vitamin_d_bone")?.change).toBe("worsening");
  });

  test("a large hs-CRP rise worsens the pattern when the CRP fall rounds to zero", () => {
    const esr = row("esr", 25, "watch", [null, 15], "mm/hr");
    const visits = [
      visit("a", "2026-01-05", [
        esr,
        row("crp", 5.04, "watch", [null, 5], "mg/L"),
        row("hs_crp", 0.5, "optimal", [null, 1], "mg/L"),
      ]),
      visit("b", "2026-03-05", [
        esr,
        row("crp", 5, "optimal", [null, 5], "mg/L"),
        row("hs_crp", 6, "risk", [null, 1], "mg/L"),
      ]),
    ];
    expect(trend(visits, "inflammation_signal")?.change).toBe("worsening");
  });

  test("a fall to critical calcium worsens the pattern even without calibrated bounds", () => {
    const visits = [
      visit("a", "2026-01-05", [
        lowVitaminD,
        highPth,
        row("calcium", 9.5, "optimal", [8.6, 10.2], "mg/dL"),
      ]),
      visit("b", "2026-03-05", [row("calcium", 5.5, "risk", [null, null], "mg/dL")]),
    ];
    expect(trend(visits, "vitamin_d_bone")?.change).toBe("worsening");
  });

  test("calcium moving from equally far above to below the range adds a low match", () => {
    const visits = [
      visit("a", "2026-01-05", [
        lowVitaminD,
        highPth,
        row("calcium", 10.6, "watch", [8.6, 10.2], "mg/dL"),
      ]),
      visit("b", "2026-03-05", [row("calcium", 8.2, "watch", [8.6, 10.2], "mg/dL")]),
    ];
    expect(trend(visits, "vitamin_d_bone")?.change).toBe("worsening");
  });

  test("only a visible CRP rise or a first measurement makes an extra match worsening", () => {
    const baseline = [ferritin, lowHemoglobin, highHsCrp];
    const normal = row("crp", 5, "optimal", [0, 5], "mg/L");
    const justHigh = row("crp", 5.04, "watch", [0, 5], "mg/L");
    const change = (before: VisitMarker[], after: VisitMarker[]) =>
      trend(
        [visit("a", "2026-01-05", [...baseline, ...before]), visit("b", "2026-03-05", after)],
        "anaemia_of_inflammation",
      )?.change;

    expect(change([], [justHigh])).toBe("worsening");
    expect(change([normal], [highCrp])).toBe("worsening");
    expect(change([normal], [justHigh])).toBe("stable");
  });

  test("shared markers decide the trend when CRP leaves the match but reads stable", () => {
    const before = visit("a", "2026-01-05", [
      ferritin,
      lowHemoglobin,
      highHsCrp,
      row("crp", 5.04, "watch", [0, 5], "mg/L"),
    ]);
    const normal = row("crp", 5, "optimal", [0, 5], "mg/L");
    const higher = row("hs_crp", 6, "watch", [0, 1], "mg/L");
    const change = (...markers: VisitMarker[]) =>
      trend([before, visit("b", "2026-03-05", [normal, ...markers])], "anaemia_of_inflammation")
        ?.change;

    expect.soft(change()).toBe("stable");
    expect.soft(change(higher)).toBe("worsening");
  });

  test("the ratio trend compares tenths but keeps hundredths in the matched value", () => {
    const hdl = row("hdl_cholesterol", 50, "optimal", [40, 80], "mg/dL");
    const triglycerides = (value: number) =>
      row("triglycerides", value, "watch", [0, 150], "mg/dL");
    const visits = [
      visit("a", "2026-01-05", [hdl, triglycerides(155.5)]),
      visit("b", "2026-02-05", [triglycerides(157)]),
      visit("c", "2026-03-05", [triglycerides(158)]),
    ];

    expect(trend(visits, "insulin_resistance")?.change).toBe("worsening");
    expect(trend(visits.slice(0, 2), "insulin_resistance")).toMatchObject({
      change: "stable",
      matched: [{ unit: "ratio", value: 3.14 }],
    });
  });

  test("a ratio crossing 3 in either direction stays stable when both rows show 3.0", () => {
    const homa = row("homa_ir", 4, "watch", [0, 2], "index");
    const hdl = row("hdl_cholesterol", 50, "optimal", [40, 80], "mg/dL");
    const below = row("triglycerides", 149, "optimal", [0, 150], "mg/dL");
    const above = row("triglycerides", 151, "watch", [0, 150], "mg/dL");
    const visits = [
      visit("a", "2026-01-05", [homa, hdl, below]),
      visit("b", "2026-02-05", [above]),
      visit("c", "2026-03-05", [below]),
    ];

    expect.soft(trend(visits.slice(0, 2), "insulin_resistance")?.change).toBe("stable");
    expect.soft(trend(visits, "insulin_resistance")?.change).toBe("stable");
  });

  test("a ratio that rises because HDL drops makes the pattern worsening while triglycerides stay flat", () => {
    const triglycerides = row("triglycerides", 200, "watch", [0, 150], "mg/dL");
    const hdl = (value: number) => row("hdl_cholesterol", value, "watch", [40, 80], "mg/dL");
    const visits = [
      visit("a", "2026-01-05", [triglycerides, hdl(50)]),
      visit("b", "2026-03-05", [hdl(40)]),
    ];
    expect(trend(visits, "insulin_resistance")?.change).toBe("worsening");
  });

  test("a pattern that matched before and not now comes last as cleared, linked to the earlier reports", () => {
    const visits = [
      visit("a", "2026-01-05", [homocysteine(18), b12(300)]),
      visit("b", "2026-03-05", [b12(520)]),
    ];
    const trends = buildPatternTrends(visits);
    expect(trends.at(-1)).toMatchObject({
      key: "b12_deficiency",
      change: "cleared",
      matched: [
        expect.objectContaining({ markerKey: "homocysteine", reportId: "a" }),
        expect.objectContaining({ markerKey: "vitamin_b12", value: 300, reportId: "a" }),
      ],
    });
  });

  test("a B12 value in a unit the catalog does not use never meets the value condition", () => {
    const visits = [visit("a", "2026-01-05", [homocysteine(18), b12(100, "bananas")])];
    expect(trend(visits, "b12_deficiency")).toBeUndefined();
  });
});

describe("buildPatternTrends on the dense history", () => {
  const profile = fixture.profile as EngineProfile;
  const dense: AttentionVisit[] = fixture.reports.map(({ collectedAt, values }, index) => {
    const output = runEngine({ profile, values: values as EngineValue[] });
    return {
      reportId: `report-${index}`,
      date: collectedAt,
      markers: [...output.markers, ...output.derived].map((result) => ({
        markerKey: result.markerKey,
        value: typeof result.value === "number" ? result.value : null,
        valueText: null,
        unit: result.unit,
        status: result.status === "unknown" ? null : result.status,
        calibratedLow: result.calibrated?.optimalLow ?? null,
        calibratedHigh: result.calibrated?.optimalHigh ?? null,
      })),
    };
  });
  const labels = (visits: AttentionVisit[]) =>
    buildPatternTrends(visits).map(({ key, change }) => `${key} ${change}`);

  test("the lower newest HbA1c clears the lipid triad and prediabetes, and the other four stay", () => {
    expect(labels(dense)).toEqual([
      "b12_deficiency stable",
      "insulin_resistance stable",
      "fatty_liver_signal stable",
      "gout_risk stable",
      "metabolic_lipid_triad cleared",
      "prediabetes cleared",
    ]);
  });

  test("the second full panel clears the thyroid pattern and moves three others", () => {
    expect(labels(dense.slice(0, 7))).toEqual([
      "b12_deficiency stable",
      "metabolic_lipid_triad stable",
      "insulin_resistance improving",
      "prediabetes worsening",
      "fatty_liver_signal improving",
      "gout_risk stable",
      "subclinical_hypothyroidism cleared",
    ]);
  });
});
