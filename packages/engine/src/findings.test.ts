import { describe, expect, test } from "vitest";
import fixture from "../fixtures/findings.json";
import { coreMarkerKeys, markers } from "./catalog/index.js";
import {
  buildFindings,
  maxDoctorQuestions,
  methodNote,
  openFindingFallback,
  rankReportFindings,
  reopenedAlert,
  restoreMissingRisks,
  restorePrintedResults,
  restoreReportFindings,
  restoreStoredRepeats,
  reviewStoredAlert,
  storedFindingQuestion,
  uncheckedComparisonNote,
} from "./findings.js";
import { patterns as catalogPatterns } from "./patterns/catalog.js";
import { rowTrendDirection } from "./status.js";
import type { FindingKind, PatternMatch, Visit, VisitMarker } from "./types.js";

const previous = fixture.previous as Visit;
const current = fixture.current as Visit;
const ultrasound = current.studies.find((study) => study.kind === "ultrasound")!;

function marker(
  markerKey: string,
  value: number,
  unit: string,
  status: VisitMarker["status"],
  [calibratedLow, calibratedHigh]: [number | null, number | null] = [null, null],
): VisitMarker {
  return { markerKey, value, valueText: null, unit, status, calibratedLow, calibratedHigh };
}

function visit(date: string, markers: VisitMarker[], labName = "Lakeview Lab"): Visit {
  return { date, labName, markers, studies: [] };
}

function statusOf(visitRows: Visit, key: string) {
  return visitRows.markers.find((row) => row.markerKey === key && row.status)?.status ?? null;
}

test("a risk to watch swing produces a worsening change finding", () => {
  const before = visit("2026-01-01", [marker("calcium", 14, "mg/dL", "risk", [8.6, 10.2])]);
  const after = visit("2026-02-01", [marker("calcium", 8.5, "mg/dL", "watch", [8.6, 10.2])]);
  expect(buildFindings(after, [before], []).findings).toStrictEqual([
    {
      kind: "change",
      severity: "watch",
      direction: "worsening",
      title: "Calcium worsening: 14 mg/dL in Jan 2026, 8.5 mg/dL in Feb 2026",
      citedKeys: ["calcium"],
      citedStudyIds: [],
      facts: [
        "Calcium (calcium) was 14 mg/dL with risk status on 2026-01-01.",
        "It is 8.5 mg/dL with watch status on 2026-02-01.",
        "Direction: worsening.",
      ],
      askDoctor: "My Calcium went from 14 mg/dL to 8.5 mg/dL. What could explain this change?",
      rank: 0,
    },
  ]);
});

describe("hemoglobin change findings with unchecked readings", () => {
  const checked = (value: number) => marker("hemoglobin", value, "g/dL", "risk", [13, 17]);
  const unchecked = (value: number) => marker("hemoglobin", value, "g/dL", null);
  const caution =
    "MediWise could not check one of these results against a range, so this change may not be real. Ask your doctor to check both results.";

  test.each([
    {
      case: "earlier reading unchecked",
      first: unchecked(21),
      last: checked(8),
      lab: "Lakeview Lab",
      note: caution,
    },
    {
      case: "later reading unchecked",
      first: checked(10),
      last: unchecked(8),
      lab: "Lakeview Lab",
      note: caution,
    },
    {
      case: "unchecked reading and different labs",
      first: unchecked(21),
      last: checked(8),
      lab: "Hillview Lab",
      note: `${caution} ${methodNote}`,
    },
    {
      case: "both readings checked",
      first: checked(21),
      last: checked(8),
      lab: "Lakeview Lab",
      note: undefined,
    },
  ])("keeps the warning with $case", ({ first, last, lab, note }) => {
    const before = visit("2026-01-01", [first]);
    const after = visit("2026-02-01", [last], lab);
    const askDoctor = `My Hemoglobin went from ${first.value} g/dL to 8 g/dL. What could explain this change?`;
    const { findings, doctorQuestions } = buildFindings(after, [before], []);
    expect(findings).toStrictEqual([
      {
        kind: "change",
        severity: "risk",
        direction: "worsening",
        title: `Hemoglobin worsening: ${first.value} g/dL in Jan 2026, 8 g/dL in Feb 2026`,
        citedKeys: ["hemoglobin"],
        citedStudyIds: [],
        facts: [
          `Hemoglobin (hemoglobin) was ${first.value} g/dL with ${first.status ? "risk status" : "no status"} on 2026-01-01.`,
          `It is 8 g/dL with ${last.status ? "risk status" : "no status"} on 2026-02-01.`,
          "Direction: worsening.",
          ...(note
            ? ["One result could not be checked against a range. The change may not be real."]
            : []),
        ],
        ...(note && { note }),
        askDoctor,
        rank: 0,
      },
    ]);
    expect(doctorQuestions).toEqual([askDoctor]);
  });
});

test("a lab QTc at risk has a finding and a named doctor question", () => {
  const report = visit("2026-02-01", [marker("qtc_interval", 520, "ms", "risk", [null, 449])]);
  const result = buildFindings(report, [], []);
  expect(result.findings).toMatchObject([
    { kind: "risk", title: "QTc interval 520 ms has risk status", citedKeys: ["qtc_interval"] },
  ]);
  expect(result.doctorQuestions).toContain(
    "My QTc interval is 520 ms. Should we retest or investigate?",
  );
});

describe("buildFindings on the 2024 and 2025 visits", () => {
  const { findings } = buildFindings(current, [previous], []);

  test("every core marker that moved status has a change finding", () => {
    const moved = coreMarkerKeys.filter((key) => {
      const [was, is] = [statusOf(previous, key), statusOf(current, key)];
      return was && is && was !== is;
    });
    const changed = findings
      .filter(({ kind }) => kind === "change")
      .flatMap(({ citedKeys }) => citedKeys);
    expect(moved.length).toBeGreaterThan(0);
    expect(changed).toEqual(expect.arrayContaining(moved));
  });

  test("TSH is compared after the unit conversion and states the lab change", () => {
    expect(findings.find(({ citedKeys }) => citedKeys[0] === "tsh")).toMatchObject({
      kind: "change",
      severity: "watch",
      direction: "worsening",
      title:
        "Thyroid stimulating hormone worsening: 5.55 µIU/mL in Mar 2024, 10.23 µIU/mL in Mar 2025",
      note: "Different labs measured these values, so the method may differ. Compare them with care.",
    });
  });

  test("the fatty liver on the ultrasound links with the liver and sugar markers of the visit", () => {
    expect(findings[0]).toMatchObject({
      kind: "link",
      title: "Scan report mentions a fatty liver",
      note: "The scan report mentions a fatty liver. Read the scan report to see what it says.",
      citedKeys: ["alt", "ast", "triglycerides", "hba1c", "glucose_fasting"],
      citedStudyIds: [ultrasound.id],
    });
    expect(findings[0]?.facts.at(-1)).toBe(
      "MediWise adds the sentence about the scan report itself. Write about the marker values. " +
        "Do not write that the scan shows the finding or that the person has it.",
    );
  });

  test("the link facts omit the ultrasound impression", () => {
    const link = findings.find(({ kind }) => kind === "link")!;
    expect(ultrasound.impression).toBeTruthy();
    for (const fact of link.facts) expect(fact).not.toContain(ultrasound.impression);
  });

  test.each(["watch", "risk"] as const)(
    "a %s study measurement sends only the printed measurement fact",
    (status) => {
      const study = {
        ...ultrasound,
        impression: "Grade I fatty liver.",
        measurements: [{ key: "liver_length", value: 18, unit: "cm", status }],
      };
      const result = buildFindings({ ...current, markers: [], studies: [study] }, [], []);
      expect(result.findings.find(({ kind }) => kind === "study")).toMatchObject({
        citedStudyIds: [study.id],
        facts: [`The ultrasound printed Liver length as 18 cm, which has ${status} status.`],
      });
    },
  );

  test("no finding cites a marker or a study that is not in either visit", () => {
    const keys = new Set([...previous.markers, ...current.markers].map((row) => row.markerKey));
    const studyIds = new Set(current.studies.map(({ id }) => id));
    for (const finding of findings) {
      expect(finding.citedKeys.length + finding.citedStudyIds.length).toBeGreaterThan(0);
      expect(finding.citedKeys.filter((key) => !keys.has(key))).toEqual([]);
      expect(finding.citedStudyIds.filter((id) => !studyIds.has(id))).toEqual([]);
    }
  });

  test("the same visits give the same findings", () => {
    expect(buildFindings(current, [previous], [])).toEqual(buildFindings(current, [previous], []));
  });

  test("findings are ranked by severity, then worsening before improving", () => {
    expect(findings.map(({ rank }) => rank)).toEqual(findings.map((_, index) => index));
    const changes = findings.filter(
      ({ kind, severity }) => kind === "change" && severity === "watch",
    );
    expect(changes.map(({ direction }) => direction)).toEqual([
      "worsening",
      "worsening",
      "improving",
      "improving",
      "improving",
    ]);
  });
});

