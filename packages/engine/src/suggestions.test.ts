import { describe, expect, test } from "vitest";
import type { AttentionAlert, AttentionVisit } from "./attention.js";
import { catalogByKey, urgentLimits } from "./catalog/index.js";
import { hasUncheckedPages, localizeSharedText, runEngine } from "./index.js";
import { buildSuggestions } from "./suggestions.js";
import type { EngineProfile, VisitMarker } from "./types.js";

const disclaimer = "MediWise is for information. Ask your doctor before you act on this.";
const headline = "Ask your doctor about a line in your ultrasound report.";
const stored = 'Your ultrasound report says: "Suspicious mass, malignancy not excluded."';

function row(
  markerKey: string,
  value: number,
  status: VisitMarker["status"],
  [calibratedLow, calibratedHigh]: [number | null, number | null],
  unit: string,
): VisitMarker {
  return { markerKey, value, valueText: null, unit, status, calibratedLow, calibratedHigh };
}

function visit(date: string, markers: VisitMarker[], reportId = `report-${date}`): AttentionVisit {
  return { reportId, date, markers };
}

const kinds = (visits: AttentionVisit[], alerts: AttentionAlert[] = []) =>
  buildSuggestions(visits, alerts).map(({ kind, markerKeys }) => [kind, ...markerKeys].join(":"));

test("a lab QTc at risk contributes to the doctor suggestion", () => {
  const report = visit("2026-02-01", [row("qtc_interval", 520, "risk", [null, 449], "ms")]);
  expect(kinds([report])).toEqual(["doctor_soon:qtc_interval"]);
});

test.each([5, 50])("stored ferritin %i with reversed bounds gives only doctor-soon", (value) => {
  const ferritin = row("ferritin", value, "risk", [30, 13], "ng/mL");
  expect(kinds([visit("2026-01-01", [ferritin])])).toEqual(["doctor_soon:ferritin"]);
});

