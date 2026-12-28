import { expect, test } from "vitest";
import beforePsa from "../fixtures/before-psa.json";
import cellCounts from "../fixtures/cell-counts.json";
import childAntibody from "../fixtures/child-antibody.json";
import childBlood from "../fixtures/child-blood.json";
import childLab from "../fixtures/child-lab.json";
import childZinc from "../fixtures/child-zinc.json";
import femaleApolipoproteins from "../fixtures/female-apolipoproteins.json";
import femaleBeforeFifty from "../fixtures/female-before-fifty.json";
import femaleBlood from "../fixtures/female-blood.json";
import femaleEcg from "../fixtures/female-ecg.json";
import femaleFifty from "../fixtures/female-fifty.json";
import femaleHormones from "../fixtures/female-hormones.json";
import glucosePeptide from "../fixtures/glucose-peptide.json";
import highBloodPressure from "../fixtures/high-blood-pressure.json";
import highHomaIr from "../fixtures/high-homa-ir.json";
import maleApolipoproteins from "../fixtures/male-apolipoproteins.json";
import maleEcg from "../fixtures/male-ecg.json";
import maleFifty from "../fixtures/male-fifty.json";
import maleHormones from "../fixtures/male-hormones.json";
import minerals from "../fixtures/minerals.json";
import otherHormones from "../fixtures/other-hormones.json";
import psaThreshold from "../fixtures/psa-threshold.json";
import teenFemale from "../fixtures/teen-female.json";
import teenMale from "../fixtures/teen-male.json";
import thyroidSignal from "../fixtures/thyroid-signal.json";
import urineKidney from "../fixtures/urine-kidney.json";
import vitaminUnits from "../fixtures/vitamin-units.json";
import { runEngine, verdictCaveats, type EngineInput, type MarkerStatus } from "./index.js";

const panels = {
  "before-psa": beforePsa,
  "cell-counts": cellCounts,
  "child-antibody": childAntibody,
  "child-blood": childBlood,
  "child-lab": childLab,
  "child-zinc": childZinc,
  "female-apolipoproteins": femaleApolipoproteins,
  "female-before-fifty": femaleBeforeFifty,
  "female-blood": femaleBlood,
  "female-ecg": femaleEcg,
  "female-fifty": femaleFifty,
  "female-hormones": femaleHormones,
  "glucose-peptide": glucosePeptide,
  "high-blood-pressure": highBloodPressure,
  "high-homa-ir": highHomaIr,
  "male-apolipoproteins": maleApolipoproteins,
  "male-ecg": maleEcg,
  "male-fifty": maleFifty,
  "male-hormones": maleHormones,
  minerals,
  "other-hormones": otherHormones,
  "psa-threshold": psaThreshold,
  "teen-female": teenFemale,
  "teen-male": teenMale,
  "thyroid-signal": thyroidSignal,
  "urine-kidney": urineKidney,
  "vitamin-units": vitaminUnits,
};

type Panel = keyof typeof panels;
type Bound = number | null;
type Bands = [source: string, low: Bound, high: Bound, watchLow: Bound, watchHigh: Bound];

function marker(
  markerKey: string,
  value: number,
  unit: string,
  status: MarkerStatus,
  bands: Bands | null,
) {
  if (!bands) return { markerKey, value, unit, status, calibrated: null };
  const [source, optimalLow, optimalHigh, watchLow, watchHigh] = bands;
  return {
    markerKey,
    value,
    unit,
    status,
    calibrated: { source, optimalLow, optimalHigh, watchLow, watchHigh },
  };
}

const childHemoglobin = marker("hemoglobin", 11.7, "g/dL", "optimal", [
  "whoAnaemia2024",
  11.5,
  15.5,
  11,
  16.5,
]);
const maleZinc = marker("zinc", 72, "µg/dL", "watch", ["izincg2012", 74, null, 61, null]);
const femaleZinc = marker("zinc", 72, "µg/dL", "optimal", ["izincg2012", 70, null, 59, null]);
const femaleCk = marker("ck_total", 240, "U/L", "watch", ["tietz2022", null, 192, null, 400]);
const femaleCopper = marker("copper", 76, "µg/dL", "watch", ["tietz2022", 80, 155, 70, 175]);
const apoB = marker("apolipoprotein_b", 90, "mg/dL", "optimal", [
  "escEas2019",
  null,
  99,
  null,
  129,
]);
const heartRate = marker("heart_rate", 74, "bpm", "optimal", ["ahaHeartRate", 60, 100, 50, 110]);
const fastingGlucose = marker("glucose_fasting", 90, "mg/dL", "optimal", [
  "ada2025",
  70,
  99,
  54,
  125,
]);