describe("buildFindings rules", () => {
  test("a text risk uses the printed result in the title, facts and doctor question", () => {
    const report = visit("2025-02-01", [
      {
        markerKey: "hbsag",
        value: null,
        valueText: "Reactive",
        unit: null,
        status: "risk",
        calibratedLow: null,
        calibratedHigh: null,
      },
    ]);
    const { findings, doctorQuestions } = buildFindings(report, [], []);
    expect(findings).toMatchObject([
      {
        kind: "risk",
        severity: "risk",
        citedKeys: ["hbsag"],
        title: "Hepatitis B surface antigen Reactive has risk status",
        facts: [expect.stringContaining("is Reactive with risk status")],
      },
    ]);
    expect(doctorQuestions).toContainEqual(expect.stringContaining("is Reactive."));
  });

  test("stored and new study findings use the printed measurement from the cited study", () => {
    const measurement = {
      key: "liver_length",
      value: null,
      valueText: "17 x 11",
      unit: "cm",
      status: "watch" as const,
    };
    const report = visit("2025-02-01", []);
    report.studies = [{ ...ultrasound, impression: null, measurements: [measurement] }];
    const { findings } = buildFindings(report, [], []);
    const title = "Liver length 17 x 11 cm has watch status";
    expect(findings).toContainEqual(
      expect.objectContaining({ title, facts: [expect.stringContaining("17 x 11 cm")] }),
    );
    const stored = {
      kind: "study" as const,
      citedStudyIds: [ultrasound.id],
      title: "Liver length null cm has watch status",
      body: "Review the measurement.",
    };
    expect(restorePrintedResults(report, [stored], []).findings).toEqual([{ ...stored, title }]);
  });

  test("good news uses the printed text of an optimal result", () => {
    const report = visit("2025-02-01", [
      { ...marker("tsh", 1, "µIU/mL", "optimal"), value: null, valueText: "<2" },
      marker("hemoglobin", 14, "g/dL", "optimal"),
      marker("creatinine", 0.8, "mg/dL", "optimal"),
    ]);
    const { findings } = buildFindings(report, [], []);
    expect(findings[0]?.facts).toContainEqual(expect.stringContaining("is <2 µIU/mL"));
  });

  test.each([20, 12])("ferritin from %i to 5 with reversed bounds shows worsening", (from) => {
    const before =
      from === 20
        ? marker("ferritin", from, "ng/mL", null)
        : marker("ferritin", from, "ng/mL", "risk", [30, 13]);
    const { findings } = buildFindings(
      visit("2025-02-01", [marker("ferritin", 5, "ng/mL", "risk", [30, 13])]),
      [visit("2024-01-13", [before])],
      [],
    );
    expect(findings).toContainEqual(
      expect.objectContaining({ kind: "change", direction: "worsening", citedKeys: ["ferritin"] }),
    );
  });

  test("a value in a unit the catalog cannot convert gives no change finding", () => {
    const { findings } = buildFindings(
      visit("2025-02-01", [marker("alt", 80, "mg/dL", null)]),
      [visit("2024-01-13", [marker("alt", 23, "U/L", "optimal")])],
      [],
    );
    expect(findings.filter(({ kind }) => kind === "change")).toEqual([]);
  });

  test("a change between visits of the same lab has no method note", () => {
    const { findings } = buildFindings(
      visit(
        "2025-02-01",
        [marker("vitamin_d", 40, "ng/mL", "optimal", [30, 100])],
        "LAKEVIEW Lab (Test performed at X)",
      ),
      [visit("2024-01-13", [marker("vitamin_d", 11, "ng/mL", "risk", [30, 100])], "Lakeview Lab")],
      [],
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      kind: "change",
      severity: "optimal",
      direction: "improving",
    });
    expect(findings[0]).not.toHaveProperty("note");
  });

  test("a value that stays optimal while it moves gives no change finding", () => {
    const { findings } = buildFindings(
      visit("2025-02-01", [marker("hba1c", 5.0, "%", "optimal")]),
      [visit("2024-01-13", [marker("hba1c", 5.3, "%", "optimal")])],
      [],
    );
    expect(findings).toEqual([]);
  });

  test("a negated impression gives no link finding", () => {
    const current = {
      ...visit("2025-02-01", [marker("alt", 30, "U/L", "optimal")]),
      studies: [{ ...ultrasound, impression: "No fatty liver.\nNo renal calculus." }],
    };
    expect(buildFindings(current, [], []).findings).toEqual([]);
  });

  test("a kidney stone on the scan links with the kidney markers of the visit", () => {
    const current = {
      ...visit("2025-02-01", [marker("creatinine", 1.0, "mg/dL", "optimal")]),
      studies: [{ ...ultrasound, impression: "Right renal calculus of 5 mm." }],
    };
    expect(buildFindings(current, [], []).findings).toMatchObject([
      { kind: "study_alert" },
      { kind: "link", title: "Scan report mentions a kidney stone", citedKeys: ["creatinine"] },
    ]);
  });

  test("without a previous visit, risk markers and optimal core markers still give findings", () => {
    const { findings } = buildFindings(
      visit("2025-02-01", [
        marker("ldl_cholesterol", 170, "mg/dL", "risk"),
        marker("hba1c", 5.0, "%", "optimal"),
        marker("hemoglobin", 15, "g/dL", "optimal"),
        marker("tsh", 2, "µIU/mL", "optimal"),
      ]),
      [],
      [],
    );
    expect(findings.map(({ kind, title }) => [kind, title])).toEqual([
      ["risk", "LDL cholesterol 170 mg/dL has risk status"],
      ["good_news", "3 core markers are optimal"],
    ]);
  });

  test("a core marker change past the 12th finding is still kept", () => {
    const risky = markers
      .filter((entry) => !entry.core && entry.category !== "vitals" && entry.unit !== "text")
      .slice(0, 12)
      .map((entry) => marker(entry.key, 1, entry.unit, "risk"));
    const { findings } = buildFindings(
      visit("2025-02-01", [
        ...risky,
        marker("hdl_cholesterol", 55, "mg/dL", "optimal", [50, null]),
      ]),
      [visit("2024-01-13", [marker("hdl_cholesterol", 41, "mg/dL", "risk", [50, null])])],
      [],
    );
    expect(findings).toHaveLength(13);
    expect(findings.at(-1)).toMatchObject({ kind: "change", citedKeys: ["hdl_cholesterol"] });
  });

  test("two reports of one month name the day of each value", () => {
    const { findings } = buildFindings(
      visit("2026-10-13", [marker("glucose_fasting", 112, "mg/dL", "watch", [70, 99])]),
      [visit("2026-10-06", [marker("glucose_fasting", 94, "mg/dL", "optimal", [70, 99])])],
      [],
    );
    expect(findings[0]?.title).toBe(
      "Fasting glucose worsening: 94 mg/dL on 6 Oct 2026, 112 mg/dL on 13 Oct 2026",
    );
  });

  test("a marker missing from the last report compares with its own last value", () => {
    const { findings } = buildFindings(
      visit("2026-10-13", [marker("hba1c", 6.1, "%", "watch")]),
      [
        visit("2026-10-06", [marker("glucose_fasting", 94, "mg/dL", "optimal", [70, 99])]),
        visit("2026-08-04", [marker("hba1c", 5.4, "%", "optimal")]),
      ],
      [],
    );
    expect(findings.map(({ kind, title }) => [kind, title])).toEqual([
      ["change", "HbA1c worsening: 5.4 % in Aug 2026, 6.1 % in Oct 2026"],
    ]);
  });

  test("the newest earlier value of a marker wins over an older one", () => {
    const { findings } = buildFindings(
      visit("2026-10-13", [marker("vitamin_d", 40, "ng/mL", "optimal", [30, 100])]),
      [
        visit("2026-09-29", [marker("vitamin_d", 35, "ng/mL", "optimal", [30, 100])]),
        visit("2026-08-04", [marker("vitamin_d", 12, "ng/mL", "risk", [30, 100])]),
      ],
      [],
    );
    expect(findings.filter(({ kind }) => kind === "change")).toEqual([]);
  });

  test("doctor questions put findings first, drop repeats and stop at 6", () => {
    const patterns = [
      { askDoctor: ["Question A?", "Question B?", "Question C?"] },
      { askDoctor: ["Question A?", "Question D?", "Question E?", "Question F?"] },
    ] as PatternMatch[];
    const { doctorQuestions } = buildFindings(current, [previous], patterns);
    expect(doctorQuestions).toEqual([
      "My scan report mentions a fatty liver. What does it say, and do I need more tests?",
      "My Thyroid stimulating hormone went from 5.55 µIU/mL to 10.23 µIU/mL. What could explain this change?",
      "My Vitamin B12 went from 402.3 pg/mL to 258 pg/mL. What could explain this change?",
      "Question A?",
      "Question B?",
      "Question C?",
    ]);
  });
});

