import { describe, expect, test, vi } from "vitest";
import fixture from "../../fixtures/dense-history.json";
import { type AttentionVisit, buildAttention } from "../attention.js";
import { catalogByKey } from "../catalog/index.js";
import { patternText, runEngine } from "../index.js";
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
  test("the thyroid trend identifies a withheld free T4 in the restored history", () => {
    const report = visit("a", "2026-01-01", [
      row("tsh", 6, "watch", [0.45, 4.12], "µIU/mL"),
      row("free_t4", 1.2, null, [0.9, 1.7], "ng/dL"),
    ]);
    expect(trend([report], "subclinical_hypothyroidism")?.description).toContain(
      "MediWise could not check free T4.",
    );
  });

  const watchA1c = row("hba1c", 6.2, "watch", [null, 5.6], "%");
  const riskA1c = row("hba1c", 7, "risk", [null, 5.6], "%");
  const watchGlucose = row("glucose_fasting", 110, "watch", [70, 99], "mg/dL");

  test("iron deficiency worsens when haemoglobin falls across printed spellings", () => {
    const readings = [
      { ...lowHemoglobin, value: 12.5 },
      { ...lowHemoglobin, value: 12.2, unit: "gm%" },
      lowHemoglobin,
    ];
    const visits = readings.map((reading, index) =>
      visit(String(index), `2026-0${index + 1}-05`, [
        reading,
        row("ferritin", 12, "risk", [45, 200], "ng/mL"),
        row("mcv", 75, "watch", [83, 101], "fL"),
      ]),
    );
    expect(trend(visits, "iron_deficiency_anaemia")?.change).toBe("worsening");
  });

  test.each([
    [12, 10, 1, "stable"],
    [12, 20, 1, "improving"],
    [14, 10, 1, "cleared"],
    [7, 10, 1, "worsening"],
    [12, 10, undefined, "improving"],
    [12, 10, 0, "improving"],
    [12, 10, 2, "improving"],
  ] as const)(
    "iron deficiency with haemoglobin %s, ferritin %s and gap slot %s is %s",
    (hemoglobin, iron, slot, expected) => {
      const lowFerritin = row("ferritin", 10, "risk", [30, 150], "ng/mL");
      const mcv = row("mcv", 70, "watch", [80, 100], "fL");
      const status = hemoglobin === 14 ? "optimal" : hemoglobin === 7 ? "risk" : "watch";
      const visits = [
        visit("a", "2026-01-05", [
          { ...lowHemoglobin, value: 8, status: "risk" },
          lowFerritin,
          mcv,
        ]),
        visit("b", "2026-03-05", [
          { ...lowHemoglobin, value: hemoglobin, status },
          { ...lowFerritin, value: iron },
          mcv,
        ]),
      ];
      const gaps =
        slot === undefined ? undefined : [{ markerKey: "hemoglobin", reportId: "g", slot }];
      const trends = buildPatternTrends(visits, undefined, gaps);
      expect(trends.find(({ key }) => key === "iron_deficiency_anaemia")?.change).toBe(expected);
    },
  );

  test.each([
    [12, false, "improving"],
    [12, true, "stable"],
    [14, true, "stable"],
  ] as const)("ESR recovery with CRP %s and gap %s is %s", (crp, hasGap, expected) => {
    const esr = row("esr", 44, "risk", [0, 15], "mm/hr");
    const visits = [
      visit("a", "2026-01-05", [esr, highCrp]),
      visit("b", "2026-03-05", [
        { ...esr, value: 25, status: "watch" },
        { ...highCrp, value: crp },
      ]),
    ];
    const gaps = hasGap ? [{ markerKey: "esr", reportId: "g", slot: 1 }] : undefined;
    const trends = buildPatternTrends(visits, undefined, gaps);
    expect(trends.find(({ key }) => key === "inflammation_signal")?.change).toBe(expected);
  });

  test("rising ESR offsets falling CRP when the ESR spelling changes", () => {
    const visits = [
      visit("a", "2026-01-05", [row("esr", 25, "watch", [0, 15], "mm/1st hr"), highCrp]),
      visit("b", "2026-03-05", [
        row("esr", 90, "risk", [0, 15], "mm/hr"),
        { ...highCrp, value: 11 },
      ]),
    ];
    expect(trend(visits, "inflammation_signal")?.change).toBe("stable");
  });

  test("iron deficiency worsens when ferritin crosses to high risk despite other recoveries", () => {
    const visits = [
      visit("a", "2026-01-05", [
        row("ferritin", 8, "risk", [45, 200], "ng/mL"),
        row("hemoglobin", 9.5, "risk", [12, 16], "g/dL"),
        row("mcv", 72, "risk", [83, 101], "fL"),
      ]),
      visit("b", "2026-03-05", [
        row("ferritin", 420, "risk", [45, 200], "ng/mL"),
        row("hemoglobin", 12.8, "optimal", [12, 16], "g/dL"),
        row("mcv", 85, "optimal", [83, 101], "fL"),
      ]),
    ];
    expect(trend(visits, "iron_deficiency_anaemia")?.change).toBe("worsening");
  });

  test("a missing upper bound cannot hide a ferritin reversal after other recoveries", () => {
    const before = visit("a", "2026-01-05", [
      row("ferritin", 8, "risk", [15, null], "ng/mL"),
      row("hemoglobin", 9.5, "risk", [12, 16], "g/dL"),
      row("mcv", 72, "risk", [83, 101], "fL"),
    ]);
    const after = (value: number) =>
      visit("b", "2026-03-05", [
        row("ferritin", value, "optimal", [15, null], "ng/mL"),
        row("hemoglobin", 12.8, "optimal", [12, 16], "g/dL"),
        row("mcv", 85, "optimal", [83, 101], "fL"),
      ]);
    expect(trend([before, after(520)], "iron_deficiency_anaemia")).toMatchObject({
      change: "worsening",
      crossedRange: true,
      matched: [{ markerKey: "ferritin", value: 520, reportId: "b" }],
    });
    expect(trend([before, after(80)], "iron_deficiency_anaemia")?.change).toBe("cleared");
  });

  test("reversing TSH and free T4 retains the warning and adds overt hypothyroidism", () => {
    const visits = [
      visit("a", "2026-01-05", [
        row("tsh", 0.02, "risk", [0.45, 4.12], "µIU/mL"),
        row("free_t4", 2.4, "risk", [0.9, 1.7], "ng/dL"),
      ]),
      visit("b", "2026-03-05", [
        row("tsh", 18, "risk", [0.45, 4.12], "µIU/mL"),
        row("free_t4", 0.6, "risk", [0.9, 1.7], "ng/dL"),
      ]),
    ];
    expect(trend(visits, "hyperthyroidism")?.change).toBe("worsening");
    expect(trend(visits, "overt_hypothyroidism")?.change).toBe("new");
  });

  test.each([
    [50, "worsening"],
    [44, "worsening"],
    [125.4, null],
  ] as const)("glucose from 125 watch to %s risk makes prediabetes %s", (value, expected) => {
    const steady = { ...watchA1c, value: 6 };
    const visits = [
      visit("a", "2026-01-05", [steady, { ...watchGlucose, value: 125 }]),
      visit("b", "2026-03-05", [steady, { ...watchGlucose, value, status: "risk" }]),
    ];
    expect(trend(visits, "prediabetes")?.change).toBe(expected);
  });

  test.each([
    [7, null],
    [8, "worsening"],
  ] as const)("risk HbA1c at %s overrides improving glucose", (value, change) => {
    const visits = [
      visit("a", "2026-01-05", [riskA1c, watchGlucose]),
      visit("b", "2026-02-05", [
        { ...riskA1c, value },
        { ...watchGlucose, value: 105 },
      ]),
    ];
    expect(trend(visits, "prediabetes")).toMatchObject({
      severity: "risk",
      change,
      matched: [
        { markerKey: "glucose_fasting", value: 105, reportId: "b" },
        { markerKey: "hba1c", value, reportId: "b" },
      ],
    });
  });

  test("a later lab flag cannot clear a risk card when the watch marker recovers", () => {
    const visits = [
      visit("a", "2026-01-05", [riskA1c, watchGlucose, lowVitaminD, highPth]),
      visit("b", "2026-02-05", [{ ...riskA1c, value: 5, status: null }]),
      visit("c", "2026-03-05", [{ ...watchGlucose, value: 90, status: "optimal" }]),
    ];
    expect(buildPatternTrends(visits)[0]).toMatchObject({
      key: "prediabetes",
      severity: "risk",
      bloodSugarRisk: true,
      change: null,
      matched: expect.arrayContaining([
        expect.objectContaining({ markerKey: "hba1c", value: 7, reportId: "a" }),
      ]),
    });
  });

  test("a new match with existing sugar risk has no change label until a value worsens", () => {
    const visits = [
      visit("a", "2026-01-05", [riskA1c]),
      visit("b", "2026-02-05", [watchGlucose]),
      visit("c", "2026-03-05", [{ ...riskA1c, value: 5, status: "optimal" as const }]),
    ];
    expect(trend(visits.slice(0, 2), "prediabetes")).toMatchObject({
      severity: "risk",
      change: null,
    });
    expect(trend(visits, "prediabetes")).toMatchObject({ severity: "watch", change: "stable" });
  });

  test("a blood sugar warning lists both latest risk readings once", () => {
    const visits = [
      visit("a", "2026-01-05", [watchA1c, watchGlucose]),
      visit("b", "2026-02-05", [riskA1c, { ...watchGlucose, value: 50, status: "risk" }]),
    ];
    expect(trend(visits, "prediabetes")).toMatchObject({
      severity: "risk",
      change: "worsening",
      matched: [
        { markerKey: "hba1c", value: 7, reportId: "b" },
        { markerKey: "glucose_fasting", value: 50, reportId: "b" },
      ],
    });
  });

  test("prediabetes stays stable when glucose recovers but HbA1c worsens within watch", () => {
    const visits = [
      visit("a", "2026-01-05", [
        { ...watchA1c, value: 5.9 },
        { ...watchGlucose, value: 105 },
      ]),
      visit("b", "2026-03-05", [
        { ...watchA1c, value: 6.3 },
        { ...watchGlucose, value: 95, status: "optimal" },
      ]),
    ];
    expect(trend(visits, "prediabetes")?.change).toBe("stable");
  });

  test("HbA1c leaving the watch band upward worsens prediabetes while glucose stays high", () => {
    const visits = [
      visit("a", "2026-01-05", [watchA1c, watchGlucose]),
      visit("b", "2026-03-05", [riskA1c]),
    ];
    expect(trend(visits, "prediabetes")?.change).toBe("worsening");
  });

  test("a continuing bone pattern lists both worse exits once after its retained markers", () => {
    const visits = [
      visit("a", "2026-01-05", [
        lowVitaminD,
        highPth,
        row("calcium", 5.5, "risk", [8.6, 10.2], "mg/dL"),
        row("phosphorus", 2, "watch", [2.5, 4.5], "mg/dL"),
      ]),
      visit("b", "2026-03-05", [
        row("calcium", 10.4, "watch", [8.6, 10.2], "mg/dL"),
        row("phosphorus", 6, "risk", [2.5, 4.5], "mg/dL"),
      ]),
    ];
    expect(trend(visits, "vitamin_d_bone")).toMatchObject({
      change: "worsening",
      matched: [
        { markerKey: "vitamin_d", reportId: "a" },
        { markerKey: "pth", reportId: "a" },
        { markerKey: "calcium", value: 10.4, reportId: "b" },
        { markerKey: "phosphorus", value: 6, reportId: "b" },
      ],
    });
  });

  test("a swing to high calcium worsens the bone pattern while vitamin D stays low", () => {
    const calcium = row("calcium", 5.5, "risk", [8.6, 10.2], "mg/dL");
    const visits = [
      visit("a", "2026-01-05", [lowVitaminD, calcium]),
      visit("b", "2026-03-05", [{ ...calcium, value: 14 }]),
    ];
    expect(trend(visits, "vitamin_d_bone")).toMatchObject({
      change: "worsening",
      matched: [{ markerKey: "calcium", value: 14, reportId: "b" }],
    });
  });

  test("a worse calcium exit outweighs an improving ALP exit", () => {
    const visits = [
      visit("a", "2026-01-05", [
        lowVitaminD,
        highPth,
        row("calcium", 8.3, "watch", [8.6, 10.2], "mg/dL"),
        row("alp", 420, "risk", [null, 400], "U/L"),
      ]),
      visit("b", "2026-03-05", [
        row("calcium", 14, "risk", [8.6, 10.2], "mg/dL"),
        row("alp", 350, "optimal", [null, 400], "U/L"),
      ]),
    ];
    expect(trend(visits, "vitamin_d_bone")?.change).toBe("worsening");
  });

  test.each([
    { glucose: "absent", before: [], after: [] },
    {
      glucose: "improving",
      before: [watchGlucose],
      after: [row("glucose_fasting", 90, "optimal", [70, 99], "mg/dL")],
    },
  ])("only worsening HbA1c is linked when glucose is $glucose", ({ before, after }) => {
    const visits = [
      visit("a", "2026-01-05", [watchA1c, ...before]),
      visit("b", "2026-03-05", [riskA1c, ...after]),
    ];
    expect(trend(visits, "prediabetes")).toMatchObject({
      change: "worsening",
      matched: [{ markerKey: "hba1c", value: 7, reportId: "b" }],
    });
  });

  test("worsening homocysteine still holds its condition when B12 clears the pattern", () => {
    const visits = [
      visit("a", "2026-01-05", [homocysteine(18), b12(300)]),
      visit("b", "2026-03-05", [homocysteine(22), b12(520)]),
    ];
    expect(trend(visits, "b12_deficiency")?.change).toBe("cleared");
  });

  test("a wider ALP range leaves the bone pattern stable with or without PTH", () => {
    const alp = row("alp", 420, "risk", [null, 400], "U/L");
    const later = visit("b", "2026-03-05", [row("alp", 430, "optimal", [null, 500], "U/L")]);
    const before = (...extra: VisitMarker[]) =>
      visit("a", "2026-01-05", [lowVitaminD, alp, ...extra]);
    expect(trend([before(highPth), later], "vitamin_d_bone")?.change).toBe("stable");
    expect(trend([before(), later], "vitamin_d_bone")).toMatchObject({
      change: "stable",
      matched: [{ markerKey: "vitamin_d" }, { markerKey: "alp", value: 420, reportId: "a" }],
    });
  });

  test("an invisible exit cannot clear a pattern", () => {
    const visits = [
      visit("a", "2026-01-05", [{ ...watchGlucose, value: 99.4 }]),
      visit("b", "2026-03-05", [{ ...watchGlucose, value: 99, status: "optimal" }]),
    ];
    expect(trend(visits, "prediabetes")).toMatchObject({
      change: "stable",
      matched: [{ value: 99.4, reportId: "a" }],
    });
  });

  test("an exit in a different unit does not count as improvement", () => {
    const visits = [
      visit("a", "2026-01-05", [watchA1c, watchGlucose]),
      visit("b", "2026-03-05", [row("glucose_fasting", 5, "optimal", [4, 6], "mmol/L")]),
    ];
    expect(trend(visits, "prediabetes")?.change).toBe("stable");
  });

  test.each([
    [true, "worsening"],
    [false, "new"],
  ] as const)("uses flagged PTH as the baseline with ALP present = %s", (withAlp, expected) => {
    const visits = [
      visit("a", "2026-01-05", [
        row("vitamin_d", 12, "risk", [30, 60], "ng/mL"),
        { ...highPth, value: 80 },
        ...(withAlp ? [row("alp", 150, "watch", [40, 130], "U/L")] : []),
      ]),
      visit("b", "2026-02-05", [
        row("vitamin_d", 40, null, [30, 60], "ng/mL"),
        { ...highPth, value: 60, status: null },
      ]),
      visit("c", "2026-03-05", [highPth]),
    ];
    expect(trend(visits, "vitamin_d_bone")?.change).toBe(expected);
  });

  test("B12 recovery clears the pattern even when homocysteine is flagged", () => {
    const visits = [
      visit("a", "2026-01-05", [homocysteine(18), b12(300)]),
      visit("b", "2026-02-05", [{ ...homocysteine(8), status: null }, b12(520)]),
    ];
    expect(trend(visits, "b12_deficiency")?.change).toBe("cleared");
  });

  test.each([
    [100, "optimal", "cleared"],
    [200, "watch", "improving"],
  ] as const)("after flagged HDL, triglycerides at %i (%s) give %s", (value, status, expected) => {
    const visits = [
      visit("a", "2026-01-05", [
        row("triglycerides", 300, "risk", [null, 150], "mg/dL"),
        row("hdl_cholesterol", 44, "optimal", [40, null], "mg/dL"),
      ]),
      visit("b", "2026-02-05", [row("hdl_cholesterol", 45, null, [40, null], "mg/dL")]),
      visit("c", "2026-03-05", [row("triglycerides", value, status, [null, 150], "mg/dL")]),
    ];
    expect(trend(visits, "insulin_resistance")?.change).toBe(expected);
  });

  test("a flagged glucose exit cannot improve a continuing prediabetes pattern", () => {
    const visits = [
      visit("a", "2026-01-05", [watchA1c, watchGlucose]),
      visit("b", "2026-03-05", [{ ...watchGlucose, value: 90, status: null }]),
    ];
    expect(trend(visits, "prediabetes")?.change).toBe("stable");
  });

  test("an intervening flag cannot erase the baseline for a worsening exit", () => {
    const visits = [
      visit("a", "2026-01-05", [watchA1c]),
      visit("b", "2026-02-05", [{ ...watchA1c, value: 5.5, status: null }]),
      visit("c", "2026-03-05", [riskA1c]),
    ];
    expect(trend(visits, "prediabetes")).toMatchObject({
      change: "worsening",
      matched: [{ markerKey: "hba1c", value: 7, reportId: "c" }],
    });
  });

  test("a flagged glucose reading cannot hide a worsening HbA1c exit", () => {
    const visits = [
      visit("a", "2026-01-05", [watchA1c, watchGlucose]),
      visit("b", "2026-03-05", [riskA1c, { ...watchGlucose, value: 90, status: null }]),
    ];
    expect(trend(visits, "prediabetes")?.change).toBe("worsening");
  });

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
    const pattern = trend([report], "anaemia_of_inflammation");
    expect(Boolean(pattern)).toBe(matches);
    if (matches) expect(pattern?.description).toContain("MediWise could not check ferritin.");
    expect(stored.status).toBeNull();
  });

  test("an older match keeps the newest ferritin warning when CRP is also withheld", () => {
    const hb = { ...lowHemoglobin, value: 10 };
    const january = visit("a", "2026-01-05", [hb, highCrp, ferritin]);
    const june = visit("b", "2026-06-05", [
      hb,
      { ...highCrp, value: 2, status: null },
      { ...ferritin, status: null },
    ]);
    expect(trend([january, june], "anaemia_of_inflammation")?.description).toContain(
      "MediWise could not check ferritin.",
    );
  });

  test("range crossings keep both unchecked results in English and Hindi", () => {
    const t4 = row("free_t4", 1.2, "optimal", [0.8, 1.8], "ng/dL");
    const january = visit("a", "2026-01-05", [
      lowHemoglobin,
      highCrp,
      ferritin,
      row("tsh", 8, "watch", [0.4, 4], "µIU/mL"),
      t4,
    ]);
    const june = visit("b", "2026-06-05", [
      { ...lowHemoglobin, value: 19, status: "risk" },
      { ...ferritin, status: null },
      row("tsh", 0.2, "watch", [0.4, 4], "µIU/mL"),
      { ...t4, status: null },
    ]);
    for (const [key, en, hi] of [
      ["anaemia_of_inflammation", "ferritin", "Ferritin"],
      ["subclinical_hypothyroidism", "free T4", "free T4"],
    ] as const) {
      const warning = trend([january, june], key)!;
      expect(warning).toMatchObject({
        change: "worsening",
        description: `A value in this pattern moved to the other side of the range. MediWise could not check ${en}.`,
        whatItSuggests: `MediWise could not check ${en}.`,
        askDoctor: ["What should I do about this result?"],
      });
      expect(patternText(warning, "hi")).toMatchObject({
        description: `इस पैटर्न में एक वैल्यू रेंज की दूसरी ओर चली गई। MediWise ${hi} की जाँच नहीं कर सका।`,
        whatItSuggests: `MediWise ${hi} की जाँच नहीं कर सका।`,
        askDoctor: ["इस नतीजे के बारे में मुझे क्या करना चाहिए?"],
      });
    }
  });

  test("a June ferritin flag leaves the cleared anaemia text unchanged in English and Hindi", () => {
    const january = visit("a", "2026-01-05", [{ ...lowHemoglobin, value: 10 }, highCrp, ferritin]);
    const june = (ferritinRow: VisitMarker) =>
      visit("b", "2026-06-05", [
        row("hemoglobin", 14, "optimal", [13, 17], "g/dL"),
        row("crp", 1, "optimal", [0, 5], "mg/L"),
        ferritinRow,
      ]);
    const key = "anaemia_of_inflammation";
    const normal = trend([january, june(ferritin)], key)!;
    const flagged = trend([january, june({ ...ferritin, status: null })], key)!;
    expect(normal.change).toBe("cleared");
    expect(flagged.change).toBe("cleared");
    const locales = ["en", "hi"] as const;
    expect(locales.map((locale) => patternText(flagged, locale))).toEqual(
      locales.map((locale) => patternText(normal, locale)),
    );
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

  test("a further fall in critical calcium worsens a retained low calcium match", () => {
    const calcium = (value: number) => row("calcium", value, "risk", [null, null], "mg/dL");
    const visits = [
      visit("a", "2026-01-05", [lowVitaminD, calcium(5.5)]),
      visit("b", "2026-03-05", [calcium(5)]),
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

describe("clearance evidence", () => {
  const watchHoma = row("homa_ir", 2.5, "watch", [null, 2], "index");
  const normalHoma = row("homa_ir", 1.5, "optimal", [null, 2], "index");

  test("a clearance reports its key and the readings of both visits once", () => {
    const onClearance = vi.fn();
    const visits = [visit("a", "2026-06-10", [watchHoma]), visit("b", "2026-06-11", [normalHoma])];
    buildPatternTrends(visits, onClearance);
    expect(onClearance.mock.calls).toMatchObject([
      [
        "insulin_resistance",
        [
          { reportId: "a", row: watchHoma },
          { reportId: "b", row: normalHoma },
        ],
      ],
    ]);
  });

  test("the ratio contributes both markers only to the state that can use it", () => {
    const onClearance = vi.fn();
    const hdl = row("hdl_cholesterol", 65, "optimal", [40, null], "mg/dL");
    const triglycerides = row("triglycerides", 130, "optimal", [null, 150], "mg/dL");
    const visits = [
      visit("a", "2026-06-10", [watchHoma, hdl]),
      visit("b", "2026-06-11", [normalHoma, triglycerides, hdl]),
    ];
    buildPatternTrends(visits, onClearance);
    expect(onClearance.mock.calls).toMatchObject([
      [
        "insulin_resistance",
        [
          { reportId: "a", row: watchHoma },
          { reportId: "b", row: normalHoma },
          { reportId: "b", row: triglycerides },
          { reportId: "b", row: hdl },
        ],
      ],
    ]);
  });

  test("an active pattern reports no clearance evidence", () => {
    const onClearance = vi.fn();
    const visits = [visit("a", "2026-06-10", [watchHoma]), visit("b", "2026-06-11", [watchHoma])];
    expect(buildPatternTrends(visits, onClearance)).toMatchObject([
      { key: "insulin_resistance", change: "stable" },
    ]);
    expect(onClearance).not.toHaveBeenCalled();
  });
});

describe("cleared patterns use the earlier readings for their text", () => {
  const normalHb = row("hemoglobin", 14, "optimal", [13, 17], "g/dL");
  const normalCrp = row("crp", 1, "optimal", [0, 5], "mg/L");

  function withheld(rawName: string, value: number, unit: string) {
    const result = runEngine({
      profile: { sex: "male", ageYears: 35, ancestry: "unknown" },
      values: [{ rawName, value, unit, flag: "low" }],
    }).markers[0]!;
    expect(result.status).toBe("unknown");
    const { optimalLow, optimalHigh } = result.calibrated!;
    return row(
      result.markerKey,
      Number(result.value),
      null,
      [optimalLow, optimalHigh],
      result.unit,
    );
  }

  function onlyTrend(visits: AttentionVisit[], key: string, change: "stable" | "cleared") {
    const results = buildPatternTrends(visits);
    expect(results.map((result) => result.key)).toEqual([key]);
    expect(results[0]!.change).toBe(change);
    return results[0]!;
  }

  function clearedAnaemia(earlier: VisitMarker, repeat: VisitMarker[]) {
    const visits = [
      visit("a", "2026-01-05", [earlier]),
      visit("b", "2026-02-05", [lowHemoglobin, highCrp]),
      visit("c", "2026-06-05", [normalHb, normalCrp, ...repeat]),
    ];
    const result = onlyTrend(visits, "anaemia_of_inflammation", "cleared");
    expect(result).toMatchObject({
      severity: "risk",
      matched: [
        { markerKey: "ferritin", value: 80, unit: "ng/mL", reportId: "a" },
        { markerKey: "hemoglobin", value: 11, unit: "g/dL", reportId: "b" },
        { markerKey: "crp", value: 12, unit: "mg/L", reportId: "b" },
      ],
    });
    return result;
  }

  describe.each(["checked", "withheld", "missing"])("with a %s repeat", (repeat) => {
    function later(reading: VisitMarker): VisitMarker[] {
      if (repeat === "missing") return [];
      return [repeat === "withheld" ? { ...reading, status: null } : reading];
    }

    test("checked earlier ferritin keeps ordinary anaemia text in English and Hindi", () => {
      const result = clearedAnaemia(ferritin, later({ ...ferritin, value: 90 }));
      const english = {
        description: "Low haemoglobin with high CRP while ferritin is not low.",
        whatItSuggests:
          "Inflammation may stop your body from using its iron stores. This can lower haemoglobin even when ferritin is not low.",
      };
      expect.soft(result).toMatchObject(english);
      expect.soft(patternText(result, "en")).toMatchObject(english);
      expect.soft(patternText(result, "hi")).toMatchObject({
        description: "कम हीमोग्लोबिन और ज़्यादा CRP, जबकि Ferritin कम नहीं है।",
        whatItSuggests:
          "सूजन आपके शरीर को आयरन का भंडार इस्तेमाल करने से रोक सकती है। इससे हीमोग्लोबिन घट सकता है, भले ही Ferritin कम न हो।",
      });
    });

    test("withheld ferritin keeps low haemoglobin, high CRP and one warning per field", () => {
      const first = withheld("Ferritin", 80, "ng/mL");
      const result = clearedAnaemia(first, later({ ...ferritin, value: 90 }));
      const english = {
        description: "Low haemoglobin with high CRP. MediWise could not check ferritin.",
        whatItSuggests:
          "Inflammation may stop your body from using its iron stores. MediWise could not check ferritin.",
      };
      expect.soft(result).toMatchObject(english);
      expect.soft(patternText(result, "en")).toMatchObject(english);
      expect.soft(patternText(result, "hi")).toMatchObject({
        description: "कम हीमोग्लोबिन और ज़्यादा CRP। MediWise Ferritin की जाँच नहीं कर सका।",
        whatItSuggests:
          "सूजन आपके शरीर को आयरन का भंडार इस्तेमाल करने से रोक सकती है। MediWise Ferritin की जाँच नहीं कर सका।",
      });
    });
  });

  test.each([
    { earlier: "missing", rows: [] },
    { earlier: "null without bounds", rows: [row("ferritin", 80, null, [null, null], "ng/mL")] },
  ])("no pattern clears when earlier ferritin is $earlier", ({ rows }) => {
    const visits = [
      visit("a", "2026-01-05", [lowHemoglobin, highCrp, ...rows]),
      visit("b", "2026-06-05", [normalHb, normalCrp, ferritin]),
    ];
    expect(buildPatternTrends(visits)).toEqual([]);
  });

  test("a ferritin flag alone leaves the anaemia pattern active", () => {
    const visits = [
      visit("a", "2026-01-05", [lowHemoglobin, highCrp, ferritin]),
      visit("b", "2026-06-05", [{ ...ferritin, status: null }]),
    ];
    const result = onlyTrend(visits, "anaemia_of_inflammation", "stable");
    expect(result.description).toContain("MediWise could not check ferritin.");
    const hi = patternText(result, "hi");
    expect(hi.description).toContain("MediWise Ferritin की जाँच नहीं कर सका।");
  });

  test("a withheld CRP exit cannot clear anaemia when ferritin was withheld", () => {
    const visits = [
      visit("a", "2026-01-05", [lowHemoglobin, highCrp, { ...ferritin, status: null }]),
      visit("b", "2026-06-05", [{ ...normalCrp, status: null }]),
    ];
    const result = onlyTrend(visits, "anaemia_of_inflammation", "stable");
    expect(result.matched).toContainEqual(
      expect.objectContaining({ markerKey: "crp", value: 12, reportId: "a" }),
    );
  });

  test("a withheld ferritin exit alone cannot clear iron deficiency", () => {
    const visits = [
      visit("a", "2026-01-05", [
        row("ferritin", 8, "risk", [45, 200], "ng/mL"),
        lowHemoglobin,
        row("mcv", 72, "risk", [83, 101], "fL"),
      ]),
      visit("b", "2026-06-05", [{ ...ferritin, status: null }]),
    ];
    const result = onlyTrend(visits, "iron_deficiency_anaemia", "stable");
    expect(result.matched).toContainEqual(
      expect.objectContaining({ markerKey: "ferritin", value: 8, reportId: "a" }),
    );
  });

  test("a later flag preserves the earlier low ferritin in cleared iron deficiency", () => {
    const visits = [
      visit("a", "2026-01-05", [
        row("ferritin", 8, "risk", [45, 200], "ng/mL"),
        lowHemoglobin,
        row("mcv", 72, "risk", [83, 101], "fL"),
      ]),
      visit("b", "2026-06-05", [
        { ...ferritin, status: null },
        normalHb,
        row("mcv", 85, "optimal", [83, 101], "fL"),
      ]),
    ];
    const result = onlyTrend(visits, "iron_deficiency_anaemia", "cleared");
    expect(patternText(result, "en").description).toContain("Low ferritin");
    expect(patternText(result, "hi").description).toContain("कम Ferritin");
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

test("held-only reports preserve worsening without carrying over improvement or clearance", () => {
  const first = visit("a", "2026-01-01", [homocysteine(18), b12(300)]);
  const worse = visit("b", "2026-01-02", [homocysteine(22)]);
  const better = visit("b", "2026-01-02", [homocysteine(15)]);
  const cleared = visit("b", "2026-01-02", [b12(520)]);
  const count = row("wbc_count", 8, null, [4, 11], "10^3/µL");
  const held = visit("c", "2026-01-03", [count]);
  const extra = visit("d", "2026-01-04", [
    row("neutrophils_pct", 4000, null, [null, null], "/cu.mm"),
  ]);
  const change = (...later: AttentionVisit[]) => trend([first, ...later], "b12_deficiency")?.change;
  expect(change(worse, held, extra)).toBe("worsening");
  expect(change(better, held)).toBe("stable");
  expect(change(cleared, held)).toBeUndefined();
  for (const markers of [[], [count, ferritin], [{ ...ferritin, status: null }]]) {
    expect(change(worse, { ...held, markers })).toBe("stable");
  }
});

describe("a held-only report preserves the last pattern and its evidence", () => {
  const held = visit("c", "2026-01-03", [row("wbc_count", 8000, null, [null, null], "/cu.mm")]);

  test("a rounded glucose change keeps the stable pattern and earlier reading", () => {
    const first = visit("a", "2026-01-01", [
      row("glucose_fasting", 99.4, "watch", [70, 99], "mg/dL"),
    ]);
    const next = visit("b", "2026-01-02", [
      row("glucose_fasting", 99, "optimal", [70, 99], "mg/dL"),
    ]);
    expect(trend([first, next, held], "prediabetes")).toMatchObject({
      change: "stable",
      matched: [{ markerKey: "glucose_fasting", value: 99.4, reportId: "a" }],
    });
  });

  test("a new B12 pattern stays new", () => {
    const first = visit("a", "2026-01-01", [{ ...homocysteine(8), status: "optimal" }, b12(300)]);
    const next = visit("b", "2026-01-02", [homocysteine(18)]);
    expect(trend([first, next, held], "b12_deficiency")?.change).toBe("new");
  });

  test("one readable report still has no change label", () => {
    const first = visit("a", "2026-01-01", [homocysteine(18), b12(300)]);
    expect(trend([first, held], "b12_deficiency")?.change).toBeNull();
  });

  test("a worsening bone pattern retains the calcium reading that crossed the range", () => {
    const calcium = row("calcium", 8.3, "watch", [8.6, 10.2], "mg/dL");
    const first = visit("a", "2026-01-01", [lowVitaminD, highPth, calcium]);
    const next = visit("b", "2026-01-02", [{ ...calcium, value: 10.5 }]);
    const result = trend([first, next, held], "vitamin_d_bone");
    expect(result?.change).toBe("worsening");
    expect(result?.matched).toContainEqual(
      expect.objectContaining({ markerKey: "calcium", value: 10.5, reportId: "b" }),
    );
    expect(result).toEqual(trend([first, next], "vitamin_d_bone"));
  });
});

test.each([
  ["b12_deficiency", "homocysteine", "vitamin_b12"],
  ["iron_deficiency_anaemia", "ferritin", "hemoglobin", "mcv"],
  ["anaemia_of_inflammation", "hemoglobin", "ferritin", "crp"],
  ["subclinical_hypothyroidism", "tsh", "free_t4"],
  ["overt_hypothyroidism", "free_t4", "tsh"],
  ["hyperthyroidism", "tsh", "free_t4"],
  ["metabolic_lipid_triad", "glucose_fasting", "triglycerides", "hdl_cholesterol"],
  ["insulin_resistance", "homa_ir"],
  ["prediabetes", "glucose_fasting"],
  ["fatty_liver_signal", "alt", "ggt", "triglycerides"],
  ["kidney_watch", "egfr", "urine_acr"],
  ["vitamin_d_bone", "calcium", "vitamin_d"],
  ["vitamin_d_bone", "alp", "vitamin_d"],
  ["metabolic_lipid_triad", "hdl_cholesterol", "triglycerides", "glucose_fasting"],
  ["haemoconcentration", "hematocrit", "bun"],
  ["inflammation_signal", "esr", "crp"],
  ["gout_risk", "uric_acid"],
] as const)("%s checks the direction when %s crosses to risk", (key, markerKey, ...others) => {
  const low = ["hemoglobin", "mcv", "egfr", "calcium", "vitamin_d", "hdl_cholesterol"];
  if (key === "iron_deficiency_anaemia") low.push("ferritin");
  if (key === "hyperthyroidism") low.push("tsh");
  if (key === "overt_hypothyroidism") low.push("free_t4");
  const before = [markerKey, ...others].map((name) => {
    const unit = catalogByKey.get(name)!.unit;
    if (name === "vitamin_b12") return b12(300);
    if (key === "subclinical_hypothyroidism" && name === "free_t4") {
      return row(name, 15, "optimal", [10, 20], unit);
    }
    return row(name, low.includes(name) ? 7 : 23, "watch", [10, 20], unit);
  });
  const value = low.includes(markerKey) ? 40 : 4;
  const after = before.map((item): VisitMarker => {
    if (item.markerKey === markerKey) return { ...item, value, status: "risk" };
    if (item.markerKey === "vitamin_b12") return b12(520);
    if (key === "subclinical_hypothyroidism" || key === "anaemia_of_inflammation") {
      return { ...item, value: 7, status: "watch" };
    }
    return { ...item, value: 15, status: "optimal" };
  });
  const visits = [visit("a", "2026-01-01", before), visit("b", "2026-02-01", after)];
  if (["homocysteine", "homa_ir", "alt", "egfr", "esr", "uric_acid"].includes(markerKey)) {
    expect(trend(visits, key)?.change).toBe("cleared");
    return;
  }
  expect(trend(visits, key)).toMatchObject({
    change: "worsening",
    matched: expect.arrayContaining([expect.objectContaining({ markerKey, value, reportId: "b" })]),
  });
});

test.each([
  [200, 200, 70, 100],
  [180, 140, 60, 62],
])("TG %i to %i and HDL above %i at %i clear the ratio signal", (from, to, high, value) => {
  const tg = row("triglycerides", from, "risk", [50, 150], "mg/dL");
  const hdl = row("hdl_cholesterol", 35, "risk", [40, high], "mg/dL");
  const visits = [
    visit("a", "2026-01-01", [tg, hdl]),
    visit("b", "2026-02-01", [
      { ...tg, value: to, status: to > 150 ? "risk" : "optimal" },
      { ...hdl, value },
    ]),
  ];
  expect(trend(visits, "insulin_resistance")?.change).toBe("cleared");
});

test("low uric acid on a lab range clears the gout pattern when sex is other", () => {
  const visits = [8, 3.2].map((value, index) => {
    const result = runEngine({
      profile: { sex: "other", ageYears: 35, ancestry: "unknown" },
      values: [{ rawName: "Uric acid", value, unit: "mg/dL", labLow: 3.5, labHigh: 7 }],
    }).markers[0]!;
    expect(result).toMatchObject({ status: "risk", calibrated: { source: "lab" } });
    return visit(String(index), `2026-0${index + 1}-01`, [
      row(result.markerKey, value, "risk", [3.5, 7], result.unit),
    ]);
  });
  expect(trend(visits, "gout_risk")?.change).toBe("cleared");
});

describe.each([
  ["BUN", "bun", 27, 4.8, 5, 30],
  ["Urea", "blood_urea", 58, 9, 10, 60],
] as const)("%s in the haemoconcentration pattern", (rawName, key, high, low, watch, higher) => {
  function readings(hematocrit: number, value: number) {
    const output = runEngine({
      profile: { sex: "male", ageYears: 35, ancestry: "unknown" },
      values: [
        { rawName: "Hematocrit", value: hematocrit, unit: "%" },
        { rawName, value, unit: "mg/dL" },
      ],
    });
    return output.markers.map((result) =>
      row(
        result.markerKey,
        Number(result.value),
        result.status === "unknown" ? null : result.status,
        [result.calibrated?.optimalLow ?? null, result.calibrated?.optimalHigh ?? null],
        result.unit,
      ),
    );
  }

  function history(hematocrit: number, value: number) {
    return [
      visit("a", "2026-01-01", readings(55, high)),
      visit("b", "2026-02-01", readings(hematocrit, value)),
    ];
  }

  test("normal haematocrit clears the high pattern and retains the low marker warning", () => {
    const visits = history(45, low);
    expect(trend(visits, "haemoconcentration")?.change).toBe("cleared");
    expect(buildAttention(visits)).toContainEqual(
      expect.objectContaining({
        markerKey: key,
        value: low,
        group: "risk",
        direction: "worsening",
      }),
    );
    expect(trend(history(45, watch), "haemoconcentration")?.change).toBe("cleared");
  });

  test("high haematocrit keeps the warning for a low swing or a further rise", () => {
    expect(trend(history(55, low), "haemoconcentration")?.change).toBe("worsening");
    expect(trend(history(56, higher), "haemoconcentration")?.change).toBe("worsening");
  });
});