describe("urgent limits with unreadable ranges", () => {
  const adult = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const child = { ageYears: 3, sex: "female", ancestry: "unknown" } as const;
  const reversed = { labLow: 17, labHigh: 13 };

  function report(
    readings: number | number[],
    markerKey = "hemoglobin",
    profile: EngineProfile = adult,
    bounds: Partial<typeof reversed> = reversed,
  ) {
    const { name, unit } = catalogByKey.get(markerKey)!;
    const values = Array.isArray(readings) ? readings : [readings];
    const output = runEngine({
      profile,
      values: values.map((value) => ({ markerKey, rawName: name, value, unit, ...bounds })),
    });
    const result = output.markers[0]!;
    const stored = row(
      result.markerKey,
      Number(result.value),
      result.status === "unknown" ? null : result.status,
      [result.calibrated?.optimalLow ?? null, result.calibrated?.optimalHigh ?? null],
      result.unit,
    );
    return { output, result, suggestions: kinds([visit("2026-01-01", [stored])]) };
  }

  test.each([5, 50])("ferritin %i keeps only doctor-soon after storage", (value) => {
    const { suggestions } = report(value, "ferritin", adult, { labLow: 30, labHigh: 13 });
    expect(suggestions).toEqual(["doctor_soon:ferritin"]);
  });

  test("a repeat leaves the adult male ferritin risk and retest in place", () => {
    const { output, result, suggestions } = report(
      [14, 50],
      "ferritin",
      { ...adult, sex: "male" },
      { labLow: 30, labHigh: 13 },
    );
    expect(result).toMatchObject({ value: 14, status: "risk" });
    expect(output.followUps).toContainEqual(
      expect.objectContaining({ markerKey: "ferritin", kind: "retest" }),
    );
    expect(suggestions).toContain("doctor_soon:ferritin");
  });

  test("a repeat preserves a child's urgent hemoglobin warning", () => {
    const { result, suggestions } = report([6, 9], "hemoglobin", child, { labLow: 8, labHigh: 4 });
    expect(result).toMatchObject({ value: 6, status: "risk" });
    expect(suggestions).toContain("doctor_now:hemoglobin");
  });

  test.each([5, 50])("ferritin %i outside reversed bounds takes priority over 20", (value) => {
    const { output, result, suggestions } = report([20, value], "ferritin", adult, {
      labLow: 30,
      labHigh: 13,
    });
    expect(result).toMatchObject({ markerKey: "ferritin", value, status: "risk" });
    expect(output.moveFirst[0]?.reason).toBe(`Ferritin is ${value} ng/mL.`);
    expect(output.followUps).toContainEqual(
      expect.objectContaining({ markerKey: "ferritin", kind: "retest" }),
    );
    expect(suggestions).toEqual(["doctor_soon:ferritin"]);
    expect(output.verdict.match(/Lab ranges that we could not read: \d+\./g)).toEqual([
      "Lab ranges that we could not read: 1.",
    ]);
  });

  test("an urgent reading between the printed ends still gives doctor-now", () => {
    const bounds = { labLow: 8, labHigh: 4 };
    const { output, result, suggestions } = report(6, "hemoglobin", adult, bounds);
    expect(result).toMatchObject({
      status: "risk",
      calibrated: null,
      deviation: -Number.MAX_SAFE_INTEGER,
    });
    expect(output.verdict).toContain("Lab ranges that we could not read: 1.");
    expect(output.moveFirst[0]?.markerKey).toBe("hemoglobin");
    expect(suggestions).toContain("doctor_now:hemoglobin");
  });

  test("an unreadable HbA1c range keeps the retest and doctor warning without a habit", () => {
    const { suggestions } = report(8, "hba1c", child, { labLow: 6, labHigh: 4 });
    expect(suggestions).toContain("doctor_soon:hba1c");
    expect(suggestions).toContain("retest:hba1c");
    expect(suggestions).not.toContain("habit:hba1c");
  });

  test.each([6, 21])("hemoglobin %i keeps the urgent warning without a range", (value) => {
    const { output, result, suggestions } = report(value);
    expect(result).toMatchObject({ status: "risk", calibrated: null });
    expect(result).not.toHaveProperty("labRange");
    expect(result.deviation).toBe((value === 6 ? -1 : 1) * Number.MAX_SAFE_INTEGER);
    expect(output.verdict).toContain("Lab ranges that we could not read: 1.");
    expect(suggestions).toContain("doctor_now:hemoglobin");
    const reason = output.moveFirst[0]!.reason;
    expect(reason).toBe(`Hemoglobin is ${value} g/dL.`);
    expect(localizeSharedText(reason)).toBe(`Hemoglobin का नतीजा ${value} g/dL है।`);
  });

  const cases = Object.entries(urgentLimits).flatMap(([markerKey, limit]) =>
    [adult, child].flatMap((profile) =>
      (["below", "above"] as const).flatMap((side) => {
        const bound = limit[side];
        if (!bound) return [];
        const value = bound.value + (side === "below" ? -1 : 1);
        return [{ markerKey, profile, side, value }];
      }),
    ),
  );

  test.each(cases)(
    "$markerKey $side its urgent limit at age $profile.ageYears gives doctor-now",
    ({ markerKey, profile, value }) => {
      expect(report(value, markerKey, profile).suggestions).toContain(`doctor_now:${markerKey}`);
    },
  );

  test.each([6.6, 10, 19.9])("hemoglobin %s outside both ends keeps doctor-soon", (value) => {
    const { output, result, suggestions } = report(value);
    expect(result).toMatchObject({
      status: "risk",
      calibrated: { optimalLow: 17, optimalHigh: 13 },
    });
    expect(suggestions).toContain("doctor_soon:hemoglobin");
    expect(suggestions).not.toContain("doctor_now:hemoglobin");
    expect(output.followUps.some(({ kind }) => kind === "supplement")).toBe(false);
    expect(output.verdict).toContain("Lab ranges that we could not read: 1.");
    expect(output.verdict).not.toContain("Markers that we could not check:");
    expect(hasUncheckedPages(output.verdict)).toBe(true);
  });

  test.each(cases)(
    "$markerKey $side its urgent limit without printed bounds gives doctor-now at age $profile.ageYears",
    ({ markerKey, profile, value, side }) => {
      const { result, suggestions, output } = report(value, markerKey, profile, {});
      expect(suggestions).toContain(`doctor_now:${markerKey}`);
      if (result.calibrated) return;
      expect(result.status).toBe("risk");
      expect(result.deviation).toBe((side === "below" ? -1 : 1) * Number.MAX_SAFE_INTEGER);
      expect(output.followUps.some(({ kind }) => kind === "supplement")).toBe(false);
    },
  );

  test("critical hemoglobin without printed bounds ranks first and gets a retest", () => {
    const { output, result, suggestions } = report(5, "hemoglobin", adult, {});
    expect(result).toMatchObject({ status: "risk", calibrated: null });
    expect(output.moveFirst[0]?.markerKey).toBe("hemoglobin");
    expect(output.followUps[0]).toMatchObject({ markerKey: "hemoglobin", kind: "retest" });
    expect(suggestions).toContain("doctor_now:hemoglobin");
  });

  test("only numeric hemoglobin past a limit in a known unit triggers the fallback", () => {
    const reading = { rawName: "Hemoglobin", value: 6 };
    for (const item of [
      reading,
      { ...reading, value: "5", unit: "g/dL" },
      { ...reading, value: 14, unit: "g/dL" },
      { ...reading, value: 6.6, unit: "g/dL" },
      { ...reading, value: 19.9, unit: "g/dL" },
      { ...reading, unit: "cups", ...reversed },
    ]) {
      expect(runEngine({ profile: adult, values: [item] }).markers[0]!.status).toBe("unknown");
    }
  });
});