describe("reopened findings", () => {
  const current = visit("2025-02-10", [marker("tsh", 6.1, "µIU/mL", "risk")]);
  const stored = {
    citedKeys: ["tsh"],
    citedStudyIds: [],
    body: "Settled by the report of 11 Feb 2025.",
  };
  const fallback = "This report has this result. Ask your doctor about this result.";
  const note = "Ask your doctor about this line of the report.";
  const repeat = "The report of 11 Feb 2025 repeats it.";
  const confirmed = { state: "confirmed" as const, date: "2025-02-11" };
  const april = { ...confirmed, date: "2025-04-15" };
  const visitWithAlert = {
    ...current,
    studies: [{ ...ultrasound, impression: "A complex mass in the left adnexa." }],
  };

  const optimal = marker("tsh", 2.1, "µIU/mL", "optimal", [0.5, 2.5]);
  const later = { ...visit("2025-02-11", [optimal]), reportId: "repeat", linked: false };

  test.each([
    { kind: "risk", earlier: [] },
    { kind: "change", earlier: [visit("2025-01-10", [optimal])] },
    { kind: "change", earlier: [visit("2025-02-03", [optimal])] },
  ])("a reopened $kind restores its original question (case %#)", ({ kind, earlier }) => {
    const report = visit(current.date, [marker("tsh", 6.1, "mIU/L", "risk")]);
    const open = buildFindings(report, earlier, []);
    const settled = buildFindings(report, earlier, [], [later]);
    const finding = settled.findings[0]!;
    expect(finding.kind).toBe(kind);
    expect(finding.settlement?.state).toBe("settled");
    expect(settled.doctorQuestions).toEqual([]);
    expect(open.doctorQuestions[0]).toContain("6.1 µIU/mL");
    const saved = { ...finding, body: finding.fallback! };
    expect(reopenedAlert(saved, report, finding.settlement)?.askDoctor).toBeUndefined();
    expect(reopenedAlert(saved, report)?.askDoctor).toBe(open.doctorQuestions[0]);
  });

  test("a reopened worsening ratio restores both values without a printed unit", () => {
    const ratio = marker("ldl_hdl_ratio", 2.2, "ratio", "optimal");
    const earlier = [visit("2025-01-10", [ratio])];
    const report = visit(current.date, [marker("ldl_hdl_ratio", 4.1, "ratio", "risk")]);
    const open = buildFindings(report, earlier, []);
    const settled = buildFindings(report, earlier, [], [{ ...later, markers: [ratio] }]);
    const finding = settled.findings[0]!;
    expect(finding.settlement?.state).toBe("settled");
    expect(settled.doctorQuestions).toEqual([]);
    expect(open.doctorQuestions[0]).toContain("went from 2.2 to 4.1.");
    const { kind, title, citedKeys, citedStudyIds, fallback } = finding;
    const saved = { kind, title, citedKeys, citedStudyIds, body: fallback! };
    expect(reopenedAlert(saved, report)?.askDoctor).toBe(open.doctorQuestions[0]);
  });

  test.each([
    "Thyroid stimulating hormone improving: 8 µIU/mL in Jan 2025, 6.1 µIU/mL in Feb 2025",
    "Thyroid stimulating hormone worsening: 6.1 µIU/mL",
  ])("a reopened change gives no question for %s", (title) => {
    expect(reopenedAlert({ ...stored, kind: "change", title }, current)?.askDoctor).toBeUndefined();
  });

  test("a missing marker gives no risk or change question", () => {
    const empty = visit(current.date, []);
    const title =
      "Thyroid stimulating hormone worsening: 2 µIU/mL in Jan 2025, 6 µIU/mL in Feb 2025";
    expect(reopenedAlert({ ...stored, kind: "risk" }, empty)?.askDoctor).toBeUndefined();
    expect(reopenedAlert({ ...stored, kind: "change", title }, empty)?.askDoctor).toBeUndefined();
  });

  test.each([
    ["Feb 8, 2025", "2025-02-08"],
    ["February 11, 2025", "2025-02-11"],
    ["Feb. 8, 2025", "2025-02-08"],
    ["February 8th, 2025", "2025-02-08"],
    ["2025-02-08", "2025-02-08"],
    ["1st Feb 2025", "2025-02-01"],
    ["2nd Feb 2025", "2025-02-02"],
    ["3rd FEB 2025", "2025-02-03"],
    ["8th Feb 2025", "2025-02-08"],
    ["8 Feb 2025", "2025-02-08"],
    ["Feb 2025", "2025-02-08"],
    ["Feb. 2025", "2025-02-08"],
    ["Feb, 2025", "2025-02-08"],
    ["February 2025", "2025-02-08"],
  ])("a finding keeps %s only when its date is supported", (printed, date) => {
    const body = `The scan of ${printed} also reports a mass. ${note}`;
    const finding = { kind: "study_alert" as const, citedStudyIds: [ultrasound.id], body };
    const scan = { ...visitWithAlert.studies[0]!, performedAt: "2025-01-30" };
    const report = { ...current, date: "2025-03-02", studies: [scan] };
    const earlier = { ...current, date: "2025-01-31" };
    const scanned = { ...report, studies: [{ ...scan, performedAt: date }] };
    const cited = { ...scan, performedAt: "2025-03-01", result: printed };
    expect(reopenedAlert({ ...stored, kind: "risk", body }, earlier)?.body).toBe(fallback);
    expect(reopenedAlert(finding, report)).toBeDefined();
    expect(reopenedAlert(finding, { ...report, date })).toBeUndefined();
    expect(reopenedAlert(finding, scanned)).toBeUndefined();
    expect(reopenedAlert(finding, report, { ...confirmed, date })).toBeUndefined();
    expect(reopenedAlert(finding, { ...report, studies: [cited] })).toBeUndefined();
  });

  test.each(["Feb 8, 2025", "2025-02-08", "8th Feb 2025"])(
    "a scan that prints %s supports 8 Feb 2025 but not another day",
    (printed) => {
      const scan = {
        ...ultrasound,
        performedAt: "2025-02-09",
        impression: `A complex mass in the left adnexa. Comparison with ${printed}.`,
      };
      const report = { ...current, studies: [scan] };
      const finding = { kind: "study_alert" as const, citedStudyIds: [scan.id] };
      const body = `The scan of 8 Feb 2025 also reports a mass. ${note}`;
      expect(reopenedAlert({ ...finding, body }, report)).toBeUndefined();
      const other = body.replace("8 Feb", "7 Feb");
      expect(reopenedAlert({ ...finding, body: other }, report)).toBeDefined();
      const unsupported = body.replace("8 Feb 2025", printed);
      expect(reopenedAlert({ ...finding, body: unsupported }, visitWithAlert)).toBeDefined();
    },
  );

  test.each<[string, boolean]>([
    ["8 Feb 2025", true],
    ["January 2025", true],
    ["10 February 2025", false],
    ["3 Feb 2025", false],
    ["5 Dec 2024", false],
    ["December 2024", false],
    ["Nov 2024", false],
    ["6 Nov 2024", true],
    ["12 Feb 2025", true],
  ])("a scan alert naming %s has stale status %s", (date, stale) => {
    const scan = {
      ...ultrasound,
      performedAt: "2025-02-03",
      result: "Comparison with 5 December 2024. Review on 12 Feb 2025.",
      impression: "A complex mass in the left adnexa. Unchanged since November 2024.",
    };
    const body = `The scan of ${date} also reports a mass. ${note}`;
    const finding = { kind: "study_alert" as const, citedStudyIds: [scan.id], body };
    const result = reopenedAlert(finding, { ...current, studies: [scan] });
    const text = `Your ultrasound report prints this line. ${note}`;
    expect(result?.body).toBe(stale ? text : undefined);
  });

  test.each(["8 Feb 2025", "February 2025"])(
    "a planned repeat on %s cannot support a claim before the report date",
    (date) => {
      const scan = {
        ...ultrasound,
        performedAt: "2025-01-30",
        impression: "A complex mass in the left adnexa. Repeat scan on 8 February 2025.",
      };
      const body = `The scan of ${date} also reports a mass. ${note}`;
      const finding = { kind: "study_alert" as const, citedStudyIds: [scan.id], body };
      const report = { ...current, date: "2025-03-01", studies: [scan] };
      expect(reopenedAlert(finding, report)).toEqual({
        body: `Your ultrasound report prints this line. ${note}`,
      });
    },
  );

  test("a scan alert keeps the date of a confirmed repeat before the report date", () => {
    const body = `The scan of 8 Feb 2025 also reports a mass. ${note}`;
    const finding = { kind: "study_alert" as const, citedStudyIds: [ultrasound.id], body };
    expect(
      reopenedAlert(finding, visitWithAlert, { ...confirmed, date: "2025-02-08" }),
    ).toBeUndefined();
  });

  const labCaution =
    "Different labs measured these values, so the method may differ. Compare them with care.";

  test.each([
    "",
    ` ${labCaution}`,
    ` ${uncheckedComparisonNote}`,
    ` ${uncheckedComparisonNote} ${labCaution}`,
  ])("a reopened change preserves its trailing notes%s", (suffix) => {
    const body = repeat + suffix;
    expect(reopenedAlert({ ...stored, kind: "change", body }, current)?.body).toBe(
      fallback + suffix,
    );
  });

  test.each<[FindingKind, string, typeof confirmed | undefined, boolean]>([
    ["change", "TSH was 5.2 and the later test is 6.1 µIU/mL.", confirmed, false],
    ["risk", "TSH is 6.1 µIU/mL (range 0.4-4.0).", undefined, false],
    ["risk", "Vitamin B12 was 150 in Jan, 2400 pg/mL now.", undefined, false],
    ["risk", "in Jan. 2300 pg/mL", undefined, false],
    ["risk", "Mar 12, 2500 IU", undefined, false],
    ["risk", "TSH was high in Dec. 2025-02-10 shows a lower value.", undefined, false],
    ["risk", "in Jan 2400 pg/mL", undefined, true],
    ["risk", "2026-00-08, 2026-13-08, 2026-02-00 and 2026-02-32.", undefined, false],
    ["risk", stored.body, undefined, true],
    ["change", "A report settles this result.", confirmed, true],
    ["change", "TSH rose from 2 Jan 2025 to 10 Feb 2025.", undefined, false],
    ["change", "TSH rose from Dec 2024 to Feb 2025.", undefined, false],
    ["risk", "The report from 2025-02-11 agrees.", undefined, true],
    ["risk", repeat, confirmed, false],
    ["risk", repeat, april, true],
    ["change", "The report of March 2025 repeats it.", april, true],
    ["risk", "The report of April 2025 repeats it.", april, false],
    ["risk", "The report of 1 Apr 2025 repeats it.", april, true],
    ["risk", repeat, undefined, true],
    ["risk", "The report of 12 Feb 2025 repeats it.", confirmed, true],
    ["change", "It was high on 10 Feb 2025 and 11 February 2025.", undefined, true],
    ["link", "The report of March 2025 agrees.", undefined, true],
    ["link", "It decreased 2099 units.", undefined, false],
    ["risk", "The later test agrees.", undefined, true],
    ["change", "It repeats it.", undefined, true],
    ["study_alert", `A later scan agrees. ${note}`, undefined, true],
    ["link", stored.body, undefined, true],
    ["link", "The later test agrees.", undefined, false],
    ["study", "A later scan agrees.", undefined, false],
    ["study", "The later study agrees.", undefined, false],
    ["good_news", "The later report agrees.", undefined, false],
    ["good_news", "It repeats it.", undefined, false],
    ["good_news", "Both results are optimal.", undefined, false],
    ["study_alert", `${repeat} ${note}`, confirmed, false],
    ["study_alert", `${repeat} ${note}`, undefined, true],
    ["study_alert", `The report settles it. ${note}`, confirmed, true],
    ["study_alert", "This report prints this line.", undefined, true],
  ])("%s with body %s and settlement %j has stale status %s", (kind, body, settlement, stale) => {
    const finding = { ...stored, kind, body, citedStudyIds: [ultrasound.id] };
    const result = reopenedAlert(finding, visitWithAlert, settlement);
    const text =
      kind === "study_alert" ? `Your ultrasound report prints this line. ${note}` : fallback;
    expect(result?.body).toBe(stale ? text : undefined);
  });
});