const expected = {
  "high-blood-pressure": [
    fastingGlucose,
    marker("insulin_fasting", 6, "µIU/mL", "optimal", ["tietz2022", 2, 12, 2, 25]),
    marker("systolic_bp", 150, "mmHg", "risk", ["accAha2017", null, 119, null, 139]),
  ],
  "high-homa-ir": [
    fastingGlucose,
    marker("insulin_fasting", 10, "µIU/mL", "optimal", ["tietz2022", 2, 12, 2, 25]),
  ],
  "child-lab": [
    childHemoglobin,
    marker("glucose_fasting", 85, "mg/dL", "optimal", ["lab", 65, 97, 65, 97]),
    marker("zinc", 72, "µg/dL", "unknown", null),
  ],
  "child-zinc": [childHemoglobin, maleZinc],
  "child-blood": [
    marker("hemoglobin", 11.7, "g/dL", "watch", ["whoAnaemia2024", 12, 16, 11, 17]),
    femaleZinc,
  ],
  "teen-male": [
    marker("hemoglobin", 12.5, "g/dL", "watch", ["whoAnaemia2024", 13, 16.5, 11, 18.5]),
    maleZinc,
  ],
  "teen-female": [
    marker("hemoglobin", 12.5, "g/dL", "optimal", ["whoAnaemia2024", 12, 16, 11, 16.5]),
    femaleZinc,
  ],
  "child-antibody": [
    marker("anti_hbs", 10, "mIU/mL", "optimal", ["acipHepB2018", 10, null, 0, null]),
    { ...childHemoglobin, value: 12.9 },
  ],
  "female-blood": [
    marker("hematocrit", 38, "%", "optimal", ["dacie2017", 36, 46, 33, 48]),
    marker("rbc_count", 4.2, "10^6/µL", "optimal", ["dacie2017", 3.8, 4.8, 3.5, 5.4]),
    marker("iron", 56, "µg/dL", "optimal", ["tietz2022", 50, 170, 40, 200]),
    marker("transferrin", 260, "mg/dL", "optimal", ["tietz2022", 200, 360, 180, 400]),
    marker("reticulocyte_count", 1.4, "%", "optimal", ["dacie2017", 0.5, 2.5, 0.3, 3]),
  ],
  "female-before-fifty": [
    marker("esr", 25, "mm/hr", "watch", ["dacie2017", null, 20, null, 35]),
    femaleCk,
    femaleCopper,
    marker("ggt", 40, "U/L", "watch", ["tietz2022", null, 36, null, 72]),
  ],
  "female-fifty": [
    marker("esr", 25, "mm/hr", "optimal", ["dacie2017", null, 30, null, 45]),
    femaleCk,
    femaleCopper,
    marker("uric_acid", 6.4, "mg/dL", "watch", ["tietz2022", null, 6, null, 7]),
  ],
  "male-fifty": [
    marker("esr", 19, "mm/hr", "optimal", ["dacie2017", null, 20, null, 35]),
    marker("ck_total", 240, "U/L", "optimal", ["tietz2022", null, 308, null, 600]),
    marker("copper", 76, "µg/dL", "optimal", ["tietz2022", 70, 140, 60, 160]),
  ],
  "before-psa": [
    marker("psa_total", 4.2, "ng/mL", "unknown", null),
    marker("estradiol", 32.7, "pg/mL", "optimal", ["tietz2022", 11, 44, 8, 60]),
    marker("lh", 5, "mIU/mL", "optimal", ["tietz2022", 1.7, 8.6, 1.2, 12]),
    marker("fsh", 7, "mIU/mL", "optimal", ["tietz2022", 1.5, 12.4, 1, 18]),
  ],
  "psa-threshold": [
    marker("psa_total", 4.2, "ng/mL", "watch", ["catalona1991", null, 4, null, 10]),
    marker("nt_probnp", 127, "pg/mL", "watch", ["escHf2021", null, 124, null, 300]),
  ],
  "female-hormones": [
    marker("testosterone_total", 58, "ng/dL", "optimal", ["tietz2022", 15, 70, 8, 90]),
    marker("testosterone_free", 6.9, "pg/mL", "watch", ["tietz2022", 0.6, 6.8, 0.3, 9]),
    marker("shbg", 65, "nmol/L", "optimal", ["tietz2022", 18, 144, 14, 160]),
    marker("prolactin", 18.9, "ng/mL", "optimal", ["tietz2022", null, 23.3, null, 35]),
    marker("estradiol", 68.1, "pg/mL", "unknown", null),
  ],
  "male-hormones": [
    marker("testosterone_total", 260, "ng/dL", "watch", ["travison2017", 264, 916, 200, 1100]),
    marker("testosterone_free", 60, "pg/mL", "optimal", ["tietz2022", 50, 210, 35, 250]),
    marker("shbg", 65, "nmol/L", "watch", ["tietz2022", 10, 57, 8, 70]),
    marker("prolactin", 18.9, "ng/mL", "watch", ["tietz2022", null, 15.2, null, 25]),
  ],
  "other-hormones": [
    marker("testosterone_total", 260, "ng/dL", "unknown", null),
    marker("testosterone_free", 60, "pg/mL", "unknown", null),
  ],
  minerals: [
    marker("ionized_calcium", 4.57, "mg/dL", "watch", ["tietz2022", 4.6, 5.3, 4.4, 5.6]),
    marker("magnesium", 1.9, "mg/dL", "optimal", ["tietz2022", 1.7, 2.4, 1.5, 2.6]),
    marker("phosphorus", 3.7, "mg/dL", "optimal", ["tietz2022", 2.5, 4.5, 2.2, 5]),
    marker("pth", 66, "pg/mL", "watch", ["tietz2022", 15, 65, 10, 80]),
  ],
  "glucose-peptide": [
    marker("glucose_random", 141, "mg/dL", "watch", ["ada2025", 70, 139, 54, 199]),
    marker("c_peptide", 1.81, "ng/mL", "optimal", ["tietz2022", 0.8, 3.1, 0.5, 4]),
    marker("fructosamine", 278, "µmol/L", "optimal", ["tietz2022", null, 285, null, 320]),
  ],
  "cell-counts": [
    marker("neutrophils_abs", 1.85, "10^3/µL", "watch", ["dacie2017", 2, 7, 1.5, 8]),
    marker("platelet_count", 154, "10^3/µL", "optimal", ["dacie2017", 150, 410, 100, 450]),
    marker("immature_granulocytes_pct", 0.5, "%", "optimal", ["tietz2022", null, 0.5, null, 2]),
    marker("immature_granulocytes_abs", 0.04, "10^3/µL", "optimal", [
      "tietz2022",
      null,
      0.05,
      null,
      0.1,
    ]),
    marker("nrbc_pct", 0.1, "/100 WBC", "optimal", ["tietz2022", null, 0.1, null, 1]),
  ],
  "urine-kidney": [
    marker("urine_albumin", 40, "mg/L", "watch", ["tietz2022", null, 19, null, 200]),
    marker("urine_creatinine", 113.1, "mg/dL", "optimal", ["tietz2022", 20, 300, 10, 400]),
    marker("urine_acr", 35.4, "mg/g", "watch", ["kdigo2024", null, 29, null, 300]),
    marker("egfr", 79, "mL/min/1.73m²", "watch", ["kdigo2024", 90, null, 60, null]),
    marker("cystatin_c", 1.06, "mg/L", "watch", ["tietz2022", null, 1, null, 1.2]),
    marker("urine_leukocyte_esterase", 0, "grade", "optimal", ["simerville2005", null, 0, null, 1]),
  ],
  "female-apolipoproteins": [
    apoB,
    marker("apolipoprotein_a1", 106, "mg/dL", "watch", ["tietz2022", 108, null, 97, null]),
  ],
  "male-apolipoproteins": [
    apoB,
    marker("apolipoprotein_a1", 106, "mg/dL", "optimal", ["tietz2022", 104, null, 94, null]),
  ],
  "vitamin-units": [
    marker("vitamin_a", 40.1, "µg/dL", "optimal", ["whoRetinol2011", 30, 80, 20, 100]),
    marker("vitamin_e", 5.2, "mg/L", "optimal", ["iomAntioxidants2000", 5.2, null, 4.3, null]),
    marker("vitamin_b6", 24.3, "nmol/L", "optimal", ["tietz2022", 20, 125, 15, 200]),
  ],
  "thyroid-signal": [
    marker("tsh", 0.3, "µIU/mL", "watch", ["ataAace2012", 0.45, 4.12, 0.1, 10]),
    marker("free_t4", 1.85, "ng/dL", "watch", ["tietz2022", 0.9, 1.7, 0.7, 2]),
  ],
  "female-ecg": [
    marker("qtc_interval", 455, "ms", "optimal", ["rautaharju2009", null, 459, null, 499]),
    heartRate,
  ],
  "male-ecg": [
    marker("qtc_interval", 455, "ms", "watch", ["rautaharju2009", null, 449, null, 499]),
    heartRate,
  ],
} satisfies Record<Panel, ReturnType<typeof marker>[]>;

