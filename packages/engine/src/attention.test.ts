import { describe, expect, test } from "vitest";
import fixture from "../fixtures/dense-history.json";
import {
  type AttentionVisit,
  buildAttention,
  dayConflict,
  dayTextConflict,
  readingsByDay,
  seriesOf,
  studyReadingsByDay,
} from "./attention.js";
import { catalogByKey } from "./catalog/index.js";
import { assessReport, buildPatternTrends, runEngine } from "./index.js";
import type { EngineProfile, EngineValue, VisitMarker } from "./types.js";

const profile = fixture.profile as EngineProfile;
const dense: AttentionVisit[] = fixture.reports.map(({ collectedAt, values }, index) => ({
  reportId: `report-${index}`,
  date: collectedAt,
  markers: runEngine({ profile, values: values as EngineValue[] }).markers.map((result) => ({
    markerKey: result.markerKey,
    value: typeof result.value === "number" ? result.value : null,
    valueText: typeof result.value === "number" ? null : result.value,
    unit: result.unit,
    status: result.status === "unknown" ? null : result.status,
    calibratedLow: result.calibrated?.optimalLow ?? null,
    calibratedHigh: result.calibrated?.optimalHigh ?? null,
  })),
}));

function row(
  markerKey: string,
  value: number,
  status: VisitMarker["status"],
  [calibratedLow, calibratedHigh]: [number | null, number | null] = [10, 20],
  unit = "x",
): VisitMarker {
  return { markerKey, value, valueText: null, unit, status, calibratedLow, calibratedHigh };
}

function visit(reportId: string, date: string, markers: VisitMarker[]): AttentionVisit {
  return { reportId, date, markers };
}

test("readings group by marker and report date and omit undated or mismatched rows", () => {
  const date = "2026-06-10";
  const dates = new Map([
    ["a", date],
    ["b", date],
  ]);
  const first = { reportId: "a", markerKey: "hemoglobin" };
  const second = { ...first, reportId: "b", performedAt: date };
  const readings = readingsByDay(dates, [
    first,
    second,
    { ...first, markerKey: null },
    { ...first, reportId: "undated" },
    { ...first, performedAt: "2026-06-11" },
  ]);
  expect(readings).toEqual(new Map([[`hemoglobin:${date}`, [first, second]]]));
});

test("studies group by report, marker and performed date outside the report day", () => {
  const date = "2026-01-10";
  const dates = new Map([
    ["a", date],
    ["b", date],
  ]);
  const performedAt = "2026-01-11";
  const study = { reportId: "a", markerKey: "heart_rate", source: "study", performedAt };
  const first = { ...study, value: 72 };
  const second = { ...study, value: 150 };
  const otherReport = { ...second, reportId: "b" };
  const otherMarker = { ...second, markerKey: "qtc_interval" };
  const otherDay = { ...second, performedAt: "2026-01-12" };
  const readings = studyReadingsByDay(dates, [
    first,
    second,
    otherReport,
    otherMarker,
    otherDay,
    { ...second, reportId: "missing" },
    { ...second, markerKey: null },
    { ...second, source: "lab" },
    { ...second, performedAt: null },
    { ...second, performedAt: date },
  ]);
  expect([...readings.keys()]).toEqual([`heart_rate:${date}`, `qtc_interval:${date}`]);
  expect([...(readings.get(`heart_rate:${date}`)?.values() ?? [])]).toEqual([
    [first, second],
    [otherReport],
    [otherDay],
  ]);
  expect([...(readings.get(`qtc_interval:${date}`)?.values() ?? [])]).toEqual([[otherMarker]]);
});

describe("same-day reading conflicts", () => {
  const entry = catalogByKey.get("hemoglobin")!;
  const optimal = row("hemoglobin", 14, "optimal", [13, 17], "g/dL");
  const risk = row("hemoglobin", 9, "risk", [13, 17], "g/dL");

  test("both readings participate when their statuses differ", () => {
    expect(dayConflict(entry, [optimal, risk])).toEqual([
      { row: optimal, status: "optimal", value: 14 },
      { row: risk, status: "risk", value: 9 },
    ]);
  });

  test("a different value with the same status gives no conflict", () => {
    expect(dayConflict(entry, [optimal, { ...optimal, value: 15 }])).toEqual([]);
  });

  test("unassessed, missing, and non-finite readings give no conflict", () => {
    expect(
      dayConflict(entry, [
        optimal,
        { ...risk, status: null },
        { ...risk, value: null },
        { ...risk, value: Infinity },
      ]),
    ).toEqual([]);
  });

  test("readings on different scales give no conflict", () => {
    expect(dayConflict(entry, [optimal, { ...risk, unit: "g/L" }])).toEqual([]);
  });
});