describe("study alerts", () => {
  const massImpression = [
    "Grade I fatty liver.",
    "Heterogenous, solid, round to oval mass lesion in left adnexa. On color doppler, it shows vascularity. No calcification seen within. Findings are suggestive of left ovarian mass…??needs to be ruled out.",
    "Left ovary could not be seen separate from it.",
    "Mild fluid in POD.",
  ].join("\n");
  const withStudy = (study: Partial<Visit["studies"][number]>) => ({
    ...visit("2025-02-01", [marker("alt", 30, "U/L", "optimal")]),
    studies: [{ ...ultrasound, ...study }],
  });

  const stored = {
    kind: "study_alert" as const,
    citedStudyIds: [ultrasound.id],
    body: "Settled by the report of 12 Apr 2025.",
  };
  const current = withStudy({ impression: massImpression });
  const line = "Heterogenous, solid, round to oval mass lesion in left adnexa.";

  test.each([stored.body, "The report of 12 Apr 2025 found no mass."])(
    "a reopened alert replaces the stored wording: %s",
    (body) => {
      expect(reopenedAlert({ ...stored, body }, current)).toEqual({
        body: "Your ultrasound report prints this line. Ask your doctor about this line of the report.",
        askDoctor: `My ultrasound report says: "${line}" What does this line mean for me?`,
      });
    },
  );

  const resolvedTitle = 'Your ultrasound report says: "The mass has resolved."';
  const old = { ...stored, title: resolvedTitle };
  const resolvedStudy = { impression: "The mass has resolved." };

  test.each([
    { impression: "The mass has resolved, new nodule." },
    { impression: "The mass has resolved\npartially." },
    { impression: "The mass has resolved. Residual thickening." },
    { findings: "No significant interval change in the right breast mass." },
    { findings: "No hydronephrosis, 4 cm mass persists." },
    { findings: "Residual soft tissue thickening at the previous site." },
    { findings: "4 cm mass persists" },
    { findings: "Limited study" },
    { findings: "No hydronephrosis\nOvarian cyst\nmeasuring\n4.5 x 3 cm" },
    { result: "Unrecognised text" },
    { adequacy: "Insufficient material" },
    { impression: null, result: null },
  ])("uncertainty keeps the stored alert open for %j", (changes) => {
    expect(reviewStoredAlert(old, withStudy(resolvedStudy))?.state).toBe("omit");
    const visit = withStudy({ ...resolvedStudy, ...changes });
    expect(reviewStoredAlert(old, visit)).toMatchObject({
      body: "Your ultrasound report prints this line. Ask your doctor about this line of the report.",
    });
  });

  test("a small cyst still contradicts a stored resolution", () => {
    const finding = { ...old, title: 'Your ultrasound report says: "The cyst has resolved."' };
    const impression = "The cyst has resolved.";
    expect(reviewStoredAlert(finding, withStudy({ impression }))?.state).toBe("omit");
    const visit = withStudy({ impression, findings: "Right ovarian cyst measuring 22 mm." });
    expect(reviewStoredAlert(finding, visit)?.state).toBe("keep");
  });

  test("clear findings alone cannot replace an empty impression and result", () => {
    const findings = "No mass. Normal study.";
    const clear = withStudy({ ...resolvedStudy, findings });
    expect(reviewStoredAlert(old, clear)?.state).toBe("omit");
    const empty = withStudy({ impression: null, result: null, findings });
    expect(reviewStoredAlert(old, empty)?.state).toBe("keep");
  });

  test("a quoted qualifier prevents a resolved prefix from retiring the alert", () => {
    const title = 'Your ultrasound report says: "The mass has resolved "partially"."';
    expect(reviewStoredAlert({ ...old, title }, withStudy(resolvedStudy))).toBeUndefined();
  });

  test("only a resolved quote with clear evidence can disappear", () => {
    const visit = withStudy({ ...resolvedStudy, result: "No mass. Normal study." });
    expect(reviewStoredAlert(old, visit)?.state).toBe("omit");
    expect(reviewStoredAlert(old, { ...visit, studies: [] })).toMatchObject({
      title: resolvedTitle,
      body: expect.stringContaining("Ask your doctor"),
    });
    const truncated = { ...old, title: resolvedTitle.slice(0, -1) };
    expect(reviewStoredAlert(truncated, visit)).toBeUndefined();
    const different = { ...old, title: 'Your CT scan report says: "The mass has resolved."' };
    expect(reviewStoredAlert(different, visit)?.state).toBe("keep");
    const ordinary = { ...old, title: 'Your ultrasound report says: "Mass."' };
    expect(reviewStoredAlert(ordinary, visit)).toBeUndefined();
  });

  test("an open alert and a study without an alert keep their stored bodies", () => {
    const body = "This line is printed. Ask your doctor about this line of the report.";
    expect(reopenedAlert({ ...stored, body }, current)).toBeUndefined();
    expect(reopenedAlert(stored, withStudy({ impression: "No mass." }))).toBeUndefined();
  });

  test("the adnexal mass on a pelvic ultrasound is the first finding, with a doctor question that quotes it", () => {
    const { findings, doctorQuestions, headline } = buildFindings(current, [], []);
    expect(findings[0]).toMatchObject({
      kind: "study_alert",
      severity: "risk",
      rank: 0,
      title: `Your ultrasound report says: "${line}"`,
      citedStudyIds: [ultrasound.id],
      note: "Ask your doctor about this line of the report.",
      fallback: "Your ultrasound report prints this line.",
    });
    expect(findings.filter(({ kind }) => kind === "study_alert")).toHaveLength(1);
    expect(doctorQuestions[0]).toBe(
      `My ultrasound report says: "${line}" What does this line mean for me?`,
    );
    expect(headline).toBe("Ask your doctor about a line in your ultrasound report.");
  });

  test.each([
    ["a fatty liver ultrasound", "Grade I fatty liver."],
    ["a negated mass", "No evidence of focal mass lesion."],
    [
      "a negative PAP smear",
      "Negative for Intraepithelial Lesion or Malignancy\nAtrophy with inflammation",
    ],
    ["a small cyst", "Simple cyst of 18 mm in the right ovary."],
    ["a nonspecific ST line", "Nonspecific ST abnormality (elevation)"],
  ])("%s gives no study alert and no headline", (_, impression) => {
    const { findings, headline } = buildFindings(withStudy({ impression }), [], []);
    expect(findings.some(({ kind }) => kind === "study_alert")).toBe(false);
    expect(headline).toBeUndefined();
  });

  test.each([
    ["a cyst over 3 cm", "Left ovarian cyst measuring 4.2 x 3.1 cm."],
    ["a phrase that holds its own negation", "Left ovary could not be seen separate from it."],
    [
      "a positive phrase after a negated one",
      "No hydronephrosis but a 12 mm calculus in the left kidney.",
    ],
    ["a pathology result", "Atypical squamous cells of undetermined significance (ASC-US)"],
  ])("%s gives a study alert", (_, impression) => {
    const { findings } = buildFindings(withStudy({ impression }), [], []);
    expect(findings[0]?.kind).toBe("study_alert");
  });

  function hasStudyAlert(study: Partial<Visit["studies"][number]>) {
    const { findings } = buildFindings(withStudy(study), [], []);
    return findings.some((row) => row.kind === "study_alert");
  }

  const gone = "The cyst of 4 cm is no longer seen.";

  test.each([
    gone,
    "The cyst of 4 to 2 cm has resolved.",
    `${gone} No free fluid.`,
    "cyst of four cm has resolved",
    "The cyst of four cm is not seen now.",
    "4 cm cyst in the right ovary has resolved.",
    "The previously seen right ovarian cyst measuring 4 x 3 cm has completely disappeared.",
    "Impression: Left renal cysts of forty millimetres are not seen now.",
    "The 4 cm cyst is no longer visible. No free fluid.",
  ])("a clear report gives no alert for %j", (line) => {
    expect(hasStudyAlert({ impression: line })).toBe(false);
  });

  test.each([
    "has partially resolved.",
    "is no longer seen due to bowel gas.",
    "is no longer seen\ndue to bowel gas.",
    "has almost resolved.",
    "has likely resolved.",
    "has not resolved.",
    "is not seen.",
    "has resolved but a second cyst remains.",
    "has resolved. A second cyst remains.",
    "has resolved. Review advised.",
  ])("the report retains the alert when the cyst of 4 cm %s", (ending) => {
    const line = "The cyst of 4 cm " + ending;
    expect(hasStudyAlert({ impression: line })).toBe(true);
  });

  const wrapped = [
    "The cyst of 4 cm is no longer seen\ndue to bowel gas.",
    "The cyst of 4 cm has resolved\npartially.",
    "The cyst of 4 cm is no longer seen\nbecause the view is limited.",
    "The cyst of 4 cm has resolved\nonly\nin part",
    "The cyst of 4 cm is no longer seen\nwith poor bladder filling.",
    "The cyst of 4 cm has resolved. It measures thirty\nmm.",
  ];

  test.each([
    ...wrapped,
    "Limited view.",
    "A new one is seen.",
    "The left one persists.",
    "Endometrioma in the left ovary.",
    "A 2 cm solid mass in the left ovary.",
    "only\nin part",
    "with poor bladder filling.",
    "thirty\nmm.",
    "Insufficient material",
    "No cyst. It measures 29 mm.",
    "Uterus measures 72 mm.",
    "A 5 cm one is seen now.",
    "Another is seen in the liver.",
    "A similar cyst.",
    "Small cyst.",
    "It measures thirty mm.",
  ])("the alert stays when findings say %j", (findings) => {
    expect(hasStudyAlert({ impression: gone, findings })).toBe(true);
  });

  test.each(wrapped)("the alert stays for a wrapped impression of %j", (impression) => {
    expect(hasStudyAlert({ impression })).toBe(true);
  });

  test("only an adequate report can suppress a cyst alert", () => {
    expect(hasStudyAlert({ impression: gone, adequacy: "Insufficient material" })).toBe(true);
    const adequate = { impression: gone, adequacy: "Adequate", findings: "No cyst." };
    expect(hasStudyAlert(adequate)).toBe(false);
  });

  test("a pathology result line is checked with its impression", () => {
    const { findings } = buildFindings(
      withStudy({
        kind: "pathology",
        result: "Positive for malignancy",
        impression: "See comment",
      }),
      [],
      [],
    );
    expect(findings[0]).toMatchObject({
      kind: "study_alert",
      title: 'Your pathology report says: "Positive for malignancy"',
    });
  });

  test("an examination form verdict never gives a study alert", () => {
    const { findings } = buildFindings(
      withStudy({ kind: "examination", impression: "Fit. Old healed lesion on left leg." }),
      [],
      [],
    );
    expect(findings).toEqual([]);
  });
});