describe("doctor-now", () => {
  test("an open study alert line gives doctor-now with its report, its headline and no marker", () => {
    const [suggestion] = buildSuggestions(
      [],
      [{ reportId: "usg", date: "2026-03-01", title: stored }],
    );
    expect(suggestion).toMatchObject({
      kind: "doctor_now",
      markerKeys: [],
      reportId: "usg",
      date: "2026-03-01",
      title: headline,
      next: "Book a visit with your doctor. Do not wait for your next test. Take this report with you.",
    });
  });

  test("the printed report line never reaches the text, and a title of an unknown shape reads as a test", () => {
    const [known, unknown] = buildSuggestions(
      [],
      [
        { reportId: "usg", date: "2026-03-02", title: stored },
        { reportId: "odd", date: "2026-03-01", title: "Something else: cancer" },
      ],
    );
    expect(known?.title).toBe(headline);
    expect(unknown?.title).toBe("Ask your doctor about a line in your test report.");
    expect(JSON.stringify([known, unknown])).not.toMatch(/malignancy|mass|cancer/i);
  });

  test("two alerted lines of one report give one doctor-now", () => {
    const second = 'Your ultrasound report says: "Lesion in segment IV."';
    expect(
      kinds(
        [],
        [
          { reportId: "usg", date: "2026-03-01", title: stored },
          { reportId: "usg", date: "2026-03-01", title: second },
        ],
      ),
    ).toEqual(["doctor_now"]);
  });

  test("a settled alert line gives no suggestion", () => {
    const settled: AttentionAlert = {
      reportId: "usg",
      date: "2026-03-01",
      title: stored,
      settlement: { state: "settled", reportId: "usg-2" },
    };
    expect(buildSuggestions([], [settled])).toEqual([]);
  });

  test("a value past the high or low urgent limit gives only doctor-now for that marker", () => {
    const suggestions = buildSuggestions([
      visit("2026-03-01", [
        row("potassium", 6.8, "risk", [3.5, 5], "mmol/L"),
        row("glucose_fasting", 40, "risk", [70, 99], "mg/dL"),
      ]),
    ]);
    expect(suggestions.map(({ kind, markerKeys }) => [kind, markerKeys])).toEqual([
      ["doctor_now", ["potassium"]],
      ["doctor_now", ["glucose_fasting"]],
    ]);
    expect(suggestions[0]).toMatchObject({
      title: "See a doctor today about your Potassium",
      why: "Your Potassium result in this report is far outside the usual range.",
      next: "See a doctor today and take this report with you. If you feel unwell, go to an emergency department now.",
      sources: [expect.objectContaining({ id: "kost1990" })],
    });
    expect(suggestions[1]?.sources).toEqual([expect.objectContaining({ id: "ada2025" })]);
  });

  test("a high glucose past the urgent limit gives no habit next to doctor-now", () => {
    expect(
      kinds([visit("2026-03-01", [row("glucose_random", 520, "risk", [70, 139], "mg/dL")])]),
    ).toEqual(["doctor_now:glucose_random"]);
  });

  test("a marker past its urgent limit stops habit lines for every marker of its block", () => {
    expect(
      kinds([
        visit("2026-03-01", [
          row("glucose_fasting", 520, "risk", [70, 99], "mg/dL"),
          row("hba1c", 6, "watch", [null, 5.6], "%"),
        ]),
      ]),
    ).toEqual(["doctor_now:glucose_fasting", "retest:hba1c"]);
  });

  test("a risk value inside the urgent limit gives doctor-soon, not doctor-now", () => {
    expect(
      kinds([visit("2026-03-01", [row("potassium", 5.8, "risk", [3.5, 5], "mmol/L")])]),
    ).toEqual(["doctor_soon:potassium"]);
  });

  test("a value in a unit that is not the catalog unit never gives doctor-now", () => {
    expect(
      kinds([visit("2026-03-01", [row("potassium", 6.8, "risk", [3.5, 5], "mEq/L")])]),
    ).toEqual(["doctor_soon:potassium"]);
  });

  test("a watch value past a limit gives no doctor-now, because the limit needs a risk status", () => {
    expect(
      kinds([visit("2026-03-01", [row("systolic_bp", 185, "watch", [null, 119], "mmHg")])]),
    ).not.toContain("doctor_now:systolic_bp");
  });
});