const positive = { value: null, valueText: "Positive", status: "risk" } as const;
const negative = { value: null, valueText: "Negative", status: "optimal" } as const;
const trace = { value: null, valueText: "Trace", status: "watch" } as const;
const numericOptimal = { value: 1, valueText: null, status: "optimal" } as const;
const numericRisk = { value: 2, valueText: null, status: "risk" } as const;

test.each([
  { a: negative, b: positive, conflict: true },
  { a: negative, b: trace, conflict: true },
  { a: negative, b: { ...trace, status: null }, conflict: false },
  { a: negative, b: { ...negative, valueText: "Non-reactive" }, conflict: false },
  { a: positive, b: { ...positive, valueText: "Reactive" }, conflict: false },
  { a: negative, b: { value: null, valueText: "Unknown", status: null }, conflict: false },
  { a: negative, b: { ...negative, status: null }, conflict: false },
  { a: positive, b: { ...negative, status: null }, conflict: false },
  { a: trace, b: numericOptimal, conflict: true },
  { a: positive, b: numericRisk, conflict: false },
  { a: positive, b: { ...numericRisk, status: null }, conflict: false },
  { a: positive, b: { ...numericOptimal, value: Infinity }, conflict: false },
  { a: positive, b: { ...negative, valueText: "  " }, conflict: false },
  { a: numericOptimal, b: numericRisk, conflict: false },
])("assessed text conflict for $a and $b is $conflict in both orders", ({ a, b, conflict }) => {
  for (const rows of [
    [a, b],
    [b, a],
  ]) {
    expect(dayTextConflict(rows).map(({ row }) => row)).toEqual(conflict ? rows : []);
  }
});

test("text pairs keep every endpoint in a mixed day alongside the numeric conflict", () => {
  const entry = catalogByKey.get("hemoglobin")!;
  const optimal = row("hemoglobin", 14, "optimal", [13, 17], "g/dL");
  const risk = row("hemoglobin", 9, "risk", [13, 17], "g/dL");
  const text = { ...optimal, ...positive };
  const rows = [optimal, risk, text, { ...text }];
  expect(dayTextConflict(rows).map(({ row }) => row)).toEqual([optimal, text, text]);
  expect(dayConflict(entry, rows).map(({ row }) => row)).toEqual([optimal, risk]);

  const incompatible = { ...risk, unit: "g/L" };
  expect(dayConflict(entry, [optimal, incompatible, text])).toEqual([]);
  expect(dayTextConflict([optimal, incompatible, text]).map(({ row }) => row)).toEqual([
    optimal,
    text,
  ]);
});