test("only omitted risk changes with a current risk marker get a standalone risk", () => {
  const current = visit("2025-02-10", [
    marker("systolic_bp", 165, "mmHg", "risk"),
    marker("diastolic_bp", 81, "mmHg", "watch"),
    marker("tsh", 10.23, "µIU/mL", "risk"),
  ]);
  const rebuilt = buildFindings(current, [], []);
  const changes = current.markers.map(({ markerKey }) => ({
    kind: "change" as const,
    severity: "risk" as const,
    citedKeys: [markerKey],
  }));
  const restored = restoreMissingRisks(current, changes, rebuilt);
  expect(restored.findings).toMatchObject([
    { kind: "risk", citedKeys: ["tsh"] },
    { kind: "risk", citedKeys: ["systolic_bp"], rank: 1 },
  ]);
  expect(restored.doctorQuestions).toContainEqual(expect.stringContaining("165 mmHg"));
  expect(rebuilt.findings).toHaveLength(1);
  expect(restoreMissingRisks(current, restored.findings, rebuilt)).toEqual(restored);
});

describe("restoring report findings", () => {
  const pressure = visit("2025-02-10", [marker("systolic_bp", 165, "mmHg", "risk")]);
  const line = "A mass in the left kidney.";
  const report: Visit = {
    ...pressure,
    studies: [
      {
        ...ultrasound,
        id: "scan",
        impression: line,
        measurements: [{ key: "liver_length", value: 19, unit: "cm", status: "risk" }],
      },
    ],
  };
  const alertQuestion = `My ultrasound report says: "${line}" What does this line mean for me?`;
  const pressureQuestion =
    "My Systolic blood pressure is 165 mmHg. Should we retest or investigate?";
  const comparison =
    "My Systolic blood pressure went from 118 mmHg to 165 mmHg. What could explain this change?";

  test("an empty report summary gains an alert, a marker risk and a measurement risk", () => {
    const restored = restoreReportFindings(report, [], [], [], null);
    expect(restored.findings).toMatchObject([
      {
        kind: "study_alert",
        severity: "risk",
        citedStudyIds: ["scan"],
        title: `Your ultrasound report says: "${line}"`,
        body: "Your ultrasound report prints this line. Ask your doctor about this line of the report.",
      },
      { kind: "risk", severity: "risk", citedKeys: ["systolic_bp"] },
      {
        kind: "study",
        severity: "risk",
        citedStudyIds: ["scan"],
        title: "Liver length 19 cm has risk status",
      },
    ]);
    expect(restored.restoredQuestions).toEqual([alertQuestion, pressureQuestion]);
    expect(restored.findings.map((row) => storedFindingQuestion(row, report))).toEqual([
      alertQuestion,
      pressureQuestion,
      undefined,
    ]);
  });

  test("stored alerts, marker risks and measurements keep their bodies and appear once", () => {
    const stored = restoreReportFindings(report, [], [], [], null).findings.map((row) => ({
      ...row,
      body: `Stored explanation for ${row.title}.`,
    }));
    const questions = [alertQuestion, pressureQuestion];
    expect(restoreReportFindings(report, stored, questions, [], null)).toEqual({
      findings: stored,
      doctorQuestions: questions,
      restoredQuestions: [],
    });
  });

  test("a stored change covers its risk marker and retains its comparison question", () => {
    const change = {
      kind: "change" as const,
      severity: "risk" as const,
      title: "Systolic blood pressure worsening: 118 mmHg in Jan 2025, 165 mmHg in Feb 2025",
      body: "The reading rose from 118 to 165 mmHg.",
      citedKeys: ["systolic_bp"],
      citedStudyIds: [],
    };
    expect(storedFindingQuestion(change, pressure)).toBe(comparison);
    expect(restoreReportFindings(pressure, [change], [comparison], [], null)).toEqual({
      findings: [change],
      doctorQuestions: [comparison],
      restoredQuestions: [],
    });
  });

  test("a dropped change question restores only the risk it names", () => {
    const both = visit(pressure.date, [
      ...pressure.markers,
      marker("diastolic_bp", 102, "mmHg", "risk"),
    ]);
    const result = restoreMissingRisks(both, [], buildFindings(both, [], []), {
      keys: new Set(["systolic_bp", "diastolic_bp"]),
      questions: [comparison],
    });
    expect(result.findings).toMatchObject([{ kind: "risk", citedKeys: ["systolic_bp"] }]);
    expect(result.doctorQuestions).toEqual([pressureQuestion]);
  });

  test("the printed text repairs its own question and leaves the next one intact", () => {
    const text = visit(pressure.date, [
      { ...marker("hbsag", 0, "text", "risk"), value: null, valueText: "Reactive" },
    ]);
    const questions = [
      "My Hepatitis B surface antigen is  text. Should we retest or investigate?",
      "When should I return?",
    ];
    expect(restoreReportFindings(text, [], questions, [], null).doctorQuestions).toEqual([
      "My Hepatitis B surface antigen is Reactive. Should we retest or investigate?",
      "When should I return?",
    ]);
  });

  test("a second risk on the same scan appears beside the stored measurement", () => {
    const scan: Visit = {
      ...visit(pressure.date, []),
      studies: [
        {
          ...ultrasound,
          id: "scan",
          impression: "Normal.",
          measurements: [
            { key: "liver_length", value: 19, unit: "cm", status: "risk" },
            { key: "spleen_length", value: 18, unit: "cm", status: "risk" },
            { key: "right_kidney_length", value: 9, unit: "cm", status: "watch" },
          ],
        },
      ],
    };
    const liver = {
      kind: "study" as const,
      severity: "risk" as const,
      title: "Liver length 19 cm has risk status",
      body: "The scan lists a liver length of 19 cm.",
      citedKeys: [],
      citedStudyIds: ["scan"],
    };
    const result = restoreReportFindings(scan, [liver], [], [], null);
    expect(result.findings).toMatchObject([
      liver,
      { kind: "study", citedStudyIds: ["scan"], title: "Spleen length 18 cm has risk status" },
    ]);
    expect(result.restoredQuestions).toEqual([]);
  });

  const thyroid = visit(pressure.date, [marker("tsh", 6.1, "µIU/mL", "risk")]);
  const repeat = {
    ...visit("2025-02-11", [marker("tsh", 2.1, "µIU/mL", "optimal", [0.5, 2.5])]),
    reportId: "repeat",
    linked: false,
  };

  test("a later optimal result settles the restored risk without adding a question", () => {
    const result = restoreReportFindings(thyroid, [], [], [repeat], null);
    expect(result.findings).toMatchObject([
      { kind: "risk", citedKeys: ["tsh"], body: "Settled by the report of 11 Feb 2025." },
    ]);
    expect(result.doctorQuestions).toEqual([]);
    expect(result.restoredQuestions).toEqual([]);
  });

  const watch = {
    kind: "study" as const,
    severity: "watch" as const,
    title: "Spleen length 14 cm has watch status",
    body: "The scan lists a spleen length of 14 cm.",
    citedStudyIds: ["scan"],
    citedKeys: [],
  };

  test("open alerts precede risks and other findings, preserving order within each group", () => {
    const [alert, risk, study] = restoreReportFindings(report, [], [], [], null).findings;
    const second = { ...alert!, citedStudyIds: ["second-scan"] };
    const rows = [watch, study!, second, risk!, alert!];
    const result = rankReportFindings(rows, [pressureQuestion]);
    expect(result.findings).toEqual([second, alert, study, risk, watch]);
    expect(result.doctorQuestions).toEqual([pressureQuestion]);
  });

  test("only distinct new questions fill free slots and stored questions keep their order", () => {
    const stored = Array.from({ length: maxDoctorQuestions }, (_, i) => `When is visit ${i + 1}?`);
    const extra = [stored[0]!, alertQuestion, alertQuestion, pressureQuestion, "When do I return?"];
    const partial = stored.slice(0, -2);
    expect(rankReportFindings([], partial, extra).doctorQuestions).toEqual([
      alertQuestion,
      pressureQuestion,
      ...partial,
    ]);
    expect(rankReportFindings([], stored, extra).doctorQuestions).toEqual(stored);
  });
});