function assessPanel(name: Panel) {
  return runEngine(panels[name] as EngineInput);
}

test.each(Object.keys(panels) as Panel[])(
  "%s uses the expected units, ranges and statuses",
  async (name) => {
    const output = assessPanel(name);
    expect(output.markers).toMatchObject(expected[name]);
    const ecgOnly = name === "male-ecg" || name === "female-ecg";
    const omitSuggestions = panels[name].profile.ageYears < 18 || ecgOnly;
    const omitVerdict = ecgOnly || name === "before-psa" || name === "child-lab";
    const snapshot = {
      ...output,
      verdict: omitVerdict ? undefined : output.verdict,
      unmeasured: omitSuggestions ? undefined : output.unmeasured,
      followUps: output.followUps
        .filter((item) => !omitSuggestions || item.kind !== "measure")
        .map((item) => {
          const { kind, markerKey, rank } = item;
          return kind === "measure" ? { kind, markerKey, rank } : item;
        }),
    };
    await expect(`${JSON.stringify(snapshot, null, 2)}\n`).toMatchFileSnapshot(
      `../fixtures/${name}.expected.json`,
    );
  },
);

test("the same ApoB to ApoA1 ratio is watch for women and optimal for men", () => {
  expect(assessPanel("female-apolipoproteins").derived).toMatchObject([
    marker("apob_apoa1_ratio", 0.85, "ratio", "watch", ["millan2009", null, 0.8, null, 0.9]),
  ]);
  expect(assessPanel("male-apolipoproteins").derived).toMatchObject([
    marker("apob_apoa1_ratio", 0.85, "ratio", "optimal", ["millan2009", null, 0.9, null, 1]),
  ]);
});

