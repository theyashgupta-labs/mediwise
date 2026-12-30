import { describe, expect, test } from "vitest";
import fullPanel from "../fixtures/full-panel.json";
import auHba1cDual from "../fixtures/intl-au-hba1c-dual.json";
import deDecimalComma from "../fixtures/intl-de-decimal-comma.json";
import ukNhsAppStyle from "../fixtures/intl-uk-nhs-app-style.json";
import usQuestStyle from "../fixtures/intl-us-quest-style.json";
import lipidOnly from "../fixtures/lipid-only.json";
import thyroidOnly from "../fixtures/thyroid-only.json";
import unknownUnits from "../fixtures/unknown-units.json";
import verdictReadings from "../fixtures/verdict-readings.json";
import {
  ancestrySchema,
  assessMeasurements,
  assessReport,
  derived,
  findMarker,
  localizeVerdict,
  patternText,
  markers,
  restoreReportFindings,
  runEngine,
  storedDeviation,
  trendDirection,
  verdictCaveats,
  type EngineInput,
} from "./index.js";

const fixtures = {
  "full-panel": fullPanel,
  "lipid-only": lipidOnly,
  "thyroid-only": thyroidOnly,
  "unknown-units": unknownUnits,
  "intl-us-quest-style": usQuestStyle,
  "intl-uk-nhs-app-style": ukNhsAppStyle,
  "intl-de-decimal-comma": deDecimalComma,
  "intl-au-hba1c-dual": auHba1cDual,
} as Record<string, EngineInput>;

const international = Object.keys(fixtures).filter((name) => name.startsWith("intl-"));

const full = fixtures["full-panel"]!;

function withValue(input: EngineInput, rawName: string, value: number): EngineInput {
  return {
    ...input,
    values: input.values.map((item) => (item.rawName === rawName ? { ...item, value } : item)),
  };
}

describe("fixtures", () => {
  test.each(Object.keys(fixtures))("%s matches its expected output", async (name) => {
    const output = runEngine(fixtures[name]!);
    await expect(`${JSON.stringify(output, null, 2)}\n`).toMatchFileSnapshot(
      `../fixtures/${name}.expected.json`,
    );
  });

  test("the full panel gives a tier, 5 move-first entries, every follow-up kind and unmeasured markers", () => {
    const output = runEngine(full);
    expect(output.score.overall).toBeGreaterThan(0);
    expect(output.score.tier).toBeDefined();
    expect(output.moveFirst).toHaveLength(5);
    expect(new Set(output.followUps.map((item) => item.kind))).toEqual(
      new Set(["supplement", "retest", "measure"]),
    );
    expect(output.unmeasured.length).toBeGreaterThan(0);
  });

  test.each(international)(
    "every printed name of %s maps by alias, except a bare GLUCOSE",
    (name) => {
      const unmapped = fixtures[name]!.values.filter(
        (value) => !findMarker(value.rawName, value.panel, value.value),
      );
      expect(unmapped.map((value) => value.rawName)).toEqual(
        name === "intl-us-quest-style" ? ["GLUCOSE"] : [],
      );
    },
  );

  test("HbA1c printed in percent and in mmol/mol scores once, in percent", () => {
    const hba1c = runEngine(fixtures["intl-au-hba1c-dual"]!).markers.filter(
      (item) => item.markerKey === "hba1c",
    );
    expect(hba1c).toEqual([expect.objectContaining({ value: 6.6, unit: "%", status: "risk" })]);
  });

  test("HbA1c in mmol/mol converts with the NGSP equation, never a glucose factor", () => {
    const hba1c = runEngine(fixtures["intl-uk-nhs-app-style"]!).markers.find(
      (item) => item.markerKey === "hba1c",
    );
    expect(hba1c).toMatchObject({ value: 6.2, unit: "%" });
  });

  test("a US BUN stays BUN and a UK or German urea stays urea", () => {
    const keys = (name: string) => runEngine(fixtures[name]!).markers.map((item) => item.markerKey);
    expect(keys("intl-us-quest-style")).toContain("bun");
    expect(keys("intl-us-quest-style")).not.toContain("blood_urea");
    expect(keys("intl-uk-nhs-app-style")).toContain("blood_urea");
    expect(keys("intl-de-decimal-comma")).toContain("blood_urea");
    expect(keys("intl-uk-nhs-app-style")).not.toContain("bun");
  });

  test("the unknown-units panel marks unknown units and keeps unmapped names", () => {
    const output = runEngine(fixtures["unknown-units"]!);
    const unknown = output.markers.filter((item) => item.status === "unknown");
    expect(unknown.map((item) => item.markerKey).sort()).toEqual([
      "hba1c",
      "hemoglobin",
      "lipoprotein_a",
      "vitamin_d",
    ]);
    expect(output.unmapped.map((item) => item.rawName)).toEqual([
      "Serum Zonulin",
      "Lab Remark Index",
    ]);
  });
});

test.each([6, 21])("critical hemoglobin %i ranks ahead of six other risks", (value) => {
  const output = runEngine({
    profile: { ageYears: 30, sex: "other", ancestry: "unknown" },
    values: [
      { rawName: "Fasting glucose", value: 160, unit: "mg/dL" },
      { rawName: "HbA1c", value: 8, unit: "%" },
      { rawName: "Sodium", value: 130, unit: "mmol/L" },
      { rawName: "Potassium", value: 5.9, unit: "mmol/L" },
      { rawName: "Chloride", value: 115, unit: "mmol/L" },
      { rawName: "Calcium", value: 11, unit: "mg/dL" },
      { rawName: "Hemoglobin", value, unit: "g/dL", labLow: 17, labHigh: 13 },
    ],
  });
  expect(output.markers.filter(({ status }) => status === "risk")).toHaveLength(7);
  expect(output.moveFirst).toHaveLength(5);
  expect(output.moveFirst[0]?.markerKey).toBe("hemoglobin");
  expect(output.verdict).toContain("Hemoglobin is the one to move first.");
});

describe("printed weight and height ranges", () => {
  const profile = { ageYears: 30, sex: "male", ancestry: "unknown" } as const;
  const glucose = { rawName: "Fasting glucose", value: 90, unit: "mg/dL" };
  const weight = { rawName: "Weight", value: 73, unit: "kg" };
  const reversed = { ...weight, labLow: 80, labHigh: 60 };
  const height = { rawName: "Height", value: 166, unit: "cm" };

  test.each([
    { order: "weight alone", rows: [reversed] },
    { order: "weight first", rows: [reversed, weight] },
    { order: "weight second", rows: [weight, reversed] },
    { order: "unitless weight first", rows: [{ ...reversed, unit: undefined }, weight] },
    { order: "height second", rows: [height, { ...height, labLow: 180, labHigh: 150 }] },
  ])("a reversed range on $order prevents an all-clear", ({ rows }) => {
    const { verdict } = runEngine({ profile, values: [glucose, ...rows] });
    expect(verdict).toContain("Markers that we could not check: 1.");
    expect(verdict).toContain("Lab ranges that we could not read: 1.");
    expect(verdict).not.toContain("Nothing needs to move first");
  });

  test.each([
    { order: "single", rows: [weight] },
    { order: "repeated", rows: [weight, weight] },
  ])("a $order weight without a range keeps the all-clear", ({ rows }) => {
    expect(runEngine({ profile, values: [glucose, ...rows] }).verdict).toBe(
      "All 1 markers sit in your calibrated ranges. Nothing needs to move first.",
    );
  });
});

test("the TG/HDL ratio keeps the first HDL reading when a risk repeat replaces it", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const hdl = { rawName: "HDL cholesterol", unit: "mg/dL", labLow: 60, labHigh: 35 };
  const values = [
    { rawName: "Triglycerides", value: 120, unit: "mg/dL" },
    { ...hdl, value: 38 },
  ];
  const baseline = runEngine({ profile, values });
  const output = runEngine({ profile, values: [...values, { ...hdl, value: 75 }] });
  const ratio = baseline.derived.find(({ markerKey }) => markerKey === "tg_hdl_ratio");
  expect(ratio?.status).toBe("risk");
  expect(output.derived).toContainEqual(ratio);
  expect(output.markers).toContainEqual(
    expect.objectContaining({ markerKey: "hdl_cholesterol", value: 75, status: "risk" }),
  );
});

test("the B12 deficiency pattern keeps the first B12 reading when a risk repeat replaces it", () => {
  const b12 = { rawName: "Vitamin B12", unit: "pg/mL", labLow: 900, labHigh: 200 };
  const output = runEngine({
    profile: { ageYears: 12, sex: "other", ancestry: "unknown" },
    values: [
      { rawName: "Homocysteine", value: 20, unit: "µmol/L", labLow: 5, labHigh: 15 },
      { ...b12, value: 350 },
      { ...b12, value: 1000 },
    ],
  });
  expect(output.patterns.map(({ key }) => key)).toContain("b12_deficiency");
  expect(output.markers).toContainEqual(
    expect.objectContaining({ markerKey: "vitamin_b12", value: 1000, status: "risk" }),
  );
});