test.each([
  { key: "qtc_interval", unit: "ms", high: 520, lower: 480 },
  { key: "heart_rate", unit: "bpm", high: 125, lower: 105 },
])("$key merges only equal lab and ECG readings and keeps the worse status", (item) => {
  const { key, unit, high, lower } = item;
  const risk = marker(key, high, unit, "risk");
  const watch = marker(key, lower, unit, "watch");
  const check = (lab: VisitMarker | null, ecg: VisitMarker | null, expected: VisitMarker[]) => {
    const report = visit("2025-03-04", lab ? [lab] : []);
    if (ecg) {
      report.studies.push({
        id: "ecg",
        kind: "ecg",
        bodyRegion: null,
        impression: null,
        measurements: [{ key, value: ecg.value, unit, status: ecg.status }],
      });
    }
    const result = buildFindings(report, [], []);
    const saved = result.findings.map((row) => ({ ...row, body: "Review this result." }));
    const restored = restoreReportFindings(report, saved, result.doctorQuestions, [], null);
    for (const rows of [result.findings, restored.findings]) {
      expect.soft(rows).toHaveLength(expected.length);
      for (const { value, status } of expected) {
        expect.soft(rows).toContainEqual(
          expect.objectContaining({
            severity: status,
            title: expect.stringContaining(`${value} ${unit}`),
          }),
        );
      }
    }
    if (lab?.status === "risk") {
      expect.soft(result.doctorQuestions).toEqual([expect.stringContaining(`${high} ${unit}`)]);
    }
  };
  check(risk, null, [risk]);
  check(null, risk, [risk]);
  check(risk, watch, [risk, watch]);
  check(watch, risk, [watch, risk]);
  const higher = { ...risk, value: high + 5 };
  check(risk, higher, [risk, higher]);
  check(risk, risk, [risk]);
  check(risk, { ...risk, status: "watch" }, [risk]);
  check({ ...risk, status: "watch" }, risk, [risk]);
});

test("a later optimal lab result cannot clear the matching ECG study risk", () => {
  const current = visit("2025-03-04", [marker("heart_rate", 125, "bpm", "risk")]);
  current.studies.push({
    id: "ecg",
    kind: "ecg",
    bodyRegion: null,
    impression: null,
    measurements: [{ key: "heart_rate", value: 125, unit: "bpm", status: "risk" }],
  });
  const next = {
    ...visit("2025-03-05", [marker("heart_rate", 75, "bpm", "optimal")]),
    reportId: "next",
    linked: false,
  };
  const saved = buildFindings(current, [], []).findings.map((row) => ({ ...row, body: "" }));
  const restored = restoreReportFindings(current, saved, [], [next], null);
  expect(restored.findings).toContainEqual(
    expect.objectContaining({ kind: "study", severity: "risk", citedStudyIds: ["ecg"] }),
  );
});

test.each([
  { performedAt: "2026-01-05", duplicate: false, count: 2 },
  { performedAt: "2026-03-10", duplicate: false, count: 1 },
  { performedAt: null, duplicate: false, count: 1 },
  { performedAt: null, duplicate: true, count: 1 },
])("QTc with study date $performedAt and duplicate lab rows $duplicate", (item) => {
  const { performedAt, duplicate, count } = item;
  const rows = duplicate
    ? [marker("qtc_interval", 440, "ms", "optimal"), marker("qtc_interval", 520, "ms", null)]
    : [marker("qtc_interval", 520, "ms", "risk")];
  const report = visit("2026-03-10", rows);
  report.studies.push({
    id: "ecg",
    kind: "ecg",
    bodyRegion: null,
    impression: null,
    performedAt,
    measurements: [{ key: "qtc_interval", value: 520, unit: "ms", status: "risk" }],
  });
  const built = buildFindings(report, [], []);
  const restored = restoreReportFindings(report, [], [], [], null);
  for (const findings of [built.findings, restored.findings]) {
    const risks = findings.filter(({ title }) => title.includes("520 ms"));
    expect(risks).toHaveLength(count);
    expect(risks.every(({ severity }) => severity === "risk")).toBe(true);
  }
});