describe("doctor-soon", () => {
  test("every risk marker goes into one suggestion, furthest from optimal first", () => {
    const [soon] = buildSuggestions([
      visit("2026-03-01", [
        row("uric_acid", 9, "risk", [null, 6.8], "mg/dL"),
        row("ldl_cholesterol", 200, "risk", [null, 99], "mg/dL"),
      ]),
    ]);
    expect(soon).toMatchObject({
      kind: "doctor_soon",
      markerKeys: ["ldl_cholesterol", "uric_acid"],
      title: "Show 2 results to your doctor",
      why: "These 2 results are well outside your calibrated range.",
    });
  });

  test("a watch marker alone gives no doctor-soon", () => {
    expect(
      kinds([visit("2026-03-01", [row("ldl_cholesterol", 140, "watch", [null, 99], "mg/dL")])]),
    ).not.toContain("doctor_soon:ldl_cholesterol");
  });
});

describe("supplement-ask", () => {
  test("a low supplementable marker gives supplement-ask with no dose", () => {
    const suggestion = buildSuggestions([
      visit("2026-03-01", [row("vitamin_d", 18, "risk", [30, 100], "ng/mL")]),
    ]).find(({ kind }) => kind === "supplement_ask");
    expect(suggestion).toMatchObject({
      markerKeys: ["vitamin_d"],
      title: "Ask your doctor about a supplement for low Vitamin D (25-OH)",
      next: "Ask your doctor if a supplement is right for you. Do not start one on your own.",
    });
  });

  test("a high supplementable marker gives no supplement-ask", () => {
    expect(
      kinds([visit("2026-03-01", [row("ferritin", 600, "risk", [45, 300], "ng/mL")])]),
    ).toEqual(["doctor_soon:ferritin"]);
  });
});