describe("printed ferritin ranges", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const ferritin = { rawName: "Ferritin", value: 50, unit: "ng/mL" };
  const reversed = { labLow: 30, labHigh: 13 };

  test.each([13, 20, 30])("a reversed range leaves ferritin %d unchecked", (value) => {
    const reading = { ...ferritin, value };
    const baseline = runEngine({ profile, values: [reading] });
    expect(baseline.markers[0]!.calibrated).toBeNull();

    const output = runEngine({ profile, values: [{ ...reading, ...reversed }] });
    expect(output.markers[0]).toMatchObject({
      markerKey: "ferritin",
      status: "unknown",
      calibrated: null,
      deviation: 0,
    });
    expect(output.markers[0]).not.toHaveProperty("labRange");
    expect(output.followUps.every(({ kind }) => kind === "measure")).toBe(true);
    expect(output.verdict).toBe(`${baseline.verdict} Lab ranges that we could not read: 1.`);
  });

  test.each([
    [5, -1],
    [50, 1],
  ])("ferritin %d outside both printed ends keeps its risk warning", (value, sign) => {
    const output = runEngine({ profile, values: [{ ...ferritin, value, ...reversed }] });
    const result = output.markers[0]!;
    expect(result.status).toBe("risk");
    expect(result.calibrated).toEqual({
      optimalLow: 30,
      optimalHigh: 13,
      watchLow: 30,
      watchHigh: 13,
      source: "lab",
    });
    expect(result).not.toHaveProperty("labRange");
    expect(result.deviation * sign).toBeGreaterThanOrEqual(0.001);
    expect(output.moveFirst[0]?.reason).toBe(`Ferritin is ${value} ng/mL.`);
    const followUps = output.followUps.filter(({ markerKey }) => markerKey === "ferritin");
    expect(followUps.map(({ kind }) => kind)).toEqual(["retest"]);
    expect(output.verdict).toContain("Lab ranges that we could not read: 1.");
    expect(output.verdict).not.toContain("Markers that we could not check:");
  });

  test.each([
    [12.9, 13, -1],
    [30.1, 30, 1],
  ])("ferritin %s µg/L stays outside after rounding to %i ng/mL", (value, rounded, sign) => {
    const output = runEngine({
      profile,
      values: [{ ...ferritin, unit: "µg/L", value, ...reversed }],
    });
    const result = output.markers[0]!;
    expect(result).toMatchObject({ status: "risk", value: rounded, unit: "ng/mL" });
    expect(result.deviation * sign).toBeGreaterThanOrEqual(0.001);
    const stored = {
      markerKey: result.markerKey,
      status: "risk" as const,
      calibratedLow: result.calibrated!.optimalLow,
      calibratedHigh: result.calibrated!.optimalHigh,
    };
    expect(storedDeviation(stored, rounded) * sign).toBeGreaterThanOrEqual(0.001);
  });

  test("a converted iron result retains the reversed bounds in the catalog unit", () => {
    const output = runEngine({
      profile,
      values: [{ rawName: "Iron", value: 10, unit: "µmol/L", ...reversed }],
    });
    expect(output.markers[0]).toMatchObject({
      value: 56,
      unit: "µg/dL",
      status: "risk",
      calibrated: { optimalLow: 168, optimalHigh: 73, watchLow: 168, watchHigh: 73, source: "lab" },
    });
    expect(output.markers[0]).not.toHaveProperty("labRange");
  });

  test.each([30, 30.3])("ferritin %s stays at risk when both bounds round to 30", (value) => {
    const { markers } = runEngine({
      profile,
      values: [{ ...ferritin, unit: "µg/L", value, labLow: 30.2, labHigh: 30.1 }],
    });
    const result = markers[0]!;
    expect(result.status).toBe("risk");
    expect(result.calibrated!.optimalLow).toBeGreaterThan(result.calibrated!.optimalHigh!);
    expect(Math.sign(result.deviation)).toBe(value === 30 ? -1 : 1);
  });

  test.each([13.1, 29.9])("rounding ferritin %s onto an end cannot create risk", (value) => {
    const output = runEngine({
      profile,
      values: [{ ...ferritin, unit: "µg/L", value, ...reversed }],
    });
    expect(output.markers[0]).toMatchObject({ status: "unknown", calibrated: null, deviation: 0 });
  });

  test("a reversed range leaves the catalog assessment unchanged", () => {
    const adult = { ...profile, sex: "female" } as const;
    const baseline = runEngine({ profile: adult, values: [ferritin] });
    expect(baseline.markers[0]!.calibrated).not.toBeNull();
    expect(runEngine({ profile: adult, values: [{ ...ferritin, ...reversed }] })).toStrictEqual(
      baseline,
    );
  });

  test.each([
    { unit: "µg/L", expectedUnit: "ng/mL" },
    { unit: "furlongs", expectedUnit: "furlongs" },
  ])("a reversed range in $unit is dropped before rounding", ({ unit, expectedUnit }) => {
    const output = runEngine({
      profile,
      values: [{ ...ferritin, unit, labLow: 30.2, labHigh: 30.1 }],
    });
    expect(output.markers[0]!.unit).toBe(expectedUnit);
    expect(output.markers[0]).not.toHaveProperty("labRange");
  });

  test.each([
    { bounds: { labLow: 30 }, low: 30, high: null, status: "optimal" },
    { bounds: { labHigh: 30 }, low: null, high: 30, status: "risk" },
  ])("a one-sided range $bounds keeps its printed bound", ({ bounds, low, high, status }) => {
    const output = runEngine({ profile, values: [{ ...ferritin, ...bounds }] });
    expect(output.markers[0]).toMatchObject({ status, labRange: { low, high } });
  });

  test.each([
    { value: 20, status: "risk", deviation: -Infinity, kinds: ["supplement", "retest"] },
    { value: 30, status: "optimal", deviation: 0, kinds: [] },
    { value: 50, status: "risk", deviation: Infinity, kinds: ["retest"] },
  ])("equal bounds keep ferritin $value at $status", ({ value, status, deviation, kinds }) => {
    const output = runEngine({
      profile,
      values: [{ ...ferritin, value, labLow: 30, labHigh: 30 }],
    });
    expect(output.markers[0]).toMatchObject({ status, labRange: { low: 30, high: 30 }, deviation });
    const followUps = output.followUps.filter((item) => item.markerKey === "ferritin");
    expect(followUps.map((item) => item.kind)).toEqual(kinds);
  });
});

describe("runEngine", () => {
  test("moving one value from optimal to risk changes the score, verdict and ranking", () => {
    const before = runEngine(full);
    const after = runEngine(withValue(full, "S. Creatinine", 2.4));
    expect(before.markers.find((item) => item.markerKey === "creatinine")?.status).toBe("optimal");
    expect(after.markers.find((item) => item.markerKey === "creatinine")?.status).toBe("risk");
    expect(after.score.overall).toBeLessThan(before.score.overall);
    expect(after.verdict).not.toBe(before.verdict);
    expect(after.moveFirst).not.toEqual(before.moveFirst);
    expect(after.moveFirst[0]?.markerKey).toBe("creatinine");
  });

  test("a panel with no issues says nothing needs to move first", () => {
    const output = runEngine({
      profile: { ageYears: 30, sex: "female", ancestry: "european" },
      values: [{ rawName: "TSH", value: 2, unit: "µIU/mL" }],
    });
    expect(output.verdict).toBe(
      "All 1 markers sit in your calibrated ranges. Nothing needs to move first.",
    );
    expect(output.moveFirst).toEqual([]);
  });

  test("an optimal TSH and an unmapped name leave one marker unchecked", () => {
    const output = runEngine({
      profile: { ageYears: 30, sex: "female", ancestry: "european" },
      values: [
        { rawName: "TSH", value: 2, unit: "µIU/mL" },
        { rawName: "Serum Zonulin", value: 12, unit: "ng/mL" },
      ],
    });
    expect(output.verdict).toBe(
      "1 of 1 markers sit in your calibrated ranges. Markers that we could not check: 1.",
    );
  });

  test("a panel of unknown units says nothing could be checked and scores 0", () => {
    const output = runEngine({
      profile: { ageYears: 30, sex: "female", ancestry: "european" },
      values: [{ rawName: "TSH", value: 2, unit: "bananas" }],
    });
    expect(output.verdict).toBe(
      "We could not check any marker on this report against a calibrated range.",
    );
    expect(output.score).toMatchObject({ overall: 0, tier: "bronze", capped: true });
  });

  test("a text result adds to the score only when a catalog rule gives it a status", () => {
    const profile = { ageYears: 30, sex: "female", ancestry: "european" } as const;
    const tsh = { rawName: "TSH", value: 2, unit: "µIU/mL" };
    const base = runEngine({ profile, values: [tsh] });
    const unruled = runEngine({
      profile,
      values: [
        tsh,
        { rawName: "Urine Colour", value: "Pale yellow" },
        { rawName: "Crystals", value: "Absent" },
      ],
    });
    const ruled = runEngine({ profile, values: [tsh, { rawName: "HBsAg", value: "Reactive" }] });
    expect(unruled.score).toEqual(base.score);
    expect(unruled.markers.map((item) => item.status)).toEqual(["optimal", "unknown", "unknown"]);
    expect(unruled.verdict).toBe(
      "1 of 1 markers sit in your calibrated ranges. Markers that we could not check: 2.",
    );
    expect(ruled.score.byCategory.other).toBe(20);
    expect(ruled.moveFirst).toEqual([
      {
        markerKey: "hbsag",
        severity: "critical",
        reason: "Hepatitis B surface antigen is Reactive.",
      },
    ]);
  });

  test("a reactive text result gets the follow-up written for its rule, not the numeric retest", () => {
    const profile = { ageYears: 30, sex: "female", ancestry: "european" } as const;
    const output = runEngine({
      profile,
      values: [
        { rawName: "HBsAg", value: "Reactive" },
        { rawName: "HCV, IgG", value: "REACTIVE" },
      ],
    });
    const followUps = output.followUps.filter((item) => item.kind === "retest");
    expect(followUps.map(({ markerKey, why, next }) => ({ markerKey, why, next }))).toEqual([
      {
        markerKey: "hbsag",
        why: "HBsAg is reactive. This result can mean that the hepatitis B virus is in your blood now.",
        next: "Ask your doctor about a confirmatory test. Do not start treatment before your doctor confirms the result.",
      },
      {
        markerKey: "hcv_antibody",
        why: "Anti-HCV is reactive. This result shows that you had the hepatitis C virus at some time.",
        next: "Ask your doctor about an HCV RNA test. This test shows if the virus is in your blood now.",
      },
    ]);
    for (const { title, why } of followUps) expect(`${title} ${why}`).not.toMatch(/calibrated/);
  });

  test("a low anti-HBs text result gets the follow-up written for its watch rule", () => {
    const profile = { ageYears: 30, sex: "female", ancestry: "european" } as const;
    const output = runEngine({ profile, values: [{ rawName: "Anti-HBs Titre", value: "<2.0" }] });
    expect(output.markers[0]?.status).toBe("watch");
    expect(output.followUps.filter((item) => item.markerKey === "anti_hbs")).toEqual([
      expect.objectContaining({
        kind: "retest",
        why: "Your hepatitis B antibody level is low. Anti-HBs below 10 mIU/mL can mean that you are not protected against hepatitis B.",
        next: "Ask your doctor about a booster dose.",
      }),
    ]);
  });

  test("a numeric watch result still gets no follow-up", () => {
    const profile = { ageYears: 30, sex: "female", ancestry: "european" } as const;
    const output = runEngine({
      profile,
      values: [{ rawName: "Anti-HBs Titre", value: 5, unit: "mIU/mL" }],
    });
    expect(output.markers[0]?.status).toBe("watch");
    expect(output.followUps.filter((item) => item.markerKey === "anti_hbs")).toEqual([]);
  });

  test("urine lines in a urine panel take urine markers, while the same names in blood panels keep blood markers", () => {
    const profile = { ageYears: 38, sex: "male", ancestry: "south_asian" } as const;
    const urine = "Urine Routine And Microscopy*";
    const output = runEngine({
      profile,
      values: [
        {
          rawName: "RBC Count",
          panel: "Complete Haemogram, Peripheral Smear and ESR,EDTA",
          value: 5.53,
          unit: "mill/µL",
        },
        {
          rawName: "Bilirubin (Total)",
          panel: "Liver Function Test (LFT)*, Serum",
          value: 0.913,
          unit: "mg/dL",
        },
        { rawName: "Bilirubin", panel: urine, value: "ABSENT" },
        { rawName: "Red Blood Cells (RBC)", panel: urine, value: "ABSENT" },
      ],
    });
    expect(output.markers.map((item) => item.markerKey)).toEqual([
      "rbc_count",
      "bilirubin_total",
      "urine_bilirubin",
      "urine_rbc",
    ]);
  });

  test("coverage below a quarter caps the score at 50", () => {
    const output = runEngine(fixtures["thyroid-only"]!);
    expect(output.score.coverage).toEqual({ measured: 1, core: 16, pct: 6 });
    expect(output.score.overall).toBeLessThanOrEqual(50);
    expect(output.score.capped).toBe(true);
  });
});