test("a child with a printed glucose range gets both converted bounds", () => {
  expect(assessPanel("child-lab").markers[1]?.labRange).toEqual({ low: 65, high: 97 });
});

test("a panel without a matching sex range has no scored markers", () => {
  const output = assessPanel("other-hormones");
  expect(output.score.overall).toBe(0);
  expect(output.moveFirst).toEqual([]);
  expect(output.verdict).toBe(
    "We could not check any marker on this report against a calibrated range.",
  );
  expect(verdictCaveats(output.verdict)).toEqual([output.verdict]);
});

test("a watch ECG measurement stays outside the lab score and ranking", () => {
  const output = assessPanel("male-ecg");
  expect(output.score.overall).toBe(0);
  expect(output.moveFirst).toEqual([]);
});

test("an ECG reports checked measurements and asks for a doctor review", () => {
  expect(assessPanel("male-ecg").verdict).toBe(
    "Markers in your calibrated ranges: 1 of 2. Ask your doctor to read the full report.",
  );
  expect(assessPanel("female-ecg").verdict).toBe(
    "Markers in your calibrated ranges: 2 of 2. Ask your doctor to read the full report.",
  );
});

test("height does not add an unchecked marker to an ECG verdict", () => {
  const ecg = maleEcg as EngineInput;
  const values = [...ecg.values, { rawName: "Height", value: 170, unit: "cm" }];
  const output = runEngine({ ...ecg, values });
  expect(output.verdict).toBe(
    "Markers in your calibrated ranges: 1 of 2. Ask your doctor to read the full report.",
  );
  expect(output.followUps).toEqual(runEngine({ ...ecg, values: [] }).followUps);
  const lab = { rawName: "TSH", value: 2, unit: "bananas" };
  expect(runEngine({ ...ecg, values: [...values, lab] }).verdict).toBe(
    "We could not check any marker on this report against a calibrated range. Ask your doctor about each other value outside its calibrated range.",
  );
});