describe("retest", () => {
  test("a watch HbA1c gets a retest due 52 weeks after it was measured, with its source", () => {
    const retest = buildSuggestions([
      visit("2026-01-01", [row("hba1c", 6, "watch", [null, 5.6], "%")]),
    ]).find(({ kind }) => kind === "retest");
    expect(retest).toMatchObject({
      markerKeys: ["hba1c"],
      dueOn: "2026-12-31",
      why: "Your latest HbA1c is outside your calibrated range.",
      next: "Book a retest of HbA1c about 52 weeks after your last test. Take both reports to your doctor.",
      sources: [expect.objectContaining({ id: "aafpAda2018" })],
    });
  });

  test("a marker with no sourced interval gets no retest", () => {
    expect(
      kinds([visit("2026-01-01", [row("ldl_cholesterol", 140, "watch", [null, 99], "mg/dL")])]),
    ).not.toContain("retest:ldl_cholesterol");
  });
});

describe("habit", () => {
  test("a high LDL gets its habits, what raises and lowers it, and the source", () => {
    const [habit] = buildSuggestions([
      visit("2026-03-01", [row("ldl_cholesterol", 140, "watch", [null, 99], "mg/dL")]),
    ]);
    expect(habit).toMatchObject({
      kind: "habit",
      title: "Habits that can help your LDL cholesterol",
      why: "Your latest LDL cholesterol is above your calibrated range.",
      habits: expect.arrayContaining([expect.stringContaining("fibre")]),
      raises: expect.arrayContaining(["Weight gain"]),
      lowers: expect.arrayContaining(["Regular activity"]),
      sources: [expect.objectContaining({ id: "ahaAcc2018" })],
    });
    expect(habit?.next).toBe(habit?.habits?.join(" "));
  });

  test("markers that share habit lines get one habit suggestion that names them all", () => {
    const habits = buildSuggestions([
      visit("2026-03-01", [
        row("total_cholesterol", 220, "watch", [null, 199], "mg/dL"),
        row("ldl_cholesterol", 140, "watch", [null, 99], "mg/dL"),
      ]),
    ]).filter(({ kind }) => kind === "habit");
    expect(habits).toHaveLength(1);
    expect(habits[0]).toMatchObject({
      markerKeys: ["ldl_cholesterol", "total_cholesterol"],
      title: "Habits that can help your LDL cholesterol and Total cholesterol",
      why: "These 2 results are above your calibrated range.",
    });
  });

  test("a low vitamin D gets habits on its low side", () => {
    expect(
      kinds([visit("2026-03-01", [row("vitamin_d", 25, "watch", [30, 100], "ng/mL")])]),
    ).toEqual(["supplement_ask:vitamin_d", "habit:vitamin_d"]);
  });

  test("a low BMI gets no habit, because the habits address a high BMI", () => {
    expect(
      kinds([visit("2026-03-01", [row("bmi", 17.5, "watch", [18.5, 24.9], "kg/m²")])]),
    ).toEqual([]);
  });

  test("a marker with no lifestyle lines gets no habit", () => {
    expect(kinds([visit("2026-03-01", [row("basophils_pct", 2, "watch", [0, 1], "%")])])).toEqual(
      [],
    );
  });
});

describe("text edges", () => {
  test("a habit block of more than two markers names two and counts the rest", () => {
    const [habit] = buildSuggestions([
      visit("2026-03-01", [
        row("glucose_fasting", 110, "watch", [70, 99], "mg/dL"),
        row("hba1c", 6, "watch", [null, 5.6], "%"),
        row("insulin_fasting", 15, "watch", [2, 12], "µIU/mL"),
      ]),
    ]).filter(({ kind }) => kind === "habit");
    expect(habit?.markerKeys).toHaveLength(3);
    expect(habit?.title).toMatch(/^Habits that can help your [^,]+, [^,]+ and 1 more$/);
    expect(habit?.why).toBe("These 3 results are above your calibrated range.");
  });

  test("a risk HbA1c retest says well outside and uses the 13-week risk interval", () => {
    const retest = buildSuggestions([
      visit("2026-01-01", [row("hba1c", 7.5, "risk", [null, 5.6], "%")]),
    ]).find(({ kind }) => kind === "retest");
    expect(retest).toMatchObject({
      why: "Your latest HbA1c is well outside your calibrated range.",
      dueOn: "2026-04-02",
    });
  });

  test("a row whose marker is not in the catalog gives no suggestion", () => {
    expect(kinds([visit("2026-03-01", [row("not_a_marker", 99, "risk", [1, 2], "x")])])).toEqual(
      [],
    );
  });
});