describe("white cell percentages and counts", () => {
  const profile = full.profile;
  const count = { rawName: "Neutrophils", value: 4.2, unit: "10^3/uL" };
  const percent = { rawName: "Neutrophils", value: 60, unit: "%" };
  const high = { ...count, rawName: "Absolute neutrophil count", value: 12 };
  const low = { ...count, value: 0.8 };

  test("an identical band percentage cannot clear an unread plain percentage", () => {
    const values = [
      { ...percent, value: 55, labLow: 70, labHigh: 40 },
      { rawName: "Neutrophils (Band)", value: 55, unit: "%", labLow: 40, labHigh: 70 },
    ];
    const { output, whiteCells } = assessReport({
      profile: { ageYears: 8, sex: "male", ancestry: "unknown" },
      values,
    });
    expect(output.markers).toMatchObject([{ markerKey: "neutrophils_pct", status: "unknown" }]);
    expect(whiteCells.get(1)?.status).toBe("unknown");
  });

  test("a doubtful urgent reading keeps a moved count unchecked in either order", () => {
    const hb = { rawName: "Hemoglobin", value: 5, unit: "g/dL", doubtfulRange: true };
    const moved = { ...count, labLow: 2, labHigh: 7 };
    for (const values of [
      [hb, moved],
      [moved, hb],
    ]) {
      const { whiteCells } = assessReport({
        profile: { ageYears: 30, sex: "other", ancestry: "unknown" },
        values,
      });
      expect(whiteCells.get(values.indexOf(moved))?.status).toBe("unknown");
    }
  });

  test("an unchecked first percentage keeps a child's optimal repeat unchecked", () => {
    const values = [
      { ...percent, value: 55, labLow: 70, labHigh: 40 },
      { ...percent, labLow: 40, labHigh: 70 },
    ];
    const { output, whiteCells } = assessReport({ profile: { ...profile, ageYears: 8 }, values });
    expect(output.markers).toMatchObject([{ value: 55, status: "unknown" }]);
    expect(whiteCells.get(0)).toMatchObject({ value: 55, status: "unknown" });
    expect(whiteCells.get(1)).toMatchObject({ value: 60, status: "unknown", calibrated: null });
    expect(output.verdict).toContain("Lab ranges that we could not read: 1.");
  });

  test.each([
    { ...count, value: 5, labLow: 2, labHigh: 7 },
    { ...count, rawName: "ANC", value: 5 },
  ])("an unchecked moved count still allows an optimal $rawName repeat", (repeat) => {
    const values = [{ ...count, value: 6.8 }, repeat];
    const { output, whiteCells } = assessReport({ profile, values });
    expect(output.markers).toMatchObject([{ value: 5, status: "optimal" }]);
    expect(whiteCells.get(0)?.status).toBe("unknown");
    expect(whiteCells.get(1)?.status).toBe("optimal");
  });

  const hemoglobin = { rawName: "Hemoglobin", value: 14, unit: "g/dL", labLow: 13, labHigh: 17 };

  test.each([
    ["other", "unknown"],
    ["male", "optimal"],
  ] as const)("a moved count needs a catalog range for hemoglobin with sex %s", (sex, status) => {
    const values = [hemoglobin, { ...count, labLow: 2, labHigh: 7 }];
    const output = runEngine({ profile: { ...profile, sex }, values });
    expect(output.markers).toMatchObject([
      { markerKey: "hemoglobin", status: "optimal" },
      { markerKey: "neutrophils_abs", status },
    ]);
    expect(output.verdict.includes("Nothing needs to move first")).toBe(status === "optimal");
  });

  test("lab-only optimal hemoglobin keeps its all-clear without a moved count", () => {
    const output = runEngine({ profile: { ...profile, sex: "other" }, values: [hemoglobin] });
    expect(output.markers).toMatchObject([{ status: "optimal", calibrated: { source: "lab" } }]);
    expect(output.verdict).toContain("Nothing needs to move first");
  });

  test.each([undefined, "neutrophils_abs"])(
    "a moved count with stored key %s stays unchecked when a printed flag is hidden",
    (markerKey) => {
      const clean = { ...count, markerKey, labLow: 2, labHigh: 7 };
      const flagged = { ...clean, labLow: 2, labHigh: 4 };
      const hemoglobin = { rawName: "Hemoglobin", value: 140, unit: "g/L", labLow: 145 };
      for (const values of [
        [flagged],
        [percent, flagged],
        [{ ...percent, value: 42, labLow: 45, labHigh: 75 }, clean],
        [hemoglobin, clean],
        [clean, { ...hemoglobin, value: 150 }, hemoglobin],
      ]) {
        const { output, whiteCells } = assessReport({ profile, values });
        const moved = values.findIndex((row) => row.unit === count.unit);
        expect(whiteCells.get(moved)).toMatchObject({
          markerKey: "neutrophils_abs",
          status: "unknown",
          calibrated: null,
          deviation: 0,
        });
        const primary = output.markers.find((row) => row.markerKey === "neutrophils_abs");
        expect(primary).toEqual(whiteCells.get(moved));
        expect(output.verdict).not.toContain("Nothing needs to move first");
      }
      const values = [percent, { ...flagged, labHigh: 5 }];
      expect(runEngine({ profile, values }).verdict).toContain("Nothing needs to move first");
    },
  );

  test("a hidden flag leaves moved watch and risk rows intact", () => {
    const values = [{ ...percent, value: 42, labLow: 45 }, { ...count, value: 8 }, low];
    const { output, whiteCells } = assessReport({ profile, values });
    expect(whiteCells.get(1)?.status).toBe("watch");
    expect(whiteCells.get(2)?.status).toBe("risk");
    expect(output.markers).toMatchObject([{ status: "optimal" }, { value: 0.8, status: "risk" }]);
  });

  test.each([
    "Atypical",
    "Reactive",
    "Band",
    "Immature",
    "Variant",
    "Abnormal",
    "Large",
    "Plasmacytoid",
  ])("%s lymphocytes neither move nor replace the differential", (qualifier) => {
    const rawName = `Lymphocytes (${qualifier})`;
    const values = [
      { rawName: "Lymphocytes", value: 30, unit: "%" },
      { rawName, value: 3, unit: "%" },
      { rawName, value: 2, unit: "10^3/uL" },
    ];
    expect(runEngine({ profile, values }).markers).toMatchObject([
      { markerKey: "lymphocytes_pct", value: 30, status: "optimal" },
    ]);
  });

  test.each([
    [{ ...percent, value: 82 }, { ...percent, value: 97 }, "risk"],
    [{ ...high, value: 8.1 }, { ...high, value: 0.1 }, "risk"],
    [low, high, "risk"],
    [{ ...count, labHigh: 4 }, { ...high, value: 4.2 }, "optimal"],
  ] as const)(
    "status then distance selects the primary in both orders (case $#)",
    (other, best, status) => {
      for (const values of [
        [other, best],
        [best, other],
      ]) {
        const output = runEngine({ profile, values });
        expect(output.markers).toMatchObject([{ value: best.value, status }]);
      }
    },
  );

  test("a flagged differential still stores a qualified repeat as unchecked", () => {
    const { whiteCells } = assessReport({
      profile,
      values: [
        { rawName: "Lymphocytes", value: 30, unit: "%", flag: "high" },
        { rawName: "Lymphocytes (Reactive)", value: 3, unit: "%" },
      ],
    });
    expect(whiteCells.get(1)).toMatchObject({
      markerKey: "lymphocytes_pct",
      value: 3,
      status: "unknown",
      calibrated: null,
    });
  });

  test("a displaced white cell stays in the printed rows without a duplicate reading", () => {
    const { output, whiteCells, readings } = assessReport({ profile, values: [low, high] });
    expect(output.markers).toMatchObject([{ value: 12, status: "risk" }]);
    expect(whiteCells.get(0)).toMatchObject({ value: 0.8, status: "risk" });
    expect(readings).toEqual([]);
  });

  test("both risk counts keep their own status in either order", () => {
    for (const values of [
      [low, high],
      [high, low],
    ]) {
      const { output, whiteCells } = assessReport({ profile, values });
      expect(output.markers).toMatchObject([{ value: 12, status: "risk" }]);
      expect(output.verdict).toContain("Absolute neutrophil count is the one to move first");
      expect(output.moveFirst).toMatchObject([{ markerKey: "neutrophils_abs" }]);
      values.forEach(({ value }, index) => {
        expect(whiteCells.get(index)).toMatchObject({ value, status: "risk" });
      });
    }
  });

  test("the worst repeat is primary and two normal counts keep the first", () => {
    for (const values of [
      [count, high],
      [percent, { ...percent, value: 90 }],
    ]) {
      expect(runEngine({ profile, values }).markers).toMatchObject([
        { value: values[1]!.value, status: "risk" },
      ]);
    }
    const values = [count, { ...count, value: 5 }].map((row) => ({ ...row, labHigh: 7 }));
    expect(runEngine({ profile, values }).markers).toMatchObject([{ value: 4.2 }]);
  });

  const cells = [
    ["Neutrophils", 60, 4.2],
    ["Lymphocytes", 30, 2],
    ["Monocytes", 6, 0.4],
    ["Eosinophils", 3, 0.2],
    ["Basophils", 0.5, 0.04],
  ] as const;

  test.each(cells)("%s keeps both normal results in either order", (rawName, pct, abs) => {
    const percent = { rawName, value: pct, unit: "%" };
    const count = { rawName, value: abs, unit: "10^3/uL", labLow: 0 };
    for (const values of [
      [percent, count],
      [count, percent],
    ]) {
      const output = runEngine({ profile, values });
      expect(output.markers).toMatchObject(
        values.map(({ value, unit }) => ({
          markerKey: `${rawName.toLowerCase()}_${unit === "%" ? "pct" : "abs"}`,
          value,
        })),
      );
      expect(output.verdict).toContain("Nothing needs to move first");
    }
  });

  test.each(cells)("high %s block the all-clear even on a repeat", (rawName, pct, abs) => {
    const percent = { rawName, value: pct, unit: "%" };
    const count = { rawName, value: abs, unit: "10^3/uL" };
    for (const first of [percent, count]) {
      for (const high of [
        { ...percent, value: 90 },
        { ...count, value: 10 },
      ]) {
        const output = runEngine({ profile, values: [first, high] });
        expect(output.markers).toHaveLength(first.unit === high.unit ? 1 : 2);
        expect(output.verdict).not.toContain("Nothing needs to move first");
      }
    }
  });

  test.each([
    ["Neutrophils %", "10^3/uL", "neutrophils_pct"],
    ["Neutrophils PERCENT", "10^3/uL", "neutrophils_pct"],
    ["Neutrophils Pct", "10^3/uL", "neutrophils_pct"],
    ["neutrophils_pct", "10^3/uL", "neutrophils_pct"],
    ["Neutrophils (Relative)", "10^3/uL", "neutrophils_pct"],
    ["Neutrophils", "thou/uL", "neutrophils_pct"],
    ["Neutrophils", undefined, "neutrophils_pct"],
    ["Absolute neutrophil count", "%", "neutrophils_abs"],
    ["Neutrophil Count (Absolute)", "%", "neutrophils_abs"],
    ["Neutrophil (Abs) count", "%", "neutrophils_abs"],
    ["ANC", "%", "neutrophils_abs"],
    ["Immature granulocytes", "%", "immature_granulocytes_abs"],
  ] as const)("%s with unit %s stays unchecked", (rawName, unit, markerKey) => {
    const output = runEngine({ profile, values: [{ rawName, value: 4.2, unit }] });
    expect(output.markers).toMatchObject([{ markerKey, status: "unknown" }]);
    expect(output.verdict).not.toContain("Nothing needs to move first");
  });

  test.each([
    ["Neutrophils", "Ascitic fluid"],
    ["Neutrophils", "CSF"],
    ["Neutrophils", "Pleural fluid"],
    ["Neutrophils", "BAL"],
    ["Neutrophils", "Bronchoalveolar lavage"],
    ["Neutrophils", "Ascites cell count"],
    ["Neutrophils", "Pericardial"],
    ["Neutrophils", "Effusion"],
    ["Neutrophils", "Joint"],
    ["Neutrophils", "Aspirate"],
    ["Neutrophils", "Drain"],
    ["Neutrophils", "Dialysis"],
    ["Neutrophils", "Dialysate"],
    ["Neutrophils", "Pus"],
    ["Neutrophils", "Paracentesis"],
    ["Neutrophils", "Thoracentesis"],
    ["Neutrophils", "Drainage"],
    ["Neutrophils", "Wound"],
    ["Neutrophils", "Abscess"],
    ["Neutrophils", "Swab"],
    ["Neutrophils", "Exudate"],
    ["Neutrophils", "Transudate"],
    ["Neutrophils", "Amniotic"],
    ["Neutrophils", "Cyst"],
    ["Neutrophils", "C.S.F. Examination"],
    ["Neutrophils", "Bone marrow"],
    ["Neutrophils (CSF)", undefined],
    ["Neutrophils (BAL)", undefined],
    ["Neutrophils (Pleural fluid)", undefined],
  ] as const)("%s in %s stays unchecked", (rawName, panel) => {
    const values = [{ rawName, value: 2500, unit: "cells/cumm", panel }];
    const output = runEngine({ profile, values });
    expect(output.markers).toMatchObject([{ markerKey: "neutrophils_pct", status: "unknown" }]);
    expect(output.verdict).not.toContain("Nothing needs to move first");
  });

  test.each(["CBC", "Differential count", "Differential Leucocyte Count", "Peripheral smear"])(
    "%s keeps the blood count conversion",
    (panel) => {
      const values = [{ rawName: "Neutrophils", value: 2500, unit: "cells/cumm", panel }];
      expect(runEngine({ profile, values }).markers).toMatchObject([
        { markerKey: "neutrophils_abs", value: 2.5 },
      ]);
    },
  );

  test.each(["Neutrophil count (%)", "Neutrophil count %"])(
    "%s maps to a percentage",
    (rawName) => {
      const values = [{ rawName, value: 60, unit: "%" }];
      expect(runEngine({ profile, values }).markers).toMatchObject([
        { markerKey: "neutrophils_pct", value: 60 },
      ]);
    },
  );

  test.each([
    [8, 4.2, 5, "unknown"],
    [8, 6, 5, "risk"],
    [34, 4.2, 7, "optimal"],
  ] as const)(
    "at age %i a moved neutrophil count of %f with upper bound %i is %s",
    (ageYears, value, labHigh, status) => {
      const values = [{ ...count, value, labLow: 2, labHigh }];
      const output = runEngine({ profile: { ...profile, ageYears }, values });
      expect(output.markers).toMatchObject([{ markerKey: "neutrophils_abs", status }]);
      expect(output.verdict.includes("Nothing needs to move first")).toBe(status === "optimal");
    },
  );

  test("a child keeps both neutrophil results with their printed ranges", () => {
    const rawName = "Neutrophils";
    const values = [
      { rawName, value: 60, unit: "%", labLow: 30, labHigh: 70 },
      { rawName, value: 4.2, unit: "10^3/uL", labLow: 2, labHigh: 5 },
    ];
    const output = runEngine({ profile: { ...profile, ageYears: 8 }, values });
    expect(output.markers).toMatchObject([
      { markerKey: "neutrophils_pct", status: "optimal", labRange: { low: 30, high: 70 } },
      { markerKey: "neutrophils_abs", status: "unknown", labRange: { low: 2, high: 5 } },
    ]);
  });

  test.each(cells)("%s can label both results with 'count'", (cell, pct, abs) => {
    const rawName = `${cell.slice(0, -1)} count`;
    const values = [
      { rawName, value: pct, unit: "%" },
      { rawName, value: abs, unit: "10^3/uL" },
    ];
    const output = runEngine({ profile, values });
    expect(output.markers).toMatchObject([
      { markerKey: `${cell.toLowerCase()}_pct`, value: pct, status: "unknown" },
      { markerKey: `${cell.toLowerCase()}_abs`, value: abs, status: "optimal" },
    ]);
    expect(output.verdict).not.toContain("Nothing needs to move first");
  });

  test("a convertible count unit corrects a stored percentage key", () => {
    const values = [
      { rawName: "Neutrophils", markerKey: "neutrophils_pct", value: 4200, unit: "cells/uL" },
    ];
    const output = runEngine({ profile, values });
    expect(output.markers).toMatchObject([
      { markerKey: "neutrophils_abs", value: 4.2, status: "unknown" },
    ]);
    expect(output.verdict).not.toContain("Nothing needs to move first");
  });
});