test("a checked heart rate cannot stand in for unmapped lab values", () => {
  const ecg = maleEcg as EngineInput;
  const lab = { rawName: "Serum Zonulin", value: 12, unit: "ng/mL" };
  const output = runEngine({ profile: ecg.profile, values: [lab, ecg.values[1]!] });
  expect(output.unmapped).toEqual([lab]);
  expect(output.markers).toMatchObject([{ markerKey: "heart_rate", status: "optimal" }]);
  expect(output.verdict).toBe(
    "We could not check any marker on this report against a calibrated range.",
  );
});

test("a child gets no suggestions to measure missing markers", () => {
  const output = assessPanel("child-lab");
  expect(output.unmeasured).toEqual([]);
  expect(output.followUps).toEqual([]);
  expect(output.verdict).toBe(
    "2 of 2 markers sit in your calibrated ranges. Markers that we could not check: 1.",
  );
});

test("the verdict counts PSA as unchecked below its age threshold", () => {
  expect(assessPanel("before-psa").verdict).toBe(
    "3 of 3 markers sit in your calibrated ranges. Markers that we could not check: 1.",
  );
});

test("high blood pressure and an unchecked marker give both headline caveats", () => {
  const panel = highBloodPressure as EngineInput;
  const lab = { rawName: "TSH", value: 2, unit: "bananas" };
  const { verdict } = runEngine({ ...panel, values: [...panel.values, lab] });
  expect(verdict).toBe(
    "2 of 2 markers sit in your calibrated ranges. Ask your doctor about each other value outside its calibrated range. Markers that we could not check: 1.",
  );
  expect(verdictCaveats(verdict)).toEqual([
    "Ask your doctor about each other value outside its calibrated range.",
    "Markers that we could not check: 1.",
  ]);
});

test("optimal blood pressure and HOMA-IR give the all-in-range verdict without caveats", () => {
  const panel = highBloodPressure as EngineInput;
  const values = panel.values.map((item) =>
    item.rawName === "Systolic blood pressure" ? { ...item, value: 115 } : item,
  );
  const { verdict } = runEngine({ ...panel, values });
  expect(verdict).toBe("All 2 markers sit in your calibrated ranges. Nothing needs to move first.");
  expect(verdictCaveats(verdict)).toEqual([]);
});

test("two optimal markers give the all-in-range verdict", () => {
  expect(assessPanel("teen-female").verdict).toBe(
    "All 2 markers sit in your calibrated ranges. Nothing needs to move first.",
  );
});

test("the kidney and thyroid patterns keep their uncertainty", () => {
  const renal = assessPanel("urine-kidney").patterns;
  const thyroid = assessPanel("thyroid-signal").patterns;
  expect(renal.find((item) => item.key === "kidney_watch")?.whatItSuggests).toBe(
    "Your kidneys may filter less well than usual. Albumin in the urine can be an early sign of kidney strain.",
  );
  expect(thyroid.find((item) => item.key === "hyperthyroidism")?.whatItSuggests).toBe(
    "Your thyroid may make too much hormone. This can cause a fast heartbeat, weight loss and a hot feeling.",
  );
});