describe("what gives nothing", () => {
  test("optimal markers, and a worsening marker that is still optimal, give no suggestion", () => {
    expect(
      buildSuggestions([
        visit("2026-01-01", [row("ldl_cholesterol", 70, "optimal", [null, 99], "mg/dL")]),
        visit("2026-03-01", [row("ldl_cholesterol", 95, "optimal", [null, 99], "mg/dL")]),
      ]),
    ).toEqual([]);
  });

  test("an earlier risk value that a later optimal value replaced gives no suggestion", () => {
    expect(
      buildSuggestions([
        visit("2026-01-01", [row("ldl_cholesterol", 200, "risk", [null, 99], "mg/dL")]),
        visit("2026-03-01", [row("ldl_cholesterol", 90, "optimal", [null, 99], "mg/dL")]),
      ]),
    ).toEqual([]);
  });
});

describe("order, rank and text", () => {
  const visits = [
    visit("2026-01-01", [
      row("hba1c", 6, "watch", [null, 5.6], "%"),
      row("vitamin_d", 18, "risk", [30, 100], "ng/mL"),
      row("ldl_cholesterol", 140, "watch", [null, 99], "mg/dL"),
      row("sodium", 115, "risk", [136, 145], "mmol/L"),
    ]),
  ];
  const alerts = [{ reportId: "usg", date: "2026-02-01", title: stored }];

  test("kinds come doctor-now, doctor-soon, supplement-ask, retest, habit, ranked from 1", () => {
    const suggestions = buildSuggestions(visits, alerts);
    expect(suggestions.map(({ kind, markerKeys }) => [kind, ...markerKeys].join(":"))).toEqual([
      "doctor_now",
      "doctor_now:sodium",
      "doctor_soon:vitamin_d",
      "supplement_ask:vitamin_d",
      "retest:hba1c",
      "habit:vitamin_d",
      "habit:ldl_cholesterol",
      "habit:hba1c",
    ]);
    expect(suggestions.map(({ rank }) => rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("every suggestion carries the disclaimer word for word", () => {
    for (const suggestion of buildSuggestions(visits, alerts)) {
      expect(suggestion.disclaimer).toBe(disclaimer);
    }
  });

  test("Hindi gives Hindi text, Hindi habit lines and the Hindi disclaimer", () => {
    const suggestions = buildSuggestions(visits, alerts, "hi");
    expect(suggestions[0]?.title).toBe("अपनी अल्ट्रासाउंड रिपोर्ट की एक लाइन के बारे में डॉक्टर से पूछें।");
    expect(suggestions.find(({ kind }) => kind === "supplement_ask")?.title).toBe(
      "कम Vitamin D (25-OH) के लिए सप्लीमेंट के बारे में डॉक्टर से पूछें",
    );
    expect(suggestions.find(({ kind }) => kind === "habit")?.habits?.[0]).toMatch(
      /\p{Script=Devanagari}/u,
    );
    for (const { disclaimer: text } of suggestions) {
      expect(text).toBe("MediWise सिर्फ़ जानकारी के लिए है। इस पर कुछ भी करने से पहले अपने डॉक्टर से पूछें।");
    }
  });
});

test("a single urgent value refers to the report that contains it", () => {
  const visits = [visit("2026-01-01", [row("hemoglobin", 5, "risk", [null, null], "g/dL")])];
  expect(buildSuggestions(visits)[0]?.why).toBe(
    "Your Hemoglobin result in this report is far outside the usual range.",
  );
  expect(buildSuggestions(visits, [], "hi")[0]?.why).toBe(
    "इस रिपोर्ट में आपका Hemoglobin सामान्य रेंज से बहुत बाहर है।",
  );
});

test("a later unchecked result leaves the urgent warning on the original report", () => {
  const visits = [
    visit("2026-01-01", [row("hemoglobin", 5, "risk", [null, null], "g/dL")]),
    visit("2026-02-01", [row("hemoglobin", 14, null, [null, null], "g/dL")]),
  ];
  expect(buildSuggestions(visits)[0]).toMatchObject({
    kind: "doctor_now",
    reportId: "report-2026-01-01",
    why: "Your Hemoglobin result in this report is far outside the usual range.",
  });
  expect(buildSuggestions(visits, [], "hi")[0]?.why).toBe(
    "इस रिपोर्ट में आपका Hemoglobin सामान्य रेंज से बहुत बाहर है।",
  );
});

test("a held-only report keeps suggestions from unrelated markers", () => {
  const first = visit("2026-01-01", [row("homocysteine", 18, "risk", [5, 10], "µmol/L")]);
  const held = visit("2026-01-02", [row("wbc_count", 8000, null, [null, null], "/cu.mm")]);
  const before = buildSuggestions([first]);
  expect(before.length).toBeGreaterThan(0);
  expect(buildSuggestions([first, held])).toEqual(before);
});

const creatinine = { rawName: "Creatinine", value: 0.9, unit: "mg/dL" };

test.each([
  ...[
    "Kidney Profile",
    "CBC Urine",
    "ACR",
    "UACR",
    "A/C Ratio",
    "A:C Ratio",
    "UPCR",
    "Albumin to Creatinine Ratio",
    "Albumin:Creatinine Ratio",
    "Albumin Creatinine Ratio",
    "Protein/Creatinine Ratio",
    "Albumin/Creat Ratio",
    "Alb/Creat Ratio",
    "Microalb/Creat Ratio",
    "Protein/Creat Ratio",
    "Micro Alb",
    "Microalb",
    "Micro Albumin",
    "Micro-albumin",
    "Microalbuminuria",
    "Microalbumin Creatinine Ratio",
    "Spot Sample",
    "24 Hour Collection",
    "24 hr",
  ].map((panel) => ({ panel, rawName: "Creatinine", takeover: false })),
  { panel: undefined, rawName: "Creatinine (Spot)", takeover: false },
  ...[
    undefined,
    "CBC",
    "Renal Function Test",
    "  RENAL-Function Test (Serum) ",
    "Biochemistry",
    "Haematology",
    "Serum",
  ].map((panel) => ({ panel, rawName: "Creatinine", takeover: true })),
])("$rawName under $panel has takeover $takeover", ({ panel, rawName, takeover }) => {
  const repeat = { rawName, value: 112.5, unit: "mg/dL", ...(panel && { panel }) };
  const { markers } = runEngine({
    profile: { ageYears: 30, sex: "male", ancestry: "unknown" },
    values: [creatinine, repeat],
  });
  expect(markers[0]).toMatchObject({
    markerKey: "creatinine",
    value: takeover ? repeat.value : creatinine.value,
    unit: "mg/dL",
  });
  const stored = markers.map((result) =>
    row(
      result.markerKey,
      Number(result.value),
      result.status === "unknown" ? null : result.status,
      [result.calibrated?.optimalLow ?? null, result.calibrated?.optimalHigh ?? null],
      result.unit,
    ),
  );
  const suggestions = buildSuggestions([visit("2026-01-01", stored)]);
  expect(suggestions.some(({ kind }) => kind === "doctor_now")).toBe(takeover);
});

test.each([
  {
    first: { rawName: "Hemoglobin", value: 14, unit: "g/dL", labLow: 13, labHigh: 17 },
    second: { value: 1, unit: "g/dL" },
    panel: "Pleural Fluid",
  },
  {
    first: { rawName: "WBC", value: 7, unit: "10^3/µL" },
    second: { value: 3, unit: "cells/cumm" },
    panel: "CSF",
  },
  ...[
    "Albumin Creatinine Ratio (Spot)",
    "Albumin Creatinine Ratio",
    "Protein Creatinine Ratio",
    "Microalbumin",
  ].map((panel) => ({ first: creatinine, second: { value: 112.5, unit: "mg/dL" }, panel })),
])(
  "$panel keeps the blood value and gives no doctor-now suggestion",
  ({ first, second, panel }) => {
    const { markers, verdict } = runEngine({
      profile: { ageYears: 30, sex: "male", ancestry: "unknown" },
      values: [first, { rawName: first.rawName, ...second, panel }],
    });
    expect(markers[0]).toMatchObject({ value: first.value, unit: first.unit });
    expect(verdict).toContain(
      "Ask your doctor about each other value outside its calibrated range.",
    );
    const stored = markers.map((result) =>
      row(
        result.markerKey,
        Number(result.value),
        result.status === "unknown" ? null : result.status,
        [result.calibrated?.optimalLow ?? null, result.calibrated?.optimalHigh ?? null],
        result.unit,
      ),
    );
    expect(kinds([visit("2026-01-01", stored)])).not.toContainEqual(
      expect.stringMatching(/^doctor_now:/),
    );
  },
);

test("an urgent reading gives a doctor warning only when shown", () => {
  const profile = { ageYears: 30, sex: "other", ancestry: "unknown" } as const;
  const normal = { rawName: "Hemoglobin", value: 14, unit: "g/dL", labLow: 13, labHigh: 17 };
  const urgent = { rawName: "Hb", value: 5, unit: "g/dL" };
  for (const values of [
    [normal, urgent],
    [urgent, normal],
    [normal, { ...normal, value: 5 }],
  ]) {
    const result = runEngine({ profile, values }).markers[0]!;
    const stored = row(
      result.markerKey,
      Number(result.value),
      result.status === "unknown" ? null : result.status,
      [result.calibrated?.optimalLow ?? null, result.calibrated?.optimalHigh ?? null],
      result.unit,
    );
    if (values[0] === normal && values[1] === urgent) {
      expect(result).toMatchObject({ value: 14, status: "optimal" });
      expect(kinds([visit("2026-01-01", [stored])])).not.toContain("doctor_now:hemoglobin");
      continue;
    }
    expect(result.status).toBe("risk");
    expect(buildSuggestions([visit("2026-01-01", [stored])])).toMatchObject([
      {
        kind: "doctor_now",
        markerKeys: ["hemoglobin"],
        title: "See a doctor today about your Hemoglobin",
      },
    ]);
  }
});

const calcium = { rawName: "Calcium", value: 9.2, unit: "mg/dL" };

test.each([
  {
    first: { ...calcium, labLow: 8.6, labHigh: 10.2 },
    repeat: {
      rawName: "Ca++",
      value: 1.15,
      unit: "mmol/L",
      labLow: 1.12,
      labHigh: 1.32,
      panel: "Arterial Blood Gas",
    },
  },
  { first: calcium, repeat: { ...calcium, rawName: "Calcium (Ionic)", value: 4.8 } },
  {
    first: { rawName: "Potassium", value: 4.2, unit: "mmol/L" },
    repeat: { rawName: "Potassium (U)", value: 40, unit: "mmol/L" },
  },
])("$repeat.rawName keeps the first reading and the original advice", ({ first, repeat }) => {
  const { markers, verdict } = runEngine({
    profile: { ageYears: 30, sex: "male", ancestry: "unknown" },
    values: [first, repeat],
  });
  expect(markers).toMatchObject([{ value: first.value, status: "optimal" }]);
  expect(verdict).toBe(
    "1 of 1 markers sit in your calibrated ranges. Ask your doctor about each other value outside its calibrated range.",
  );
  const marker = markers[0]!;
  const stored = row(
    marker.markerKey,
    Number(marker.value),
    marker.status === "unknown" ? null : marker.status,
    [marker.calibrated?.optimalLow ?? null, marker.calibrated?.optimalHigh ?? null],
    marker.unit,
  );
  expect(kinds([visit("2026-01-01", [stored])])).not.toContainEqual(
    expect.stringMatching(/^doctor_now:/),
  );
});