/** Mulberry32: a seeded generator, so the property test is itself repeatable. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("determinism", () => {
  test("running the engine twice on the same random input gives deep-equal output", () => {
    const random = seeded(7);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const entries = [...markers, ...derived];
    for (let run = 0; run < 300; run += 1) {
      const input: EngineInput = {
        profile: {
          ageYears: Math.floor(random() * 90),
          sex: pick(["male", "female", "other"] as const),
          ancestry: pick([...ancestrySchema.options, "mixed", "unknown"] as const),
        },
        values: Array.from({ length: Math.floor(random() * 40) }, () => {
          const entry = pick(entries);
          const unit = pick([
            entry.unit,
            ...entry.conversions.map((c) => c.from),
            "bogus",
            undefined,
          ]);
          return {
            rawName: random() < 0.1 ? "Not a marker" : entry.name,
            value: Math.round(random() * 500) / 10,
            ...(unit !== undefined && { unit }),
            ...(random() < 0.5 && { labLow: 1, labHigh: 20 }),
          };
        }),
      };
      const snapshot: unknown = JSON.parse(JSON.stringify(input));
      expect(runEngine(input)).toEqual(runEngine(input));
      expect(input).toEqual(snapshot);
    }
  });
});

describe("vitals and study measurements", () => {
  const verdicts: Record<string, string> = {
    page: "1 of 1 markers sit in your calibrated ranges. We could not check 1 page.",
    twoCheckedWithRepeat:
      "Markers in your calibrated ranges: 2 of 2. Ask your doctor to read the full report. Markers that we could not check: 1.",
    riskWithRepeat:
      "Markers in your calibrated ranges: 0 of 1. Ask your doctor to read the full report. Markers that we could not check: 1.",
    oneOfTwo: "Markers in your calibrated ranges: 1 of 2. Ask your doctor to read the full report.",
    outside:
      "1 of 1 markers sit in your calibrated ranges. Ask your doctor about each other value outside its calibrated range.",
    unchecked: "1 of 1 markers sit in your calibrated ranges. Markers that we could not check: 1.",
    clear: "All 1 markers sit in your calibrated ranges. Nothing needs to move first.",
    study: "Markers in your calibrated ranges: 0 of 1. Ask your doctor to read the full report.",
    partial:
      "Markers in your calibrated ranges: 1 of 1. Ask your doctor to read the full report. Markers that we could not check: 1.",
    none: "We could not check any marker on this report against a calibrated range.",
    noneOutside:
      "We could not check any marker on this report against a calibrated range. Ask your doctor about each other value outside its calibrated range.",
    exam: "Markers in your calibrated ranges: 3 of 3. Ask your doctor to read the full report.",
  };

  const profile = { ageYears: 38, sex: "male", ancestry: "south_asian" } as const;
  const homa = { rawName: "HOMA-IR", value: 1.5 };
  const cholesterol = { rawName: "Total cholesterol to HDL ratio", value: 3 };
  const acr = { rawName: "Urine albumin to creatinine ratio", value: 10, unit: "mg/g" };
  const egfr = { rawName: "eGFR", value: 95, unit: "mL/min/1.73m²" };
  const glucose = { rawName: "Fasting glucose", value: 90, unit: "mg/dL" };

  test.each([
    { first: glucose, value: 160, verdict: verdicts.outside },
    { first: glucose, value: ">150", verdict: verdicts.unchecked },
    { first: glucose, value: 95, verdict: verdicts.clear },
    { first: glucose, value: 5, unit: "mmol/L", verdict: verdicts.clear },
    { first: homa, value: 4, verdict: verdicts.outside },
    { first: cholesterol, value: 6, verdict: verdicts.outside },
    { first: acr, value: 400, verdict: verdicts.outside },
    { first: homa, value: 2.5, verdict: verdicts.outside },
    { first: homa, value: 4, unit: "ratio", verdict: verdicts.unchecked },
    { first: acr, value: ">300", verdict: verdicts.unchecked },
    { first: egfr, value: "<60", verdict: verdicts.unchecked },
    { first: homa, value: 1.8, verdict: verdicts.clear },
    { first: homa, value: "unknown", verdict: verdicts.unchecked },
  ])("$first.rawName with $value gives the expected verdict in both orders (case $#)", (row) => {
    const { first, verdict, ...repeat } = row;
    const second = { ...first, ...repeat };
    const base = assessReport({ profile, values: [first] });
    expect(base.output.verdict).toBe(verdicts.clear);
    const expected = { ...base, output: { ...base.output, verdict } };
    expect(assessReport({ profile, values: [first, second] })).toEqual(expected);
    expect(assessReport({ profile, values: [first], measurements: [second] })).toEqual(expected);
    const reversed =
      verdict === verdicts.outside
        ? `0 of 1 markers sit in your calibrated ranges. ${first.rawName} is the one to move first.`
        : verdict;
    expect(runEngine({ profile, values: [second, first] }).verdict).toBe(reversed);
    const values = [{ rawName: "TSH", value: 2, unit: "µIU/mL" }];
    for (const measurements of [[second], [first, second], [second, first]]) {
      expect(runEngine({ profile, values, measurements }).verdict).toBe(verdict);
    }
  });

  test("post-meal insulin stays unmapped after fasting insulin", () => {
    const postMeal = { rawName: "Insulin (PP)", value: 45, unit: "µIU/mL" };
    const output = runEngine({
      profile,
      values: [{ rawName: "Insulin Fasting", value: 6, unit: "µIU/mL" }, postMeal],
    });
    expect(output.markers).toMatchObject([{ markerKey: "insulin_fasting", status: "optimal" }]);
    expect(output.unmapped).toEqual([postMeal]);
    expect(output.verdict).toBe(verdicts.unchecked);
  });

  test("a computed HOMA-IR in the risk band blocks the all-clear with optimal inputs", () => {
    const output = runEngine({
      profile,
      values: [
        { rawName: "Fasting glucose", value: 99, unit: "mg/dL" },
        { rawName: "Fasting insulin", value: 12, unit: "µIU/mL" },
      ],
    });
    expect(output.derived).toContainEqual(
      expect.objectContaining({ markerKey: "homa_ir", status: "risk" }),
    );
    expect(output.verdict).toBe(
      "2 of 2 markers sit in your calibrated ranges. Ask your doctor about each other value outside its calibrated range.",
    );
  });

  test.each(verdictReadings)("$name", (fixture) => {
    const profile: EngineInput["profile"] = {
      ageYears: fixture.ageYears ?? 34,
      sex: fixture.sex === "other" ? "other" : "male",
      ancestry: "unknown",
    };
    const labs = fixture.noDefaultLab ? [] : [{ rawName: "Hemoglobin", value: 14, unit: "g/dL" }];
    const values = [...labs, ...(fixture.values ?? [])];
    const input = {
      profile,
      values,
      measurements: fixture.measurements,
      uncheckedStudyPages: fixture.uncheckedStudyPages,
    };
    const output = runEngine(input);
    expect(output).toEqual({
      ...runEngine({ profile, values }),
      verdict: verdicts[fixture.expected],
    });
    if (fixture.expected === "noneOutside") {
      expect(verdictCaveats(output.verdict)).toEqual([
        "We could not check any marker on this report against a calibrated range.",
        "Ask your doctor about each other value outside its calibrated range.",
      ]);
      expect(localizeVerdict(output.verdict, "hi")).toBe(
        "हम इस रिपोर्ट का कोई मार्कर कैलिब्रेटेड रेंज से नहीं जाँच सके। बाकी वैल्यू में से जो भी अपनी कैलिब्रेटेड रेंज से बाहर है, उसके बारे में अपने डॉक्टर से पूछें।",
      );
    }
  });

  const vitals = [
    { rawName: "Height", markerKey: "height", value: 166, unit: "cm" },
    { rawName: "Weight", markerKey: "weight", value: 73, unit: "kg" },
    { rawName: "B.P.", markerKey: "systolic_bp", value: 150, unit: "mmHg" },
    { rawName: "B.P.", markerKey: "diastolic_bp", value: 67, unit: "mmHg" },
  ];

  test("vitals get a status and a BMI and preserve a verdict with a move-first marker", () => {
    const labOnly = runEngine(full);
    const { output: withVitals, readings } = assessReport({
      ...full,
      values: [...full.values, ...vitals],
    });
    expect(readings.some(({ markerKey }) => markerKey === "bmi")).toBe(false);

    expect(withVitals.score).toEqual(labOnly.score);
    expect(withVitals.verdict).toBe(labOnly.verdict);
    expect(withVitals.moveFirst).toEqual(labOnly.moveFirst);
    expect(withVitals.followUps).toEqual(labOnly.followUps);
    const status = (key: string) =>
      withVitals.markers.find((item) => item.markerKey === key)?.status;
    expect(status("systolic_bp")).toBe("risk");
    expect(status("diastolic_bp")).toBe("optimal");
    expect(status("height")).toBe("unknown");
    const bmi = withVitals.derived.find((item) => item.markerKey === "bmi");
    expect(bmi).toMatchObject({ value: 26.5, unit: "kg/m²", inputs: ["weight", "height"] });
  });

  test("a BMI of 24 is optimal for most adults and watch for a South Asian profile", () => {
    const at24 = [
      { rawName: "Height", markerKey: "height", value: 170, unit: "cm" },
      { rawName: "Weight", markerKey: "weight", value: 69.4, unit: "kg" },
    ];
    const bmiFor = (ancestry: EngineInput["profile"]["ancestry"]) =>
      runEngine({ profile: { ...full.profile, ancestry }, values: at24 }).derived.find(
        (item) => item.markerKey === "bmi",
      );
    expect(bmiFor("european")).toMatchObject({ value: 24, status: "optimal" });
    expect(bmiFor("south_asian")).toMatchObject({ value: 24, status: "watch" });
  });

  test("study measurements take a status from the catalog by sex, in canonical units", () => {
    const profile = { ageYears: 25, sex: "male" as const, ancestry: "south_asian" as const };
    const [qtc, liver, kidney, pr, unknownKey] = assessMeasurements(
      [
        { rawName: "QTc", markerKey: "qtc_interval", value: 455, unit: "ms" },
        { rawName: "Liver", markerKey: "liver_length", value: 130, unit: "mm" },
        { rawName: "Right kidney", markerKey: "right_kidney_length", value: 90, unit: "mm" },
        { rawName: "PR", markerKey: "pr_interval", value: 130, unit: "ms" },
        { rawName: "Hemoglobin", markerKey: "made_up_key", value: 13, unit: "g/dL" },
      ],
      profile,
    );
    expect(qtc).toMatchObject({ value: 455, status: "watch" });
    expect(
      assessMeasurements([{ rawName: "QTc", markerKey: "qtc_interval", value: 455, unit: "ms" }], {
        ...profile,
        sex: "female",
      })[0]?.status,
    ).toBe("optimal");
    expect(liver).toMatchObject({ value: 13, unit: "cm", status: "optimal" });
    expect(kidney).toMatchObject({ value: 90, unit: "mm", status: "unknown" });
    expect(pr).toMatchObject({ value: 130, status: "unknown" });
    expect(unknownKey).toBeUndefined();
  });
});

test.each([
  { rawName: "QTc", markerKey: "qtc_interval", unit: "ms", normal: 410, high: 520 },
  { rawName: "Ventricular rate", markerKey: "heart_rate", unit: "bpm", normal: 75, high: 125 },
])("the verdict keeps the worse $rawName status across both pages", (item) => {
  const { rawName, markerKey, unit, normal, high } = item;
  const profile = { ageYears: 34, sex: "male", ancestry: "unknown" } as const;
  const read = (lab: number, ecg: number) =>
    runEngine({
      profile,
      values: [{ rawName, value: lab, unit }],
      measurements: [{ rawName, markerKey, value: ecg, unit }],
    });
  const same = read(high, high);
  expect(same.markers).toMatchObject([{ markerKey, status: "risk" }]);
  expect(same.moveFirst).toEqual([]);
  expect(same.verdict).toBe(
    "Markers in your calibrated ranges: 0 of 1. Ask your doctor to read the full report.",
  );
  for (const result of [read(normal, high), read(high, normal)]) {
    expect.soft(result.verdict).toBe(same.verdict);
  }
});

describe("printed flags", () => {
  const profile = full.profile;
  const glucose = { rawName: "Fasting glucose", value: 90, unit: "mg/dL" };
  const anc = { rawName: "Absolute neutrophil count", value: 6.8, unit: "10^3/uL" };
  const moved = { ...anc, rawName: "Neutrophils", labLow: 2, labHigh: 7 };
  const percent = { rawName: "Neutrophils", value: 60, unit: "%" };
  const height = { rawName: "Height", value: 170, unit: "cm" };
  const unmapped = { rawName: "Made-up test", value: 1 };
  const checked = { rawName: "Ferritin", value: 65, unit: "ng/mL" };

  test.each([
    { name: "ANC without a range", rows: [anc] },
    { name: "scored optimal", rows: [glucose] },
    { name: "watch", rows: [{ ...glucose, value: 110 }], keep: "watch" },
    { name: "risk", rows: [{ ...glucose, value: 160 }], keep: "risk" },
    { name: "first print", rows: [glucose, glucose] },
    { name: "second print", rows: [glucose, glucose], index: 1 },
    { name: "white cell pair", rows: [percent, moved], count: 2 },
    { name: "unscored without a range", rows: [height] },
    { name: "unscored repeat", rows: [height, height], index: 1 },
    { name: "text", rows: [{ rawName: "HBsAg", value: "Negative" }] },
    { name: "unmapped", rows: [unmapped, moved], count: 2 },
    { name: "converted", rows: [{ ...glucose, value: 5, unit: "mmol/L" }] },
  ])("a flag cannot improve $name", ({ rows, index = 0, keep, count = 1 }) => {
    const values = [checked, ...rows];
    const before = runEngine({ profile, values });
    const after = runEngine({
      profile,
      values: values.map((row, i) => (i === index + 1 ? { ...row, flag: "high" } : row)),
    });
    expect(after.markers[0]).toEqual(before.markers[0]);
    expect(after.markers[0]?.status).toBe("optimal");
    expect(after.unmapped).toEqual(before.unmapped);
    expect(after.unmapped).toHaveLength(rows[0] === unmapped ? 1 : 0);
    expect(after.markers).toHaveLength(count + 1 - after.unmapped.length);
    for (const [i, result] of after.markers.entries()) {
      if (!i) continue;
      expect(before.markers[i]?.status).toBe(keep ?? (rows[0] === height ? "unknown" : "optimal"));
      if (keep) {
        expect(result.status).toBe(keep);
        expect(result).toEqual(before.markers[i]);
      } else {
        expect(result.status).toBe("unknown");
        if (result.markerKey !== "neutrophils_abs" || rows[0] === anc) {
          expect(result).toEqual({ ...before.markers[i], status: "unknown" });
        }
      }
    }
    expect(after.verdict).not.toContain("Nothing needs to move first");
    if (!keep) expect(after.verdict).toContain(`Markers that we could not check: ${count}.`);
    expect(after.score.overall).toBeLessThanOrEqual(before.score.overall);
  });

  test("a flag on another row cannot make a stable eosinophil count look improving", () => {
    const count = {
      rawName: "Eosinophils",
      value: 0.3,
      unit: "10^3/uL",
      labLow: 0.02,
      labHigh: 0.5,
    };
    const hemoglobin = { rawName: "Hemoglobin", unit: "gm%", value: 19 };
    for (const other of [glucose, unmapped, hemoglobin]) {
      for (const flag of [undefined, "high"] as const) {
        const { whiteCells } = assessReport({ profile, values: [{ ...other, flag }, count] });
        const result = whiteCells.get(1)!;
        expect(result.status).toBe(flag ? "unknown" : "optimal");
        expect(
          trendDirection("high_is_bad", 0.4, Number(result.value), 2, {
            low: result.calibrated?.optimalLow ?? null,
            high: result.calibrated?.optimalHigh ?? null,
          }),
        ).toBe("stable");
      }
    }
  });

  test("a flagged moved eosinophil count keeps its calibrated bound", () => {
    const { whiteCells } = assessReport({
      profile,
      values: [
        {
          rawName: "Eosinophils",
          unit: "10^3/uL",
          value: 0.3,
          labLow: 0.02,
          labHigh: 0.5,
          flag: "high",
        },
      ],
    });
    expect(whiteCells.get(0)).toMatchObject({
      markerKey: "eosinophils_abs",
      status: "unknown",
      calibrated: { optimalHigh: 0.5 },
    });
  });

  test("a lab-only optimal repeat still guards a moved neutrophil count", () => {
    const hb = { rawName: "Hemoglobin", unit: "g/dL", labLow: 12, labHigh: 17 };
    const output = runEngine({
      profile: { ...profile, sex: "other", ageYears: 40 },
      values: [{ ...hb, value: 19, flag: "high" }, { ...hb, value: 14 }, moved],
    });
    expect(output.markers[1]).toMatchObject({ markerKey: "neutrophils_abs", status: "unknown" });
  });

  test.each(["high", "low", "abnormal"] as const)("a %s flag preserves formula bounds", (flag) => {
    const inputs = {
      total_cholesterol: 160,
      hdl_cholesterol: 60,
      ldl_cholesterol: 80,
      triglycerides: 90,
      apolipoprotein_b: 75,
      apolipoprotein_a1: 150,
      ast: 20,
      alt: 22,
      bun: 13,
      creatinine: 0.9,
      blood_urea: 30,
      iron: 90,
      tibc: 300,
      glucose_fasting: 90,
      insulin_fasting: 6,
      total_protein: 7,
      albumin: 4,
      hba1c: 5,
      weight: 60,
      height: 170,
    };
    const values = Object.entries(inputs).map(([markerKey, value]) => {
      const entry = markers.find(({ key }) => key === markerKey)!;
      return { markerKey, rawName: entry.name, unit: entry.unit, value };
    });
    const before = runEngine({ profile, values }).derived;
    expect(before).toHaveLength(derived.length);
    for (const result of before) expect(result.status).toBe("optimal");
    for (const { markerKey } of values) {
      const after = runEngine({
        profile,
        values: values.map((row) => (row.markerKey === markerKey ? { ...row, flag } : row)),
      });
      const affected = new Set([markerKey]);
      for (const result of before) {
        if (result.inputs.some((key) => affected.has(key))) affected.add(result.markerKey);
      }
      expect(after.derived).toEqual(
        before.map((result) =>
          affected.has(result.markerKey) ? { ...result, status: "unknown" } : result,
        ),
      );
    }
  });

  test.each([
    [150, "watch"],
    [210, "risk"],
  ] as const)("TG/HDL keeps its warning at triglycerides of %i", (value, status) => {
    const values = [
      { rawName: "Triglycerides", value, unit: "mg/dL" },
      { rawName: "HDL cholesterol", value: 60, unit: "mg/dL" },
    ];
    const before = runEngine({ profile, values }).derived;
    expect(before).toMatchObject([{ markerKey: "tg_hdl_ratio", status }]);
    const after = runEngine({ profile, values: [{ ...values[0]!, flag: "abnormal" }, values[1]!] });
    expect(after.derived).toEqual(before);
  });

  test.each([
    [60, 20.8, "unknown"],
    [70, 24.2, "watch"],
  ] as const)("a flag at %i kg gives BMI %s status %s", (value, bmi, status) => {
    const weight = { rawName: "Weight", unit: "kg", value, flag: "low" } as const;
    const calculated = runEngine({ profile, values: [height, weight] });
    expect(calculated.derived).toMatchObject([{ markerKey: "bmi", status }]);
    const printed = runEngine({
      profile,
      values: [{ rawName: "BMI", unit: "kg/m²", value: bmi, flag: "abnormal" }],
    });
    expect(printed.markers).toMatchObject([{ markerKey: "bmi", status }]);
  });

  test("a flagged height withholds a calculated BMI and keeps higher BMI warnings", () => {
    const weight = { rawName: "Weight", unit: "kg" };
    const { readings, output } = assessReport({
      profile,
      values: [glucose, { ...height, flag: "high" }],
      measurements: [60, 70, 100].map((value) => ({ ...weight, value })),
    });
    expect(readings.filter(({ markerKey }) => markerKey === "bmi")).toMatchObject([
      { status: "unknown", calibrated: { optimalLow: 18.5 } },
      { status: "watch" },
      { status: "risk" },
    ]);
    expect(output.verdict).toContain("Markers that we could not check: 2.");
  });

  test("a flagged free T4 keeps the thyroid warning without claiming a normal value", () => {
    const output = runEngine({
      profile,
      values: [
        { rawName: "TSH", value: 6, unit: "µIU/mL" },
        { rawName: "Free T4", value: 1.2, unit: "ng/dL", flag: "high" },
      ],
    });
    const match = output.patterns[0]!;
    expect(match.key).toBe("subclinical_hypothyroidism");
    expect(match.whatItSuggests).toContain("MediWise could not check free T4.");
    expect(match.description).not.toContain("optimal");
    expect(output.doctorQuestions.join(" ")).not.toContain("in range");
    expect(patternText(match, "hi").whatItSuggests).toContain(
      "MediWise free T4 की जाँच नहीं कर सका।",
    );
  });

  test("a checked ferritin warning keeps the inflammation explanation", () => {
    const output = runEngine({
      profile,
      values: [
        { rawName: "Hemoglobin", value: 10, unit: "g/dL" },
        { rawName: "hs-CRP", value: 12, unit: "mg/L" },
        { ...checked, value: 420, flag: "abnormal" },
      ],
    });
    expect(output.markers[2]?.status).toBe("watch");
    const match = output.patterns.find(({ key }) => key === "anaemia_of_inflammation")!;
    expect(match.description).toContain("ferritin is not low");
    expect(patternText(match, "hi").description).toContain("Ferritin कम नहीं है");
  });

  test.each([undefined, "high", "low", "abnormal"] as const)(
    "the inflammation pattern keeps its questions with ferritin flag %s",
    (flag) => {
      const values = [
        { rawName: "Hemoglobin", value: 10, unit: "g/dL" },
        { rawName: "hs-CRP", value: 12, unit: "mg/L" },
      ];
      const read = (mark?: typeof flag) =>
        runEngine({ profile, values: [...values, { ...checked, value: 250, flag: mark }] });
      const baseline = read();
      const output = read(flag);
      const match = output.patterns.find(({ key }) => key === "anaemia_of_inflammation")!;
      expect(match).toBeDefined();
      expect(output.doctorQuestions).toEqual(baseline.doctorQuestions);
      const original = baseline.patterns.find(({ key }) => key === match.key)!;
      expect(match.askDoctor).toEqual(original.askDoctor);
      if (flag)
        expect(output.markers[2]).toMatchObject({ markerKey: "ferritin", status: "unknown" });
      const hi = patternText(match, "hi");
      if (flag === "low" || flag === "abnormal") {
        for (const field of ["description", "whatItSuggests"] as const) {
          expect(match[field]).toContain("MediWise could not check ferritin.");
          expect(match[field]).not.toContain("ferritin is not low");
          expect(hi[field]).toContain("MediWise Ferritin की जाँच नहीं कर सका।");
        }
      } else {
        expect(match.description).toContain("ferritin is not low");
        expect(hi.description).toContain("Ferritin कम नहीं है");
      }
    },
  );

  test("a lab flag also withholds an optimal status from a study reading of the same key", () => {
    const qtc = { rawName: "QTc", markerKey: "qtc_interval", value: 410, unit: "ms" };
    const { readings } = assessReport({
      profile,
      values: [{ ...qtc, flag: "high" }],
      measurements: [qtc, { ...qtc, value: 520 }],
    });
    expect(readings).toMatchObject([
      { markerKey: "qtc_interval", status: "unknown" },
      { markerKey: "qtc_interval", status: "risk" },
    ]);
  });

  test("a flagged optimal reading contributes no points", () => {
    const before = runEngine({ profile, values: [glucose] });
    const after = runEngine({ profile, values: [{ ...glucose, flag: "abnormal" }] });
    expect(before.score.overall).toBeGreaterThan(0);
    expect(after.markers[0]).toEqual({ ...before.markers[0], status: "unknown" });
    expect(after.markers[0]?.calibrated).not.toBeNull();
    expect(after.moveFirst).toEqual([]);
    expect(after.score.overall).toBe(0);
    expect(after.verdict).toContain("We could not check any marker");
  });

  test.each([0, 1])("a flag at index %i hides optimal status after promotion", (index) => {
    const values = [
      { ...anc, rawName: "Neutrophils" },
      { ...anc, rawName: "ANC" },
    ];
    const { whiteCells, output } = assessReport({
      profile,
      values: values.map((row, i) => (i === index ? { ...row, flag: "low" } : row)),
    });
    expect(output.markers[0]).toEqual(whiteCells.get(1));
    expect(whiteCells.get(0)?.status).toBe("unknown");
    expect(whiteCells.get(1)).toMatchObject({
      status: "unknown",
      calibrated: { optimalLow: 2, optimalHigh: 7 },
    });
  });
});

describe("reports with unread ranges and repeats", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const male = { ...profile, sex: "male" } as const;
  const glucose = { rawName: "Fasting glucose", value: 90, unit: "mg/dL" };
  const reversed = { labLow: 100, labHigh: 70 };
  const ferritin = { rawName: "Ferritin", unit: "ng/mL", value: 20 };
  const unread = { ...ferritin, labLow: 30, labHigh: 13 };
  const valid = { ...ferritin, labLow: 13, labHigh: 150 };

  const reactive = { rawName: "HBsAg", value: "Reactive" };

  test("a reactive HBsAg repeat keeps the first result and warns about the repeat", () => {
    const first = { ...reactive, value: "Non-reactive" };
    const output = runEngine({ profile, values: [first, reactive] });
    expect(output.markers).toMatchObject([{ value: "Non-reactive", status: "optimal" }]);
    expect(output).toEqual({
      ...runEngine({ profile, values: [first] }),
      verdict:
        "1 of 1 markers sit in your calibrated ranges. Ask your doctor about each other value outside its calibrated range.",
    });
  });

  test("reactive HBsAg does not add a watch blood pressure reading", () => {
    const pressure = { rawName: "Systolic blood pressure", value: 135, unit: "mmHg" };
    expect(assessReport({ profile, values: [reactive, pressure] }).readings).toEqual([]);
  });

  test("a doubtful reactive HBsAg leaves a moved neutrophil count optimal", () => {
    const values = [
      { ...reactive, doubtfulRange: true },
      { rawName: "Neutrophils", value: 4.2, unit: "10^3/µL", labLow: 2, labHigh: 7 },
    ];
    expect(assessReport({ profile, values }).whiteCells.get(1)?.status).toBe("optimal");
  });

  test("a watch vital stays in the report readings alongside urgent hemoglobin", () => {
    const values = [
      { rawName: "Hemoglobin", value: 5, unit: "g/dL" },
      { rawName: "Systolic blood pressure", value: 135, unit: "mmHg" },
    ];
    expect(assessReport({ profile, values }).readings).toContainEqual(
      expect.objectContaining({ markerKey: "systolic_bp", status: "watch" }),
    );
  });

  test("unchecked numeric ferritin carries its core weight only in means with checked markers", () => {
    const tibc = { rawName: "TIBC", value: 300, unit: "µg/dL" };
    const score = (...values: EngineInput["values"]) => runEngine({ profile, values }).score;
    expect(score(unread)).toMatchObject({ overall: 0, byCategory: { iron: null } });
    expect(score(unread, glucose).byCategory.iron).toBeNull();
    expect(score(unread, tibc)).toMatchObject({ overall: 47, byCategory: { iron: 47 } });
    expect(score({ ...unread, unit: "cups" }, tibc).byCategory.iron).toBe(100);
    expect(score({ ...unread, value: "note" }, tibc).byCategory.iron).toBe(100);
    expect(score(ferritin, tibc).byCategory.iron).toBe(100);
  });

  test("a valid repeat checks the same value and keeps both warnings", () => {
    for (const values of [
      [unread, valid],
      [valid, unread],
    ]) {
      const output = runEngine({ profile, values });
      expect(output.markers[0]).toMatchObject({ status: "optimal", value: 20 });
      expect(output.verdict).toContain("Markers that we could not check: 1.");
      expect(output.verdict).toContain("Lab ranges that we could not read: 1.");
    }
  });

  test("risk wins over optimal and a different optimal value cannot replace an unchecked row", () => {
    const first = (...rows: EngineInput["values"]) =>
      runEngine({ profile, values: [unread, ...rows] }).markers[0];
    expect(first({ ...valid, value: 25 })).toMatchObject({ status: "unknown", value: 20 });
    expect(first(valid, { ...valid, value: 5 })).toMatchObject({ status: "risk", value: 5 });
  });

  test("a weight outside its printed range blocks the all-clear as a repeat or measurement", () => {
    const weight = { rawName: "Weight", unit: "kg", value: 73 };
    const high = { ...weight, value: 95, labLow: 60, labHigh: 80 };
    for (const rows of [
      { values: [glucose, weight, high] },
      { values: [glucose], measurements: [high] },
    ]) {
      expect(runEngine({ profile: male, ...rows }).verdict).toContain("Ask your doctor");
    }
  });

  test.each([
    [glucose, { ...glucose, value: "see note", ...reversed }],
    [
      { ...glucose, ...reversed },
      { ...glucose, value: "High" },
    ],
  ])("a reversed glucose row leaves repeated text unchecked", (first, second) => {
    const { verdict } = runEngine({ profile: male, values: [first, second] });
    expect(verdict).toContain("Markers that we could not check: 1.");
  });

  test.each(["High", "see note"])("unreadable text %s counts once in either order", (value) => {
    const text = { ...glucose, value };
    for (const values of [
      [glucose, text, text],
      [text, glucose],
    ]) {
      expect(runEngine({ profile: male, values }).verdict).toBe(
        "1 of 1 markers sit in your calibrated ranges. Markers that we could not check: 1.",
      );
    }
  });

  test("a blank repeat with a catalog range keeps the all-clear", () => {
    const values = [glucose, { ...glucose, value: " ", ...reversed }];
    expect(runEngine({ profile: male, values }).verdict).toContain("Nothing needs to move first");
  });

  test.each([
    { first: 55, expected: 8 },
    { first: 40, expected: 4 },
  ])("the worse ratio wins for HDL $first and ties keep the first ratio", ({ first, expected }) => {
    const hdl = { rawName: "HDL cholesterol", unit: "mg/dL", labLow: 60, labHigh: 35 };
    const output = runEngine({
      profile,
      values: [
        { rawName: "Triglycerides", value: 160, unit: "mg/dL" },
        { ...hdl, value: first },
        { ...hdl, value: 20 },
      ],
    });
    expect(output.derived).toContainEqual(
      expect.objectContaining({ markerKey: "tg_hdl_ratio", value: expected, status: "risk" }),
    );
  });

  test("patterns from both readings appear once with risk first", () => {
    const hdl = { rawName: "HDL cholesterol", unit: "mg/dL", labLow: 60, labHigh: 35 };
    const output = runEngine({
      profile,
      values: [
        { rawName: "Triglycerides", value: 160, unit: "mg/dL" },
        { ...hdl, value: 40 },
        { ...hdl, value: 20 },
        { rawName: "Vitamin B12", value: 150, unit: "pg/mL" },
        { rawName: "Homocysteine", value: 20, unit: "µmol/L" },
      ],
    });
    expect(output.patterns.map(({ key }) => key)).toEqual(["b12_deficiency", "insulin_resistance"]);
  });

  test("a promoted B12 reading adds the deficiency pattern", () => {
    const b12 = { rawName: "Vitamin B12", unit: "pg/mL", labLow: 900, labHigh: 200 };
    const output = runEngine({
      profile: { ...profile, ageYears: 12 },
      values: [
        { rawName: "Homocysteine", value: 20, unit: "µmol/L", labLow: 5, labHigh: 15 },
        { ...b12, value: 600 },
        { ...b12, value: 100 },
      ],
    });
    expect(output.patterns.map(({ key }) => key)).toContain("b12_deficiency");
  });
});

test("a child's identical white cell percentage with valid bounds keeps the unread row", () => {
  const profile = { ageYears: 8, sex: "male", ancestry: "unknown" } as const;
  const percent = { rawName: "Neutrophils", value: 55, unit: "%" };
  const values = [
    { ...percent, labLow: 70, labHigh: 40 },
    { ...percent, labLow: 40, labHigh: 70 },
  ];
  const { output, whiteCells } = assessReport({ profile, values });
  expect(output.markers[0]?.status).toBe("optimal");
  expect(whiteCells.get(0)?.status).toBe("unknown");
  expect(whiteCells.get(1)?.status).toBe("optimal");
  expect(output.verdict).toContain("Markers that we could not check: 1.");
  expect(output.verdict).toContain("Lab ranges that we could not read: 1.");
});

describe("urgent repeats", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const normal = { rawName: "Hemoglobin", value: 14, unit: "g/dL", labLow: 13, labHigh: 17 };
  const urgent = { rawName: "Hb", value: 5, unit: "g/dL" };

  test.each([urgent, { ...normal, value: 5 }, { ...urgent, value: 50, unit: "g/L" }])(
    "only matching names allow takeover for $value $unit (case $#)",
    (critical) => {
      const middle = [
        { rawName: "Unknown sample", value: 1 },
        { rawName: "Weight", value: 60, unit: "kg" },
      ];
      for (const values of [
        [normal, ...middle, critical],
        [critical, ...middle, normal],
      ]) {
        const { output, promotedPrints } = assessReport({ profile, values });
        const takeover = values[0] === normal && critical.rawName === normal.rawName;
        expect([...promotedPrints]).toEqual(takeover ? [["hemoglobin", 3]] : []);
        const shown = takeover || values[0] === critical;
        expect(output.markers[0]).toMatchObject({
          value: shown ? 5 : 14,
          unit: "g/dL",
          status: shown ? "risk" : "optimal",
        });
        expect(output.moveFirst[0]?.markerKey).toBe(shown ? "hemoglobin" : undefined);
      }
    },
  );

  test.each(["gm%", "g/dL"])("a printed urgent repeat replaces hemoglobin 14 in %s", (unit) => {
    const values = [
      { rawName: "Hemoglobin", value: 14, unit },
      { rawName: "Hemoglobin", value: 5, unit: "gm%" },
    ];
    const { output, promotedPrints } = assessReport({ profile, values });
    expect(promotedPrints.get("hemoglobin")).toBe(1);
    expect(output.markers[0]).toMatchObject({ value: 5, unit: "gm%", status: "risk" });
    expect(output.moveFirst[0]?.markerKey).toBe("hemoglobin");
  });

  test("distance past the urgent limit only breaks ties within the same name", () => {
    const other = { ...urgent, value: 6 };
    const shown = (values: EngineInput["values"]) =>
      runEngine({ profile, values }).markers[0]?.value;
    expect(shown([normal, other, urgent])).toBe(14);
    expect(shown([urgent, other])).toBe(5);
    expect(shown([other, { ...normal, value: 5 }])).toBe(6);
    expect(shown([other, urgent])).toBe(5);
  });

  test.each([
    { rawName: "Hb", panel: "CBC" },
    { rawName: "Hemoglobin", panel: "Arterial Blood Gas" },
    { rawName: "Hemoglobin", panel: "Pleural Fluid" },
  ])("a blocked printed repeat of $rawName in $panel stays unchecked", (labels) => {
    const values = [normal, { ...urgent, ...labels, unit: "gm%" }];
    const { output, promotedPrints } = assessReport({ profile, values });
    expect(promotedPrints.size).toBe(0);
    expect(output.markers[0]?.value).toBe(14);
    expect(output.verdict).toBe(
      "1 of 1 markers sit in your calibrated ranges. Markers that we could not check: 1." +
        (labels.panel === "CBC" ? " See a doctor today about Hb 5 gm%." : ""),
    );
  });

  test.each([
    { rawName: "Hb", expected: 5 },
    { rawName: "Hemoglobin", expected: 10 },
  ])("$rawName compares with the row chosen after range recovery", ({ rawName, expected }) => {
    const values = [
      { ...normal, labLow: 17, labHigh: 13 },
      { ...normal, rawName: "Hb", value: 10 },
      { ...urgent, rawName, unit: "gm%" },
    ];
    const { output, promotedPrints } = assessReport({ profile, values });
    expect(output.markers[0]?.value).toBe(expected);
    expect(promotedPrints.get("hemoglobin")).toBe(expected === 5 ? 2 : undefined);
  });

  test("printed names ignore case and repeated whitespace", () => {
    const values = [
      { rawName: "Fasting glucose", value: 90, unit: "mg/dL" },
      { rawName: " FASTING   Glucose ", value: 30, unit: "mg/dL", panel: "Blood Sugar" },
    ];
    expect(assessReport({ profile, values }).promotedPrints.get("glucose_fasting")).toBe(1);
  });

  test("an unrecognized unit cannot trigger a takeover", () => {
    const values = [normal, { ...urgent, unit: "cups" }];
    expect(runEngine({ profile, values }).markers[0]?.value).toBe(14);
  });

  test("a reactive Anti-HCV repeat warns without replacing the first text result", () => {
    const first = { rawName: "Anti-HCV", value: "Non-reactive" };
    const values = [first, { ...first, value: "Reactive" }];
    const output = runEngine({ profile, values });
    expect(output.markers).toMatchObject([{ value: first.value, status: "optimal" }]);
    expect(output.verdict).toContain("Ask your doctor");
    expect(output.verdict).not.toContain("could not check");
  });
});

test("an urgent high repeat keeps the pattern from the first low hemoglobin", () => {
  const profile = { ageYears: 30, sex: "male", ancestry: "unknown" } as const;
  const values = [
    { rawName: "Hemoglobin", value: 10, unit: "g/dL" },
    { rawName: "Ferritin", value: 5, unit: "ng/mL" },
    { rawName: "MCV", value: 65, unit: "fL" },
    { rawName: "Hemoglobin", value: 22, unit: "g/dL" },
  ];
  const output = runEngine({ profile, values });
  expect(output.markers[0]?.value).toBe(22);
  expect(output.patterns.map(({ key }) => key)).toContain("iron_deficiency_anaemia");
});

test("an urgent low glucose repeat keeps the initial HOMA-IR risk", () => {
  const profile = { ageYears: 30, sex: "male", ancestry: "unknown" } as const;
  const values = [
    { rawName: "Fasting glucose", value: 100, unit: "mg/dL" },
    { rawName: "Fasting insulin", value: 20, unit: "µIU/mL" },
    { rawName: "Fasting glucose", value: 30, unit: "mg/dL" },
  ];
  const output = runEngine({ profile, values });
  expect(output.markers[0]?.value).toBe(30);
  expect(output.derived).toContainEqual(
    expect.objectContaining({ markerKey: "homa_ir", status: "risk" }),
  );
});

test("a watch vital remains visible when a critical repeat has its own range", () => {
  const profile = { ageYears: 30, sex: "male", ancestry: "unknown" } as const;
  const hb = { rawName: "Hemoglobin", value: 14, unit: "g/dL", labLow: 13, labHigh: 17 };
  const pressure = { rawName: "Systolic blood pressure", value: 135, unit: "mmHg" };
  const { readings } = assessReport({ profile, values: [hb, pressure, { ...hb, value: 5 }] });
  expect(readings).toContainEqual(
    expect.objectContaining({ markerKey: "systolic_bp", status: "watch" }),
  );
});

test.each([
  { rawName: "Fasting glucose", first: 300, second: 50, unit: "mg/dL" },
  { rawName: "Platelet count", first: 5, second: 950, unit: "10^3/µL" },
])("the displaced $rawName remains available for findings", ({ rawName, first, second, unit }) => {
  const profile = { ageYears: 30, sex: "male", ancestry: "unknown" } as const;
  const values = [first, second].map((value) => ({ rawName, value, unit }));
  const { readings, output } = assessReport({ profile, values });
  expect(output.markers[0]).toMatchObject({ value: second, status: "risk" });
  expect(readings).toContainEqual(expect.objectContaining({ value: first, status: "risk" }));
  expect(output.verdict).toContain("move first. Ask your doctor about each other value");
  const primary = output.markers[0]!;
  const visit = {
    date: "2026-01-01",
    labName: null,
    studies: [],
    markers: [
      {
        markerKey: primary.markerKey,
        unit,
        value: second,
        valueText: null,
        status: "risk" as const,
        calibratedLow: primary.calibrated?.optimalLow ?? null,
        calibratedHigh: primary.calibrated?.optimalHigh ?? null,
      },
    ],
  };
  const restored = restoreReportFindings(visit, [], [], [], null, readings);
  expect(restored.findings).toContainEqual(
    expect.objectContaining({ title: `${rawName} ${first} ${unit} has risk status` }),
  );
  expect(restored.restoredQuestions).toContain(
    `My ${rawName} is ${first} ${unit}. Should we retest or investigate?`,
  );
});

test("the lower risk-band eGFR survives creatinine promotion", () => {
  const profile = { ageYears: 30, sex: "male", ancestry: "unknown" } as const;
  const first = { rawName: "Creatinine", value: 2, unit: "mg/dL" };
  const second = { ...first, value: 8 };
  const egfr = (values: EngineInput["values"]) =>
    runEngine({ profile, values }).derived.find(({ markerKey }) => markerKey === "egfr");
  expect(egfr([second])).toMatchObject({ status: "risk" });
  expect(egfr([first, second])).toEqual(egfr([second]));
});

test("an unreadable first hemoglobin cannot hide a critical blood repeat", () => {
  const profile = { ageYears: 35, sex: "other", ancestry: "unknown" } as const;
  const first = { rawName: "Hb", value: 14, unit: "g/dL", labLow: 17, labHigh: 13 };
  const repeat = { rawName: "Hb", value: 5, unit: "gm%" };
  const read = (panel: string) =>
    runEngine({ profile, values: [first, { ...repeat, panel }] }).markers[0];
  expect(read("Blood")).toMatchObject({ value: 5, status: "risk", unit: "gm%" });
  expect(read("Pleural Fluid")).toMatchObject({ value: 14, status: "unknown" });
});

test("conflicting printed hemoglobin repeats remove lab-only bounds from the primary", () => {
  const profile = { ageYears: 35, sex: "other", ancestry: "unknown" } as const;
  const first = { rawName: "Hb", unit: "gm%", value: 14, labLow: 13, labHigh: 17 };
  const read = (value: number) =>
    runEngine({ profile, values: [first, { ...first, value }] }).markers[0];
  expect(read(9)).toMatchObject({ value: 14, status: "unknown", calibrated: null });
  expect(read(14)).toMatchObject({
    value: 14,
    status: "unknown",
    calibrated: { optimalLow: 13, optimalHigh: 17, source: "lab" },
  });
});

test("a critical printed repeat preserves the abnormal reading after an unreadable range", () => {
  const profile = { ageYears: 35, sex: "other", ancestry: "unknown" } as const;
  const rawName = "Hemoglobin";
  const values = [
    { rawName, value: 5, unit: "gm%" },
    { rawName, value: 14, unit: "g/dL", labLow: 17, labHigh: 13 },
    { rawName, value: 10, unit: "g/dL", labLow: 13, labHigh: 17 },
  ];
  const { output, readings } = assessReport({ profile, values });
  expect(output.markers[0]).toMatchObject({ value: 5, status: "risk" });
  expect(output.verdict).toContain(
    "Ask your doctor about each other value outside its calibrated range.",
  );
  expect(output.verdict).toContain("We could not check every value on this report.");
  expect(readings).toContainEqual(
    expect.objectContaining({ markerKey: "hemoglobin", value: 10, status: "risk" }),
  );
});

describe("critical rows in the report verdict", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const normal = { rawName: "Hemoglobin", value: 14, unit: "g/dL", labLow: 13, labHigh: 17 };
  const critical = { rawName: "Hb", value: 5, unit: "g/dL" };
  const read = (...values: EngineInput["values"]) => runEngine({ profile, values });

  test("the warning names the critical row after range recovery", () => {
    const output = read(
      { ...normal, labLow: 17, labHigh: 13 },
      { ...normal, value: 8, unit: "gm%" },
      critical,
    );
    expect(output.markers[0]?.value).toBe(8);
    expect(verdictCaveats(output.verdict)).toContain("See a doctor today about Hb 5 g/dL.");
    const hindi = localizeVerdict(output.verdict, "hi");
    expect(hindi).toContain("Hb 5 g/dL के बारे में आज ही डॉक्टर से मिलें।");
    expect(output.verdict).toContain("Lab ranges that we could not read: 1.");
  });

  test.each([5, 22])("an alias preserves the warning for Hb %i", (value) => {
    const repeat = { ...critical, value };
    const output = read(normal, repeat);
    expect(output.markers[0]?.value).toBe(14);
    expect(output.verdict).toContain(`See a doctor today about Hb ${value} g/dL.`);
    expect(read(repeat, normal).markers[0]).toMatchObject({ value, status: "risk" });
  });

  test("a converted repeat keeps its printed value and unit in both languages", () => {
    const repeat = { ...critical, value: 50, unit: "g/L" };
    const { verdict } = read(normal, repeat, repeat);
    expect(verdict.match(/See a doctor today about Hb 50 g\/L\./g)).toHaveLength(1);
    const hindi = localizeVerdict(verdict, "hi");
    expect(hindi).toContain("Hb 50 g/L के बारे में आज ही डॉक्टर से मिलें।");
  });

  test("an urgent primary does not hide a distinct critical repeat", () => {
    const output = read(critical, { ...normal, value: 22 });
    expect(output.markers[0]?.value).toBe(5);
    expect(output.verdict).toContain("See a doctor today about Hemoglobin 22 g/dL.");
    expect(read(critical, critical).verdict).not.toContain("See a doctor today");
  });

  test("a promoted same-name repeat retains the original critical warning", () => {
    const output = read(critical, { ...critical, value: 22 });
    expect(output.markers[0]?.value).toBe(22);
    expect(output.verdict).toContain("See a doctor today about Hb 5 g/dL.");
  });

  test.each([
    ["Potassium", "Potassium (U)", 4.2, 40, "mmol/L"],
    ["Calcium", "Calcium (Ionic)", 9.2, 4.8, "mg/dL"],
  ] as const)(
    "%s keeps a separate test out of its warning",
    (name, rawName, normal, value, unit) => {
      const output = read({ rawName: name, value: normal, unit }, { rawName, value, unit });
      expect(output.verdict).not.toContain("See a doctor today");
    },
  );

  test("a high potassium repeat names its own row", () => {
    const first = { rawName: "Potassium", value: 4.2, unit: "mmol/L" };
    const output = read(first, { ...first, rawName: "Kalium", value: 7 });
    expect(output.markers[0]?.value).toBe(4.2);
    expect(output.verdict).toContain("See a doctor today about Kalium 7 mmol/L.");
  });

  test.each(["Urine Routine", "Pleural Fluid", "Electrolytes (U)"])(
    "a repeat in %s adds no blood warning",
    (panel) => {
      const row = { ...critical, panel, markerKey: "hemoglobin" };
      expect(read(normal, row).verdict).not.toContain("See a doctor today");
    },
  );
});

describe("critical repeat labels", () => {
  const profile = { ageYears: 30, sex: "male", ancestry: "unknown" } as const;
  const read = (...values: EngineInput["values"]) => runEngine({ profile, values }).verdict;
  const hb = { rawName: "Hemoglobin", value: 14, unit: "g/dL" };
  const potassium = { rawName: "Potassium", value: 4.2, unit: "mmol/L" };
  const creatinine = { rawName: "Creatinine", value: 1, unit: "mg/dL" };

  test.each([
    "Potassium (Ur)",
    "Potassium (Spot)",
    "Potassium, 24 hrs",
    "Potassium excretion",
    "Spot Potassium",
    "Potassium 24 h",
    "Potassium 24 hr",
    "Potassium 24 hour",
    "Potassium 24 hours",
  ])("%s gives no blood warning", (rawName) => {
    const row = { ...potassium, rawName, value: 40 };
    expect(read(potassium, row)).not.toContain("See a doctor today");
    const keyed = { ...row, markerKey: "potassium" };
    expect(read(potassium, keyed)).not.toContain("See a doctor today");
  });

  test.each(["Sodium (Ur)", "Sodium (Spot)"])("%s stays separate from blood sodium", (rawName) => {
    const first = { rawName: "Sodium", value: 140, unit: "mmol/L" };
    const row = { ...first, rawName, markerKey: "sodium", value: 60 };
    expect(read(first, row)).not.toContain("See a doctor today");
  });

  test("random creatinine gives no blood warning", () => {
    const row = {
      ...creatinine,
      markerKey: "creatinine",
      rawName: "Creatinine (Random)",
      value: 112,
    };
    expect(read(creatinine, row)).not.toContain("See a doctor today");
  });

  test.each(["Random glucose", "2 hour glucose"])("%s retains its warning", (rawName) => {
    const first = { rawName: "RBS", markerKey: "glucose_random", value: 90, unit: "mg/dL" };
    expect(read(first, { ...first, rawName, value: 30 })).toContain("See a doctor today");
  });

  test.each(["Calcium (i)", "iCa", "Ca2+", "Ca 2+", "Ca+2", "Free Calcium", "Calcium ion"])(
    "%s does not use the total calcium limit",
    (rawName) => {
      const first = { rawName: "Calcium", value: 9.2, unit: "mg/dL" };
      const row = { ...first, rawName, markerKey: "calcium", value: 4.8 };
      expect(read(first, row)).not.toContain("See a doctor today");
    },
  );

  test.each([
    "Complete Blood Count (CBC)",
    "Blood Count (CBC)",
    "CBC with ESR",
    "HAEMATOLOGY REPORT",
    "Complete Haemogram",
  ])("%s keeps the critical Hb warning", (panel) => {
    expect(read(hb, { ...hb, rawName: "Hb", panel, value: 5 })).toContain(
      "See a doctor today about Hb 5 g/dL.",
    );
  });

  test.each(["Kidney Function Test (KFT)", "Electrolytes (Serum)"])(
    "%s keeps the potassium warning",
    (panel) => {
      expect(read(potassium, { ...potassium, rawName: "Kalium", panel, value: 7 })).toContain(
        "See a doctor today about Kalium 7 mmol/L.",
      );
    },
  );

  test.each(["/cu. mm", "cells/cu. mm"])("%s stays in one warning in both languages", (unit) => {
    const first = { rawName: "Platelet count", value: 200, unit: "10^3/µL" };
    const verdict = read(first, { rawName: "PLT", value: 5000, unit });
    const row = `PLT 5000 ${unit.replace(". ", ".")}`;
    expect(verdictCaveats(verdict)).toContain(`See a doctor today about ${row}.`);
    expect(localizeVerdict(verdict, "hi")).toContain(`${row} के बारे में आज ही डॉक्टर से मिलें।`);
  });

  test("aliases share one warning per distinct reading", () => {
    const rows = ["Hb", "HB", "Haemoglobin"].map((rawName) => ({ ...hb, rawName, value: 5 }));
    const verdict = read(hb, ...rows, { ...hb, rawName: "Hb", value: 6 });
    expect(verdictCaveats(verdict).filter((line) => line.startsWith("See a doctor"))).toEqual([
      "See a doctor today about Hb 5 g/dL.",
      "See a doctor today about Hb 6 g/dL.",
    ]);
  });

  test("a period in a printed label keeps the warning intact", () => {
    const verdict = read(creatinine, { ...creatinine, rawName: "S. Creatinine", value: 9 });
    expect(verdictCaveats(verdict)).toContain("See a doctor today about S.Creatinine 9 mg/dL.");
    const hindi = localizeVerdict(verdict, "hi");
    expect(hindi).toContain("S.Creatinine 9 mg/dL के बारे में आज ही डॉक्टर से मिलें।");
  });
});

describe("critical repeat specimen qualifiers", () => {
  const profile = { ageYears: 30, sex: "male", ancestry: "unknown" } as const;
  const glucose = { rawName: "RBS", value: 90, unit: "mg/dL" };
  const calcium = { rawName: "Calcium", value: 9.2, unit: "mg/dL" };
  const read = (...values: EngineInput["values"]) => runEngine({ profile, values }).verdict;

  test.each(["Spot glucose", "Blood glucose (Spot)", "GRBS (spot)"])(
    "%s keeps the critical glucose warning",
    (rawName) => {
      const row = { ...glucose, rawName, markerKey: "glucose_random", value: 30 };
      expect(read(glucose, row)).toContain(`See a doctor today about ${rawName} 30 mg/dL.`);
    },
  );

  test.each(["U", "Ur", "excretion", "24 h"])("glucose (%s) stays separate", (qualifier) => {
    const rawName = `Glucose (${qualifier})`;
    const row = { ...glucose, rawName, markerKey: "glucose_random", value: 30 };
    expect(read(glucose, row)).not.toContain("See a doctor today");
  });

  test.each(["Random systolic BP", "Spot systolic BP", "24 h systolic BP"])(
    "%s keeps the critical pressure warning",
    (rawName) => {
      const first = { rawName: "Systolic", value: 118, unit: "mmHg" };
      const row = { ...first, rawName, markerKey: "systolic_bp", value: 190 };
      expect(read(first, row)).toContain(`See a doctor today about ${rawName} 190 mmHg.`);
    },
  );

  test.each(["(CBC)", "(Blood)", "(Serum)"])("%s alone identifies a blood panel", (panel) => {
    const first = { rawName: "Hemoglobin", value: 14, unit: "g/dL" };
    const row = { ...first, rawName: "Hb", panel, value: 5 };
    expect(read(first, row)).toContain("See a doctor today about Hb 5 g/dL.");
  });

  test.each([
    { rawName: "Ca²⁺" },
    { rawName: "Ca²⁺", markerKey: "calcium" },
    { rawName: "iCa2+", markerKey: "calcium" },
  ])("$rawName stays separate from total calcium (case $#)", (label) => {
    const row = { ...label, unit: "mmol/L", value: 1.15 };
    expect(read(calcium, row)).not.toContain("See a doctor today");
  });

  test("an explicit total calcium label keeps the critical warning", () => {
    const row = { ...calcium, rawName: "Total Ca2+", markerKey: "calcium", value: 5 };
    expect(read(calcium, row)).toContain("See a doctor today about Total Ca2+ 5 mg/dL.");
  });
});