describe("attention across printed unit spellings", () => {
  function history(
    rawName: "Hemoglobin" | "ESR",
    ...points: [number, string, EngineValue["flag"]?][]
  ) {
    const range =
      rawName === "Hemoglobin" ? { labLow: 13, labHigh: 17 } : { labLow: 0, labHigh: 15 };
    return points.map(([value, unit, flag], index) => {
      const { output } = assessReport({
        profile,
        values: [{ rawName, value, unit, ...range, ...(flag && { flag }) }],
      });
      const result = output.markers[0]!;
      return visit(String(index), `2026-0${index + 1}-05`, [
        row(
          result.markerKey,
          value,
          result.status === "unknown" ? null : result.status,
          [result.calibrated?.optimalLow ?? null, result.calibrated?.optimalHigh ?? null],
          result.unit,
        ),
      ]);
    });
  }

  test("falling hemoglobin worsens even when an older result uses the latest spelling", () => {
    const visits = history("Hemoglobin", [8, "gm%"], [14, "g/dL"], [12.5, "g/dL"], [11.5, "gm%"]);
    for (const series of [visits.slice(1), visits]) {
      expect(buildAttention(series)).toMatchObject([
        { markerKey: "hemoglobin", unit: "gm%", direction: "worsening", previous: { value: 12.5 } },
      ]);
    }
  });

  test("hemoglobin improves from the intervening 11.5 gm% to 12 g/dL", () => {
    const visits = history("Hemoglobin", [14, "g/dL"], [11.5, "gm%"], [12, "g/dL"]);
    expect(buildAttention(visits)).toMatchObject([
      { markerKey: "hemoglobin", direction: "improving", previous: { value: 11.5 } },
    ]);
  });

  test("rising ESR worsens when the latest report prints mm/1st hr", () => {
    const visits = history("ESR", [10, "mm/hr"], [20, "mm/hr"], [28, "mm/1st hr"]);
    expect(buildAttention(visits)).toMatchObject([
      { markerKey: "esr", unit: "mm/1st hr", direction: "worsening", previous: { value: 20 } },
    ]);
  });

  test("hemoglobin worsens from the flagged 14 g% baseline to 18 g/dL", () => {
    const visits = history("Hemoglobin", [8, "g/dL"], [14, "g%", "high"], [18, "g/dL"]);
    const twin = history("Hemoglobin", [8, "g/dL"], [14, "g/dL", "high"], [18, "g/dL"]);
    expect(buildAttention(visits)).toMatchObject([
      { markerKey: "hemoglobin", direction: "worsening", previous: { value: 14 } },
    ]);
    expect(buildAttention(visits)).toEqual(buildAttention(twin));
  });

  test.each(["high", "low"] as const)(
    "a %s flag withholds optimal status and preserves the earlier warning",
    (flag) => {
      const hemoglobin = history("Hemoglobin", [12, "g%"], [14, "gms%", flag]);
      const esr = history("ESR", [28, "mm/hour"], [10, "mm/h", flag]);
      const hbTwin = history("Hemoglobin", [12, "g/dL"], [14, "g/dL", flag]);
      const esrTwin = history("ESR", [28, "mm/hr"], [10, "mm/hr", flag]);
      expect(hemoglobin[1]!.markers).toEqual([{ ...hbTwin[1]!.markers[0], unit: "gms%" }]);
      expect(esr[1]!.markers).toEqual([{ ...esrTwin[1]!.markers[0], unit: "mm/h" }]);
      expect(hemoglobin[1]!.markers[0]!.status).toBeNull();
      expect(esr[1]!.markers[0]!.status).toBeNull();
      expect(buildAttention(hemoglobin)).toMatchObject([{ markerKey: "hemoglobin", value: 12 }]);
      expect(buildAttention(esr)).toMatchObject([{ markerKey: "esr", value: 28 }]);
    },
  );

  test("hemoglobin in g/L cannot serve as a baseline for gm%", () => {
    const visits = [
      visit("a", "2026-01-05", [row("hemoglobin", 140, "optimal", [130, 170], "g/L")]),
      visit("b", "2026-02-05", [row("hemoglobin", 12, "watch", [13, 17], "gm%")]),
    ];
    expect(buildAttention(visits)).toMatchObject([{ direction: "stable", previous: null }]);
  });
});