test("a derived BMI risk still has a finding without a repeat", () => {
  const report = visit("2026-03-10", [marker("bmi", 34, "kg/m²", "risk")]);
  const restored = restoreReportFindings(report, [], [], [], null);
  expect(restored.findings).toMatchObject([{ citedKeys: ["bmi"], severity: "risk" }]);
});

test("a withheld BMI cannot displace the twelfth study finding", () => {
  const first = visit("2026-01-01", [marker("bmi", 24, "kg/m²", null, [18.5, 24.9])]);
  const last = visit("2026-03-01", [marker("bmi", 24, "kg/m²", "watch", [18.5, 22.9])]);
  last.studies = Array.from({ length: 12 }, (_, index) => ({
    ...ultrasound,
    id: `scan-${index}`,
    impression: null,
    measurements: [{ key: "liver_length", value: 17, unit: "cm", status: "watch" as const }],
  }));
  const questions = Array.from({ length: maxDoctorQuestions }, (_, i) => `Question ${i + 1}?`);
  const patterns = [{ askDoctor: questions }] as PatternMatch[];
  const { findings, doctorQuestions } = buildFindings(last, [first], patterns);
  expect(findings).toHaveLength(13);
  expect(findings.filter(({ kind }) => kind === "study")).toHaveLength(12);
  const watch = findings.find(({ citedKeys }) => citedKeys.includes("bmi"));
  expect(watch).toMatchObject({
    kind: "risk",
    severity: "watch",
    title: "Body mass index 24 kg/m² needs attention",
    fallback: openFindingFallback,
  });
  expect(watch?.askDoctor).toBeUndefined();
  expect(doctorQuestions).toEqual(questions);
  const stored = findings.map((draft) => ({ ...draft, body: draft.fallback ?? "Study result." }));
  const restored = restoreReportFindings(last, stored, doctorQuestions, [], null);
  const ranked = rankReportFindings(restored.findings, restored.doctorQuestions);
  expect(ranked.findings).toHaveLength(13);
  expect(ranked.findings).toContainEqual(expect.objectContaining({ title: watch!.title }));
  expect(ranked.doctorQuestions).toEqual(questions);
  expect(restored.restoredQuestions).toEqual([]);
});

test.each([
  {
    before: marker("bmi", 24.5, "kg/m²", null, [18.5, 24.9]),
    after: marker("bmi", 23.5, "kg/m²", "watch", [18.5, 22.9]),
  },
  {
    before: marker("hemoglobin", 12.1, "g/dL", null, [12, 16]),
    after: marker("hemoglobin", 12.5, "g/dL", "watch", [13, 16.5]),
  },
  {
    before: marker("qtc_interval", 459, "ms", null, [null, 459]),
    after: marker("qtc_interval", 455, "ms", "watch", [null, 449]),
  },
])("a tighter range adds no change finding for withheld $before.markerKey", ({ before, after }) => {
  const first = visit("2026-01-01", [before]);
  const last = visit("2026-03-01", [after]);
  const { findings } = buildFindings(last, [first], []);
  expect(findings).toMatchObject([
    {
      kind: "risk",
      severity: "watch",
      title: expect.stringContaining(
        after.markerKey === "qtc_interval" ? "has watch status" : "needs attention",
      ),
    },
  ]);
});

test.each([
  ["optimal", "improving", 105, 90, null],
  ["optimal", "stable", 90, 90, null],
  ["optimal", "worsening", 80, 90, null],
  ["watch", "improving", 115, 110, "risk"],
  ["watch", "stable", 110, 110, "risk"],
  ["watch", "worsening", 90, 110, "change"],
  ["risk", "improving", 140, 130, "risk"],
  ["risk", "stable", 130, 130, "risk"],
  ["risk", "worsening", 90, 130, "change"],
] as const)(
  "a withheld earlier value preserves %s warnings when %s",
  (status, move, a, b, kind) => {
    const entry = markers.find(({ key }) => key === "glucose_fasting")!;
    const wider = status === "optimal" && move === "worsening";
    const before = marker(entry.key, a, entry.unit, null, [70, wider ? 85 : 150]);
    const after = marker(entry.key, b, entry.unit, status, [70, wider ? null : 99]);
    expect(rowTrendDirection(entry, a, b, after, { low: 70, high: wider ? 85 : 99 })).toBe(move);
    const first = visit("2026-01-01", [before]);
    const last = visit("2026-03-01", [after]);
    const { findings } = buildFindings(last, [first], []);
    expect(findings.map((row) => [row.kind, row.severity, row.direction])).toEqual(
      kind ? [[kind, status, kind === "change" ? "worsening" : undefined]] : [],
    );
    for (const row of findings) expect(row.title).not.toMatch(/improving|stable/i);
  },
);

test("the extra watch warning stays ahead of settled findings", () => {
  const first = visit("2026-01-01", [marker("bmi", 24, "kg/m²", null, [18.5, 24.9])]);
  const last = visit("2026-03-01", [
    marker("bmi", 24, "kg/m²", "watch", [18.5, 22.9]),
    marker("tsh", 6.1, "µIU/mL", "risk"),
  ]);
  const later = visit("2026-03-10", [marker("tsh", 2.1, "µIU/mL", "optimal")]);
  const result = buildFindings(last, [first], [], [{ ...later, linked: false, reportId: "later" }]);
  expect(result.findings).toMatchObject([
    { citedKeys: ["bmi"], severity: "watch" },
    { citedKeys: ["tsh"], settlement: { state: "settled" } },
  ]);
});

test("settling the extra HbA1c watch finding keeps the lipid pattern question", () => {
  const first = visit("2026-01-01", [marker("hba1c", 5.6, "%", null, [null, 5.6])]);
  const last = visit("2026-03-01", [
    marker("hba1c", 5.64, "%", "watch", [null, 5.6]),
    marker("triglycerides", 200, "mg/dL", "risk", [null, 149]),
    marker("hdl_cholesterol", 35, "mg/dL", "risk", [60, null]),
  ]);
  const later = visit("2026-03-10", [marker("hba1c", 5.5, "%", "optimal", [null, 5.6])]);
  const triad = catalogPatterns.find(({ key }) => key === "metabolic_lipid_triad")!;
  const result = buildFindings(
    last,
    [first],
    [{ ...triad, matched: [] }],
    [{ ...later, linked: false, reportId: "later" }],
  );
  expect(result.findings.find(({ citedKeys }) => citedKeys.includes("hba1c"))).toMatchObject({
    kind: "risk",
    severity: "watch",
    settlement: { state: "settled" },
  });
  expect(result.doctorQuestions).toContain("How often should I retest my lipids and HbA1c?");
});

test("a later optimal result settles the watch warning after a withheld BMI", () => {
  const first = visit("2026-01-01", [marker("bmi", 24, "kg/m²", null, [18.5, 24.9])]);
  const last = visit("2026-03-01", [marker("bmi", 24, "kg/m²", "watch", [18.5, 22.9])]);
  const later = visit("2026-03-10", [marker("bmi", 22, "kg/m²", "optimal", [18.5, 22.9])]);
  const result = buildFindings(last, [first], [], [{ ...later, linked: false, reportId: "later" }]);
  expect(result.findings).toMatchObject([{ settlement: { state: "settled", reportId: "later" } }]);
  expect(result.doctorQuestions).toEqual([]);
});

test.each(["optimal", null] as const)(
  "a withheld repeat keeps the worsening eGFR warning past 12 findings from a %s baseline",
  (status) => {
    const egfr = (value: number, state: VisitMarker["status"]) =>
      marker("egfr", value, "mL/min/1.73m²", state, [90, null]);
    const first = visit("2026-01-01", [egfr(104, status)]);
    const current = visit("2026-06-01", [egfr(83, "watch")]);
    current.studies = Array.from({ length: 12 }, (_, index) => ({
      ...ultrasound,
      id: `scan-${index}`,
      impression: null,
      measurements: [{ key: "liver_length", value: 19, unit: "cm", status: "risk" as const }],
    }));
    const later = visit("2026-06-10", [{ ...egfr(104, null), derived: true }]);
    const result = buildFindings(
      current,
      [first],
      [],
      [{ ...later, reportId: "repeat", linked: false }],
    );
    expect(result.findings.filter(({ kind }) => kind === "study")).toHaveLength(12);
    const warning = result.findings.find(({ citedKeys }) => citedKeys.includes("egfr"));
    expect(warning).toMatchObject({
      kind: "change",
      severity: "watch",
      title: "Estimated GFR worsening: 104 mL/min/1.73m² in Jan 2026, 83 mL/min/1.73m² in Jun 2026",
    });
    expect(warning?.settlement).toBeUndefined();
  },
);