describe("attention with an unchecked hemoglobin or ESR reading", () => {
  const risk = row("hemoglobin", 8, "risk", [13, 17], "gm%");
  const watch = row("hemoglobin", 12, "watch", [13, 17], "g/dL");
  const days = ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"];

  test.each([
    ["hemoglobin", risk, watch],
    [
      "esr",
      row("esr", 40, "risk", [0, 15], "mm/1st hr"),
      row("esr", 20, "watch", [0, 15], "mm/hr"),
    ],
  ] as const)("a %s gap withholds improvement and keeps the checked values", (key, first, last) => {
    const visits = [visit("first", days[0]!, [first]), visit("last", days[2]!, [last])];
    const gap = { markerKey: key, reportId: "gap", slot: 1 };
    expect(buildAttention(visits)).toMatchObject([{ direction: "improving" }]);
    expect(buildAttention(visits, [], [gap])).toMatchObject([
      {
        markerKey: key,
        group: "watch",
        status: "watch",
        value: last.value,
        direction: "stable",
        previous: { reportId: "first", value: first.value },
      },
    ]);
  });

  test.each([
    ["worsening", [risk, { ...risk, value: 7 }], "hemoglobin", 8],
    ["improving", [risk, { ...risk, value: 9 }, watch], "hemoglobin", 9],
    ["improving", [risk, watch], "esr", 8],
  ] as const)(
    "the checked comparison stays %s when the gap cannot withhold it",
    (direction, rows, markerKey, previous) => {
      const dates = [days[0]!, days[2]!, days[3]!];
      const visits = rows.map((marker, index) => visit(String(index), dates[index]!, [marker]));
      const gap = { markerKey, reportId: "gap", slot: 1 };
      expect(buildAttention(visits, [], [gap])).toMatchObject([
        { markerKey: "hemoglobin", direction, previous: { value: previous } },
      ]);
    },
  );

  test("a same-day unchecked visit counts only when it falls between the chosen visits", () => {
    const first = visit("first", days[0]!, [risk]);
    const last = visit("last", days[1]!, [watch]);
    const gap = { markerKey: "hemoglobin", reportId: "gap", slot: 1 };
    const visits = [first, last];
    expect(buildAttention(visits, [], [gap])).toMatchObject([{ direction: "stable" }]);
    expect(buildAttention(visits, [], [{ ...gap, slot: 2 }])).toMatchObject([
      { direction: "improving" },
    ]);
    expect(buildAttention(visits, [], [{ ...gap, reportId: last.reportId }])).toMatchObject([
      { direction: "improving" },
    ]);
  });
});

test("attention shows worsening for critical calcium without a stored range", () => {
  const visits = [
    visit("a", "2026-01-05", [row("calcium", 9.5, "optimal", [8.6, 10.2], "mg/dL")]),
    visit("b", "2026-03-05", [row("calcium", 5.5, "risk", [null, null], "mg/dL")]),
  ];
  expect(buildAttention(visits)).toMatchObject([
    { markerKey: "calcium", group: "risk", direction: "worsening" },
  ]);
});

test("attention and the blood sugar warning keep the last assessed move after a flag", () => {
  const glucose = row("glucose_fasting", 130, "risk", [70, 99], "mg/dL");
  const visits = [
    visit("a", "2026-01-05", [glucose, row("hba1c", 6, "watch", [null, 5.6], "%")]),
    visit("b", "2026-02-05", [{ ...glucose, value: 150 }]),
    visit("c", "2026-03-05", [{ ...glucose, value: 90, status: null }]),
  ];
  expect(buildAttention(visits)[0]).toMatchObject({
    markerKey: "glucose_fasting",
    direction: "worsening",
    reportId: "b",
  });
  expect(buildPatternTrends(visits)[0]).toMatchObject({
    severity: "risk",
    change: "worsening",
    matched: [{ markerKey: "hba1c" }, { markerKey: "glucose_fasting", value: 150, reportId: "b" }],
  });
});

test("attention and a continuing pattern agree on a fall past the urgent glucose limit", () => {
  const glucose = row("glucose_fasting", 125, "watch", [null, 99], "mg/dL");
  const visits = [
    visit("a", "2026-01-05", [glucose, row("hba1c", 6, "watch", [null, 5.6], "%")]),
    visit("b", "2026-03-05", [{ ...glucose, value: 50, status: "risk" }]),
  ];
  expect(buildAttention(visits)[0]).toMatchObject({
    markerKey: "glucose_fasting",
    direction: "worsening",
  });
  expect(buildPatternTrends(visits)[0]).toMatchObject({
    change: "worsening",
    matched: [{ markerKey: "hba1c" }, { markerKey: "glucose_fasting", value: 50 }],
  });
});

describe("white cell results with reversed lab ranges", () => {
  const count = { rawName: "Neutrophils", value: 4.2, unit: "10^3/uL", labLow: 2, labHigh: 7 };
  const child = { ...profile, ageYears: 8 };

  test("a reversed range cannot clear a moved adult count", () => {
    const values = [{ ...count, labLow: 7, labHigh: 2 }];
    const { output, whiteCells } = assessReport({ profile, values });
    expect(output.markers).toMatchObject([{ markerKey: "neutrophils_abs", status: "unknown" }]);
    expect(whiteCells.get(0)).not.toHaveProperty("labRange");
    expect(output.verdict).not.toContain("Nothing needs to move first");
  });

  test("a child's count outside both reversed bounds keeps its risk and precision", () => {
    const values = [
      { rawName: "Eosinophils", value: 504, unit: "cells/cumm", labLow: 503, labHigh: 101 },
      count,
    ];
    const { output, whiteCells } = assessReport({ profile: child, values });
    expect(output.markers).toMatchObject([
      {
        markerKey: "eosinophils_abs",
        status: "risk",
        value: 0.504,
        calibrated: { optimalLow: 0.503, optimalHigh: 0.101 },
      },
      { markerKey: "neutrophils_abs", status: "unknown" },
    ]);
    expect(whiteCells.get(0)?.status).toBe("risk");
    expect(output.verdict).toContain("Lab ranges that we could not read: 1.");
    expect(output.verdict).not.toContain("Nothing needs to move first");
  });

  test.each(["Lymphocytes", "Lymphocytes (Reactive)"])(
    "a risk repeat named %s replaces an unchecked reading and retains its stored status",
    (rawName) => {
      const values = [
        { rawName: "Lymphocytes", value: 30, unit: "%", labLow: 40, labHigh: 20 },
        { rawName, value: 60, unit: "%", labLow: 20, labHigh: 40 },
      ];
      const { output, whiteCells } = assessReport({ profile: child, values });
      expect(output.markers).toMatchObject([
        { markerKey: "lymphocytes_pct", value: 60, status: "risk" },
      ]);
      expect(whiteCells.get(0)).toMatchObject({ value: 30, status: "unknown" });
      expect(whiteCells.get(1)).toEqual(output.markers[0]);
      expect(output.verdict).toContain("Lab ranges that we could not read: 1.");
    },
  );
});

test("attention keeps the more distant risk when one report has two counts", () => {
  const counts = [12, 0.8].map((value) => row("neutrophils_abs", value, "risk", [2, 7]));
  expect(buildAttention([visit("one", "2026-02-01", counts)])).toMatchObject([
    { markerKey: "neutrophils_abs", value: 12, previous: null },
  ]);
});

test("attention puts critical hemoglobin without a range first among risks", () => {
  const report = visit("a", "2026-02-01", [
    row("glucose_fasting", 160, "risk", [70, 99], "mg/dL"),
    row("hemoglobin", 6, "risk", [null, null], "g/dL"),
  ]);
  expect(buildAttention([report])[0]).toMatchObject({
    markerKey: "hemoglobin",
    group: "risk",
    deviation: -Number.MAX_SAFE_INTEGER,
  });
});

test("attention uses the ECG direction and precision for lab QTc readings", () => {
  const visits = [
    visit("first", "2026-02-01", [row("qtc_interval", 420, "optimal", [null, 449], "ms")]),
    visit("last", "2026-02-10", [row("qtc_interval", 520, "risk", [null, 449], "ms")]),
  ];
  expect(buildAttention(visits)).toMatchObject([
    { markerKey: "qtc_interval", group: "risk", direction: "worsening", precision: 0 },
  ]);
});

test("a watch marker whose change rounds to zero comes after worsening markers", () => {
  const visits = [
    visit("first", "2026-02-01", [
      row("vitamin_b12", 280.8, "watch", [400, 900]),
      row("tsh", 4.2, "watch", [0.45, 4.12]),
    ]),
    visit("last", "2026-02-10", [
      row("vitamin_b12", 280.4, "watch", [400, 900]),
      row("tsh", 4.6, "watch", [0.45, 4.12]),
    ]),
  ];
  expect(buildAttention(visits)).toMatchObject([
    { markerKey: "tsh", group: "worsening", direction: "worsening" },
    { markerKey: "vitamin_b12", group: "watch", direction: "stable" },
  ]);
});