test.each([
  ["bmi", "Body mass index", "kg/m²", 24, 30, 24.9],
  ["estimated_average_glucose", "Estimated average glucose", "mg/dL", 114, 146, 114],
] as const)(
  "only a checked optimal repeat closes the %s change question",
  (key, name, unit, a, b, high) => {
    const first = visit("2026-01-01", [marker(key, a, unit, "optimal", [null, high])]);
    const current = visit("2026-06-01", [marker(key, b, unit, "risk", [null, high])]);
    const repeat = (status: VisitMarker["status"], derived = true) => ({
      ...visit("2026-06-10", [{ ...marker(key, a, unit, status, [null, high]), derived }]),
      linked: false,
      reportId: "repeat",
    });
    const question = `My ${name} went from ${a} ${unit} to ${b} ${unit}. What could explain this change?`;
    expect(buildFindings(current, [first], [], [repeat(null)]).doctorQuestions).toEqual([question]);
    expect(buildFindings(current, [first], [], [repeat("optimal")]).doctorQuestions).toEqual([]);
    const questions = Array.from({ length: maxDoctorQuestions }, (_, i) => `Question ${i + 1}?`);
    const patterns = [{ askDoctor: questions }] as PatternMatch[];
    const full = buildFindings(current, [first], patterns, [repeat(null)]);
    expect(full.doctorQuestions).toEqual(questions);
    const printed = buildFindings(current, [first], patterns, [repeat(null, false)]);
    expect(printed.doctorQuestions[0]).toBe(question);
  },
);

test("a withheld printed repeat keeps the original question ahead of pattern questions", () => {
  const glucose = (value: number, status: VisitMarker["status"]) =>
    marker("glucose_fasting", value, "mg/dL", status, [70, 99]);
  const first = visit("2026-01-01", [glucose(90, null)]);
  const current = visit("2026-06-01", [glucose(130, "risk")]);
  const later = visit("2026-06-10", [glucose(90, null)]);
  const questions = Array.from({ length: maxDoctorQuestions }, (_, i) => `Question ${i + 1}?`);
  const patterns = [{ askDoctor: questions }] as PatternMatch[];
  const result = buildFindings(current, [first], patterns, [
    { ...later, reportId: "repeat", linked: false },
  ]);
  expect(result.doctorQuestions).toEqual(buildFindings(current, [first], patterns).doctorQuestions);
  expect(result.doctorQuestions[0]).toContain("went from 90 mg/dL to 130 mg/dL");
});

test.each(["printed", "unchecked after calculation"])(
  "the eGFR question stays in the first six when the repeat is %s",
  (scenario) => {
    const egfr = (value: number, status: VisitMarker["status"]) =>
      marker("egfr", value, "mL/min/1.73m²", status, [90, null]);
    const first = visit("2026-01-01", [egfr(95, "optimal")]);
    const risks = markers
      .filter((entry) => entry.category === "lipids" && entry.unit !== "text")
      .slice(0, 6)
      .map((entry) => marker(entry.key, 200, entry.unit, "risk"));
    const current = visit("2026-06-01", [egfr(50, "risk"), ...risks]);
    const derived = scenario !== "printed";
    const later = [
      {
        ...visit("2026-06-10", [{ ...egfr(92, null), derived }]),
        reportId: "repeat",
        linked: false,
      },
    ];
    if (derived) {
      later.push({
        ...visit("2026-06-12", [marker("egfr", 93, "mL/min/1.73m²", null)]),
        reportId: "unchecked",
        linked: false,
      });
    }
    const result = buildFindings(current, [first], [], later);
    expect(result.doctorQuestions).toHaveLength(maxDoctorQuestions);
    expect(result.doctorQuestions[0]).toContain("My Estimated GFR went from 95");
  },
);

test("a shared report restores the extra watch title without a question", () => {
  const first = visit("2026-01-01", [marker("bmi", 24, "kg/m²", null, [18.5, 24.9])]);
  const current = visit("2026-06-01", [marker("bmi", 24, "kg/m²", "watch", [18.5, 22.9])]);
  const stored = buildFindings(current, [first], []).findings.map((draft) => ({
    ...draft,
    body: openFindingFallback,
  }));
  const shared = restoreStoredRepeats(current, stored, buildFindings(current, [], []));
  expect(shared.findings).toMatchObject([{ title: "Body mass index 24 kg/m² needs attention" }]);
  expect(shared.doctorQuestions).toEqual([]);
});

test("a scan link keeps the extra glucose watch on the report and its shared copy", () => {
  const glucose = (value: number, status: VisitMarker["status"]) =>
    marker("glucose_fasting", value, "mg/dL", status, [70, 99]);
  const first = visit("2026-01-01", [glucose(99, null)]);
  const current = visit("2026-06-01", [glucose(99.4, "watch")]);
  current.studies = [{ ...ultrasound, impression: "Fatty liver", measurements: [] }];
  const built = buildFindings(current, [first], []);
  const stored = built.findings.map((draft) => ({ ...draft, body: openFindingFallback }));
  const shared = restoreStoredRepeats(current, stored, buildFindings(current, [], []));
  for (const result of [built, shared]) {
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: "link" }));
    expect(result.findings).toContainEqual(
      expect.objectContaining({ kind: "risk", severity: "watch", citedKeys: ["glucose_fasting"] }),
    );
    expect(result.doctorQuestions).toContain(
      "My scan report mentions a fatty liver. What does it say, and do I need more tests?",
    );
  }
});

test("a change uses the intervening blood result and prints each unit", () => {
  const old = visit("2025-01-01", [marker("hemoglobin", 8, "g/dL", "risk", [13, 17])]);
  const middle = visit("2025-02-01", [marker("hemoglobin", 14, "gm%", "optimal", [13, 17])]);
  const fluid = visit("2025-03-01", [marker("hemoglobin", 1, "gm%", null)]);
  const last = visit("2025-04-01", [marker("hemoglobin", 12, "g/dL", "watch", [13, 17])]);
  const change = buildFindings(last, [fluid, middle, old], []).findings.find(
    (item) => item.kind === "change",
  );
  expect(change?.title).toMatch(/worsening.*14 gm%.*12 g\/dL/);
  expect(buildFindings(middle, [old], []).findings[0]?.title).toMatch(/8 g\/dL.*14 gm%/);
  expect(buildFindings(fluid, [old], []).findings).not.toContainEqual(
    expect.objectContaining({ kind: "change" }),
  );
});

test("an unchecked printed result blocks only improving changes across that visit", () => {
  const old = visit("2025-01-01", [marker("hemoglobin", 8, "g/dL", "risk", [13, 17])]);
  const missing = visit("2025-02-01", [marker("hemoglobin", 14, "gm%", null)]);
  const current = visit("2025-03-01", [marker("hemoglobin", 12, "g/dL", "watch", [13, 17])]);
  const changes = (earlier: Visit[]) =>
    buildFindings(current, earlier, []).findings.filter((item) => item.kind === "change");
  expect(changes([missing, old])).toEqual([]);
  expect(changes([old])).toMatchObject([{ direction: "improving" }]);
  const other = visit("2025-02-01", [marker("esr", 14, "mm/h", null)]);
  expect(changes([other, old])).toMatchObject([{ direction: "improving" }]);
});

test("lower blood hemoglobin after fluid in gm% has no improving finding", () => {
  const old = visit("2025-01-01", [marker("hemoglobin", 22, "g/dL", "risk", [13, 17])]);
  const fluid = visit("2025-02-01", [marker("hemoglobin", 21, "gm%", null)]);
  const blood = visit("2025-03-01", [marker("hemoglobin", 18, "gm%", "watch", [13, 17])]);
  for (const earlier of [[fluid], [fluid, old]]) {
    expect(buildFindings(blood, earlier, []).findings).not.toContainEqual(
      expect.objectContaining({ kind: "change", direction: "improving" }),
    );
  }
});

test("a held WBC can show worsening but cannot produce an improving change", () => {
  const before = visit("2026-01-01", [marker("wbc_count", 20, "10^3/µL", "risk", [4, 11])]);
  const changes = (value: number) => {
    const after = visit("2026-01-05", [marker("wbc_count", value, "10^3/µL", null, [4, 11])]);
    return buildFindings(after, [before], []).findings.filter(({ kind }) => kind === "change");
  };
  expect(changes(8)).toEqual([]);
  expect(changes(25)).toMatchObject([{ direction: "worsening" }]);
});