describe("buildAttention on the dense history", () => {
  const attention = buildAttention(dense);
  const keys = attention.flatMap((item) => (item.kind === "marker" ? [item.markerKey] : []));

  test("each marker comes once, and HbA1c at watch on the full panel drops out when the last report has it optimal", () => {
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain("hba1c");
  });

  test("a TSH-only report after the history puts a worsening TSH in the worsening group", () => {
    const tshOnly = visit("tsh-only", "2026-10-20", [
      row("tsh", 4.6, "watch", [0.45, 4.12], "µIU/mL"),
    ]);
    expect(
      buildAttention([...dense, tshOnly]).find(
        (item) => item.kind === "marker" && item.markerKey === "tsh",
      ),
    ).toMatchObject({
      group: "worsening",
      reportId: "tsh-only",
      previous: { reportId: "report-6", date: "2026-09-15", value: 4.1 },
    });
  });

  test("vitamin B12 at risk on the second full panel is listed, though narrow reports came after it", () => {
    expect(
      attention.find((item) => item.kind === "marker" && item.markerKey === "vitamin_b12"),
    ).toMatchObject({ group: "risk", reportId: "report-6", date: "2026-09-15", value: 186 });
  });

  test("risk comes first, then worsening, then watch", () => {
    const groups = attention.map(({ group }) => group);
    expect(groups).toEqual(groups.toSorted((a, b) => order(a) - order(b)));
    expect(groups).toContain("risk");
  });
});

function order(group: string) {
  return ["risk", "worsening", "watch"].indexOf(group);
}

describe("buildAttention on two reports", () => {
  const older = visit("older", "2026-08-04", [
    row("vitamin_b12", 450, "optimal", [300, null]),
    row("tsh", 4.6, "watch", [0.45, 4.12]),
    row("vitamin_d", 4, "risk"),
    row("ldl", 12, "optimal"),
  ]);
  const latest = visit("latest", "2026-09-15", [
    row("vitamin_b12", 280, "watch", [300, null]),
    row("tsh", 5.8, "watch", [0.45, 4.12]),
    row("ldl", 15, "optimal"),
    row("ferritin", 22, "watch"),
    row("hba1c", 40, "risk"),
  ]);

  test("a worsening watch marker comes before a stable watch marker, and an older risk marker is kept", () => {
    expect(buildAttention([older, latest]).map((item) => [item.group, item.reportId])).toEqual([
      ["risk", "latest"],
      ["risk", "older"],
      ["worsening", "latest"],
      ["worsening", "latest"],
      ["watch", "latest"],
    ]);
  });

  test("a worsening row names the previous value and its date", () => {
    const b12 = buildAttention([older, latest]).find(
      (item) => item.kind === "marker" && item.markerKey === "vitamin_b12",
    );
    expect(b12).toMatchObject({
      status: "watch",
      direction: "worsening",
      precision: 0,
      previous: { reportId: "older", date: "2026-08-04", value: 450 },
    });
  });

  test("an optimal marker that moves inside its range is not listed", () => {
    const keys = buildAttention([older, latest]).map(
      (item) => item.kind === "marker" && item.markerKey,
    );
    expect(keys).not.toContain("ldl");
  });

  test("an improving watch marker stays in the watch group", () => {
    const better = visit("better", "2026-10-01", [row("tsh", 4.3, "watch", [0.45, 4.12])]);
    expect(
      buildAttention([older, latest, better]).find((item) => item.reportId === "better"),
    ).toMatchObject({ group: "watch", direction: "improving", previous: { value: 5.8 } });
  });

  test("a later report of the same date replaces the value, and a value in another unit is not compared", () => {
    const sameDay = visit("same-day", "2026-09-15", [row("ferritin", 18, "optimal")]);
    const otherUnit = visit("other-unit", "2026-10-01", [
      row("tsh", 9, "watch", [0.45, 4.12], "mIU/L"),
    ]);
    const items = buildAttention([older, latest, sameDay, otherUnit]);
    expect(items.some((item) => item.kind === "marker" && item.markerKey === "ferritin")).toBe(
      false,
    );
    expect(items.find((item) => item.reportId === "other-unit")).toMatchObject({ previous: null });
  });
});

describe("buildAttention with study alerts", () => {
  const line = 'Your ultrasound report says: "Grade II fatty liver."';

  test("an open alert leads the risk group", () => {
    const items = buildAttention(
      [visit("r", "2026-09-01", [row("hba1c", 40, "risk")])],
      [{ reportId: "r", date: "2026-09-01", title: line }],
    );
    expect(items.map((item) => item.kind)).toEqual(["alert", "marker"]);
  });

  test("a settled alert is not listed", () => {
    const items = buildAttention(
      [],
      [
        {
          reportId: "a",
          date: "2026-08-01",
          title: line,
          settlement: { state: "settled", reportId: "b" },
        },
      ],
    );
    expect(items).toEqual([]);
  });

  test("a confirmed alert is listed once, from the report that prints it again", () => {
    const items = buildAttention(
      [],
      [
        {
          reportId: "a",
          date: "2026-08-01",
          title: line,
          settlement: { state: "confirmed", reportId: "b" },
        },
        {
          reportId: "b",
          date: "2026-09-01",
          title: 'Your ultrasound report says: "Grade II fatty changes."',
        },
      ],
    );
    expect(items.map(({ reportId }) => reportId)).toEqual(["b"]);
  });

  test("the same line in two reports is listed once, from the newer report", () => {
    const items = buildAttention(
      [],
      [
        { reportId: "a", date: "2026-08-01", title: line },
        { reportId: "b", date: "2026-09-01", title: line },
      ],
    );
    expect(items.map(({ reportId }) => reportId)).toEqual(["b"]);
  });
});

test.each([
  { name: "older", values: [90, 110], kept: [90, 110] },
  { name: "newest after a warning", values: [110, 90, 90], kept: [110] },
  { name: "only point", values: [90], kept: [90] },
  { name: "same date as a warning", values: [110, 90], kept: [110], sameDay: true },
  { name: "between warnings", values: [130, 90, 110], kept: [130, 90, 110] },
  {
    name: "PTH between low vitamin D readings",
    visits: [
      visit("a", "2026-01-01", [
        row("vitamin_d", 12, "risk", [30, 60], "ng/mL"),
        row("pth", 80, "watch", [15, 65], "pg/mL"),
      ]),
      visit("b", "2026-01-02", [row("pth", 60, null, [15, 65], "pg/mL")]),
      visit("c", "2026-01-03", [
        row("vitamin_d", 15, "risk", [30, 60], "ng/mL"),
        row("alp", 150, "watch", [40, 130], "U/L"),
      ]),
    ],
  },
  {
    name: "B12 below 400",
    pattern: "b12_deficiency",
    first: row("vitamin_b12", 500, "optimal", [300, 900], "pg/mL"),
    latest: 350,
    other: row("homocysteine", 18, "risk", [5, 10], "µmol/L"),
  },
  {
    name: "triglycerides to HDL above 3",
    pattern: "insulin_resistance",
    first: row("triglycerides", 90, "optimal", [null, 150], "mg/dL"),
    latest: 140,
    other: row("hdl_cholesterol", 44, "optimal", [40, 80], "mg/dL"),
  },
])("a flagged reading ($name) cannot hide a warning", (scenario) => {
  if (scenario.visits) {
    expect(buildPatternTrends(scenario.visits)).toMatchObject([
      { key: "vitamin_d_bone", change: "worsening" },
    ]);
    return;
  }
  if (scenario.pattern !== undefined) {
    const { first, latest, other, pattern } = scenario;
    const history = (flagged: boolean) => [
      visit("a", "2026-01-01", [first, other]),
      visit("b", "2026-01-02", [
        { ...first, value: latest, status: flagged ? null : "optimal" },
        other,
      ]),
    ];
    const before = history(false);
    const after = history(true);
    expect(buildAttention(after)).toEqual(buildAttention(before));
    expect(buildPatternTrends(after)).toEqual(buildPatternTrends(before));
    expect(buildPatternTrends(after)).toMatchObject([{ key: pattern, change: "new" }]);
    const next = visit("c", "2026-01-03", []);
    expect(buildPatternTrends([...after, next])).toEqual(buildPatternTrends([...before, next]));

    const priorMatch = visit("a", "2026-01-01", [{ ...first, value: latest }, other]);
    const [trend] = buildPatternTrends([priorMatch, after[1]!]);
    const source = trend?.matched.find(({ markerKey }) => markerKey === first.markerKey);
    expect(source?.reportId).toBe("b");
    return;
  }
  const { values, kept, sameDay } = scenario;
  const history = (flagged: boolean) =>
    values.map((value, i) => {
      const status = value === 90 ? "optimal" : value === 110 ? "watch" : "risk";
      return visit(String(i), `2026-01-0${sameDay ? 1 : i + 1}`, [
        row("glucose_fasting", value, flagged && value === 90 ? null : status, [70, 99], "mg/dL"),
      ]);
    });
  const before = history(false);
  const after = history(true);
  const points = seriesOf(after).get("glucose_fasting")!;
  expect(points.map(({ row }) => row.value)).toEqual(kept);
  for (const { row } of points) {
    if (row.value === 90) expect(row.status).toBe("optimal");
  }
  const attention = buildAttention(after);
  const patterns = buildPatternTrends(after);
  if (kept.length === values.length) {
    expect(attention).toEqual(buildAttention(before));
    expect(patterns).toEqual(buildPatternTrends(before));
    if (values.length > 1) expect(attention[0]?.group).toBe("worsening");
  } else {
    expect(buildAttention(before)).toEqual([]);
    expect(buildPatternTrends(before).every(({ change }) => change === "cleared")).toBe(true);
    expect(attention[0]?.group).toBe("watch");
    expect(patterns).toMatchObject([{ key: "prediabetes", change: sameDay ? null : "stable" }]);
  }
});

describe("attention after a held count", () => {
  const key = "neutrophils_abs";
  const low = row(key, 0.6, "risk", [2, 7], "10^3/µL");
  const first = visit("first", "2026-01-01", [{ ...low, value: 0.3 }]);
  const risk = visit("low", "2026-01-02", [low]);
  const normal = visit("normal", "2026-01-03", [{ ...low, value: 4, status: "optimal" }]);

  test.each(["2026-01-03", "2026-01-04", "2026-03-01"])(
    "a held count on %s keeps the last warning without suggesting improvement",
    (date) => {
      for (const marker of [
        row(key, 4, null, [2, 7], "10^3/µL"),
        row("neutrophils_pct", 4000, null, [null, null], "/cu.mm"),
      ]) {
        const held = visit("held", date, [marker]);
        for (const middle of [[], [normal]]) {
          expect(buildAttention([first, risk, ...middle, held])).toMatchObject([
            { markerKey: key, reportId: "low", group: "risk", direction: "stable", value: 0.6 },
          ]);
        }
        expect(buildAttention([risk, { ...held, date: normal.date }, normal])).toEqual([]);
      }
    },
  );

  test("a held count cannot erase a worsening risk", () => {
    const held = visit("held", "2026-01-04", [{ ...low, status: null }]);
    const baseline = visit("baseline", "2026-01-01", [{ ...low, value: 1 }]);
    expect(buildAttention([baseline, risk, normal, held])).toMatchObject([
      { reportId: "low", direction: "worsening" },
    ]);
  });
});

test("a withheld calculated ratio keeps an earlier risk and establishes a later worsening", () => {
  const ratio = (value: number, status: VisitMarker["status"]) =>
    row("tg_hdl_ratio", value, status, [null, 2], "ratio");
  const first = visit("a", "2026-01-01", [ratio(4, "risk")]);
  const second = visit("b", "2026-02-01", [ratio(1.5, null)]);
  const third = visit("c", "2026-03-01", [ratio(2.5, "watch")]);
  expect(buildAttention([first, second])).toMatchObject([{ reportId: "a", group: "risk" }]);
  expect(buildAttention([first, second, third])).toMatchObject([
    { reportId: "c", group: "worsening", previous: { reportId: "b" } },
  ]);
});

test("a same-day risk cannot hide worsening from a withheld calculation in either order", () => {
  const ratio = (value: number, status: VisitMarker["status"]) =>
    row("tg_hdl_ratio", value, status, [null, 2], "ratio");
  const visits = [
    visit("a", "2026-01-01", [ratio(4, "risk")]),
    visit("b", "2026-01-01", [ratio(1.5, null)]),
    visit("c", "2026-03-01", [ratio(2.5, "watch")]),
  ];
  for (const ordered of [visits, [visits[1]!, visits[0]!, visits[2]!]]) {
    expect(buildAttention(ordered.slice(0, 2))).toMatchObject([{ group: "risk" }]);
    expect(buildAttention(ordered)).toMatchObject([
      { group: "worsening", previous: { reportId: "b" } },
    ]);
  }
});

test("a withheld baseline cannot imply improvement when the range narrows", () => {
  const first = visit("a", "2026-01-01", [row("bmi", 24.5, null, [18.5, 24.9], "kg/m²")]);
  const next = visit("b", "2026-06-01", [row("bmi", 23.5, "watch", [18.5, 22.9], "kg/m²")]);
  expect(buildAttention([first, next])).toMatchObject([{ group: "watch", direction: "stable" }]);
});
