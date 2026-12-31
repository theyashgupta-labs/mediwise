import { describe, expect, test } from "vitest";
import clear from "../fixtures/repeat-study-clear.json";
import empty from "../fixtures/repeat-study-empty.json";
import quotes from "../fixtures/repeat-study-quotes.json";
import scans from "../fixtures/repeat-study-scans.json";
import split from "../fixtures/repeat-study-split.json";
import fixture from "../fixtures/repeat-study.json";
import scanFalseAlarms from "../fixtures/scan-false-alarms.json";
import scanReports from "../fixtures/scan-reports.json";
import { buildEpisode } from "./episode.js";
import { alertHeadlineStart, buildFindings } from "./findings.js";
import { assessReport } from "./index.js";
import { alertKeys, alertLine, sentencesOf } from "./patterns/study-alerts.js";
import {
  cystGone,
  openQuestions,
  repeatGap,
  repeatsMarker,
  sameStudy,
  settleFinding,
  typicalGapDays,
} from "./sequence.js";
import type { LaterVisit, Visit, VisitStudy } from "./types.js";

const earlier = fixture.earlier as Visit;
const later = fixture.later as LaterVisit;
const [earlierStudy] = earlier.studies;
const [laterStudy] = later.studies;
const emptyStudy = { ...laterStudy!, ...empty.study };
const emptyVisit = laterWith({
  reportId: empty.reportId,
  date: empty.date,
  markers: [],
  studies: [emptyStudy],
});
const alert = { kind: "study_alert" as const, citedKeys: [], citedStudyIds: [earlierStudy!.id] };

test("a child's unchecked first neutrophil percentage keeps the earlier risk open", () => {
  const row = { rawName: "Neutrophils", unit: "%", labLow: 40, labHigh: 70 };
  const { whiteCells } = assessReport({
    profile: { ageYears: 8, sex: "male", ancestry: "unknown" },
    values: [
      { ...row, value: 55, labLow: 70, labHigh: 40 },
      { ...row, value: 60 },
    ],
  });
  const markers = Array.from(whiteCells.values(), (result) => ({
    markerKey: result.markerKey,
    value: typeof result.value === "number" ? result.value : null,
    valueText: null,
    unit: result.unit,
    status: result.status === "unknown" ? null : result.status,
    calibratedLow: result.calibrated?.optimalLow ?? null,
    calibratedHigh: result.calibrated?.optimalHigh ?? null,
  }));
  const before = {
    markerKey: "neutrophils_pct",
    value: 85,
    valueText: null,
    unit: "%",
    status: "risk" as const,
    calibratedLow: 40,
    calibratedHigh: 70,
  };
  const result = settleFinding(
    { kind: "risk", citedKeys: [before.markerKey], citedStudyIds: [] },
    { ...earlier, date: "2025-02-10", markers: [before] },
    [{ ...later, date: "2025-02-20", markers }],
  );
  expect(result).toBeUndefined();
});

test("a repeat lab QTc settles the question with the catalog name", () => {
  const row = {
    markerKey: "qtc_interval",
    unit: "ms",
    valueText: null,
    calibratedLow: null,
    calibratedHigh: 449,
  };
  const result = settleFinding(
    { kind: "risk", citedKeys: ["qtc_interval"], citedStudyIds: [] },
    { ...earlier, markers: [{ ...row, value: 520, status: "risk" }] },
    [{ ...later, date: "2025-02-20", markers: [{ ...row, value: 420, status: "optimal" }] }],
  );
  expect(result).toMatchObject({ subject: "QTc interval", state: "settled" });
  expect(openQuestions(["My QTc interval is 520 ms. Should we retest?"], [result!])).toEqual([]);
});

test("a settled derived marker keeps the stored Non-HDL cholesterol question", () => {
  const row = {
    markerKey: "non_hdl_cholesterol",
    unit: "mg/dL",
    valueText: null,
    calibratedLow: null,
    calibratedHigh: 130,
  };
  const result = settleFinding(
    { kind: "risk", citedKeys: [row.markerKey], citedStudyIds: [] },
    { ...earlier, markers: [{ ...row, value: 210, status: "risk" }] },
    [{ ...later, date: "2025-02-20", markers: [{ ...row, value: 110, status: "optimal" }] }],
  );
  expect(result).toMatchObject({ subject: row.markerKey, state: "settled" });
  const question = "What does my Non-HDL cholesterol result mean?";
  expect(openQuestions([question], [result!])).toEqual([question]);
});

describe("repeat hemoglobin findings", () => {
  const finding = { kind: "risk" as const, citedKeys: ["hemoglobin"], citedStudyIds: [] };
  const row = {
    markerKey: "hemoglobin",
    unit: "g/dL",
    value: 10,
    valueText: null,
    status: "risk" as const,
    calibratedLow: 13,
    calibratedHigh: 17,
  };
  const current: Visit = { date: "2026-01-01", labName: null, markers: [row], studies: [] };
  const normal: LaterVisit = {
    ...current,
    reportId: "b",
    date: "2026-01-10",
    linked: false,
    markers: [{ ...row, value: 14, status: "optimal" }],
  };
  const unchecked = { ...row, status: null, calibratedLow: null, calibratedHigh: null };
  const newer = { ...normal, reportId: "c", date: "2026-01-31", markers: [unchecked] };

  test("an unchecked number on day 30 keeps the finding open after an optimal repeat", () => {
    expect(settleFinding(finding, current, [normal, newer])).toBeUndefined();
  });

  test("an unchecked number after an optimal repeat on the same day keeps the finding open", () => {
    const sameDay = { ...newer, date: normal.date };
    expect(settleFinding(finding, current, [normal, sameDay])).toBeUndefined();
  });

  test("an optimal repeat alone settles the finding", () => {
    expect(settleFinding(finding, current, [normal])?.state).toBe("settled");
  });

  test("an unchecked number on day 31 leaves the finding settled", () => {
    const outside = { ...newer, date: "2026-02-01" };
    expect(settleFinding(finding, current, [normal, outside])?.state).toBe("settled");
  });

  test("an unchecked number after a risk repeat leaves the finding confirmed", () => {
    const risk = { ...normal, markers: [row] };
    expect(settleFinding(finding, current, [risk, newer])?.state).toBe("confirmed");
  });

  test("an unchecked text result after an optimal repeat leaves the finding settled", () => {
    const text = { ...newer, markers: [{ ...unchecked, value: null, valueText: "not reported" }] };
    expect(settleFinding(finding, current, [normal, text])?.state).toBe("settled");
  });
});

describe("openQuestions", () => {
  test.each([
    ["HDL cholesterol", "Non-HDL cholesterol"],
    ["LDL cholesterol", "VLDL cholesterol"],
  ])("settling %s keeps the question about %s", (subject, other) => {
    const keep = `What does my ${other} result mean?`;
    expect(openQuestions([keep, `What does my ${subject} result mean?`], [{ subject }])).toEqual([
      keep,
    ]);
  });

  test.each([
    ["Total cholesterol", "Total cholesterol to HDL ratio"],
    ["Transferrin", "Transferrin saturation"],
    ["Albumin", "Albumin to globulin ratio"],
    ["Urine albumin", "Urine albumin to creatinine ratio"],
  ])("settling %s keeps a question about %s alone", (subject, longer) => {
    const keep = `What does my ${longer} result mean?`;
    const close = `How do ${longer} and ${subject} relate?`;
    const other = "When should I repeat the test?";
    expect(openQuestions([keep, close, other], [{ subject }])).toEqual([other, keep]);
  });

  test("a recovered question cannot displace an open question at the display limit", () => {
    const recovered = "What does my Non-HDL cholesterol result mean?";
    const open = ["A?", "B?", "C?", "D?", "E?", "F?"];
    const questions = openQuestions([recovered, ...open], [{ subject: "HDL cholesterol" }]);
    expect(questions).toEqual([...open, recovered]);
  });

  test("a pattern question closes only when it names a settled marker separately", () => {
    const keep = "How do Non-HDL cholesterol and VLDL cholesterol relate?";
    const close = "How do Non-HDL cholesterol and HDL cholesterol relate?";
    expect(openQuestions([keep, close], [{ subject: "HDL cholesterol" }])).toEqual([keep]);
  });

  test("a scan question must quote the literal alert line", () => {
    const subject = "Mass (left) 2.5 cm.";
    const keep = 'My report says "Mass left 215 cm." What does this mean?';
    const close = `My report says "${subject}" What does this mean?`;
    expect(openQuestions([keep, close], [{ subject }])).toEqual([keep]);
  });
});

function laterWith(changes: Partial<LaterVisit>, impression?: string): LaterVisit {
  const studies = impression ? [{ ...laterStudy!, impression }] : later.studies;
  return { ...later, studies, ...changes };
}

describe("repeatsMarker", () => {
  test("in a weekly history only a recheck of a watch or risk value within 30 days is a repeat", () => {
    expect(repeatsMarker(7, "optimal", 7)).toBe(false);
    expect(repeatsMarker(7, "unknown", 7)).toBe(false);
    expect(repeatsMarker(7, "watch", 7)).toBe(true);
    expect(repeatsMarker(7, "risk", 7)).toBe(true);
    expect(repeatsMarker(31, "risk", 7)).toBe(false);
  });

  test("with a typical gap over 30 days or fewer than three dates, any value within 30 days is a repeat", () => {
    expect(repeatsMarker(15, "optimal", 31)).toBe(true);
    expect(repeatsMarker(15, "optimal", null)).toBe(true);
    expect(repeatsMarker(15, "optimal", 30)).toBe(false);
    expect(repeatsMarker(0, "risk", null)).toBe(false);
  });

  test("the typical gap is the median gap of the newest five report dates", () => {
    const weekly = [
      "2025-01-01",
      "2026-08-04",
      "2026-08-11",
      "2026-08-18",
      "2026-08-25",
      "2026-09-01",
    ];
    expect(typicalGapDays(weekly)).toBe(7);
    expect(typicalGapDays(["2026-08-04", "2026-08-11", "2026-08-11"])).toBeNull();
  });
});

describe("repeatGap", () => {
  test("a study of the same kind and region 42 days later is a repeat", () => {
    expect(repeatGap(earlier, later)).toBe(42);
  });

  test("a study 91 days later is not a repeat", () => {
    expect(repeatGap(earlier, laterWith({ date: "2025-05-12" }))).toBeUndefined();
  });

  test("a study 90 days earlier is a repeat, so an older report uploaded later still matches", () => {
    expect(repeatGap(earlier, laterWith({ date: "2024-11-12" }))).toBe(-90);
  });

  test("a study of another kind or another region is not a repeat", () => {
    const xray = { ...laterStudy!, kind: "xray" };
    const abdomen = { ...laterStudy!, bodyRegion: "Abdomen" };
    expect(repeatGap(earlier, { ...later, studies: [xray] })).toBeUndefined();
    expect(repeatGap(earlier, { ...later, studies: [abdomen] })).toBeUndefined();
  });

  test("a study with no printed region is not a repeat", () => {
    const studies = [{ ...earlierStudy!, bodyRegion: null }];
    expect(repeatGap({ ...earlier, studies }, later)).toBeUndefined();
  });
});

describe("a pelvis study printed differently from an earlier abdomen and pelvis study", () => {
  const before = split.earlier as Visit;
  const after = split.later as LaterVisit;
  const [breast, pelvis] = after.studies as [VisitStudy, VisitStudy];
  const pelvisAlert = { ...alert, citedStudyIds: [before.studies[0]!.id] };
  const only = (study: VisitStudy, changes: Partial<VisitStudy> = {}) => ({
    ...after,
    studies: [{ ...study, ...changes }],
  });

  test("the TVS pelvis study 10 days later repeats the abdomen and pelvis study", () => {
    expect(repeatGap(before, after)).toBe(10);
    expect(repeatGap(after, before)).toBe(-10);
  });

  test("the modality matches when one study prints USG and the other has the kind ultrasound", () => {
    expect(repeatGap(before, only(pelvis, { kind: "other" }))).toBe(10);
  });

  test("a breast study does not repeat a pelvis study", () => {
    expect(repeatGap(before, only(breast))).toBeUndefined();
  });

  test("a pelvis study of another modality does not repeat it", () => {
    expect(
      repeatGap(before, only(pelvis, { kind: "ct", bodyRegion: "CT pelvis" })),
    ).toBeUndefined();
  });

  test("a pelvis study 100 days later does not repeat it", () => {
    expect(repeatGap(before, only(pelvis, { performedAt: "2025-05-12" }))).toBeUndefined();
  });

  test("the pelvis study settles the alert with its own date and lab, not the breast study", () => {
    expect(settleFinding(pelvisAlert, before, [after])).toMatchObject({
      state: "settled",
      date: "2025-02-11",
      earlierDate: "2025-02-01",
      labName: "Hillside Scan Centre",
      later: "No adnexal mass is seen.",
    });
  });

  test("a study with its own lab names that lab on both lines, and a study whose file prints none names no lab", () => {
    const own = { ...after, studies: [breast, { ...pelvis, labName: "Riverside Scans" }] };
    const first = { ...before, studies: [{ ...before.studies[0]!, labName: "Lakeview Imaging" }] };
    expect(settleFinding(pelvisAlert, first, [own])).toMatchObject({
      earlierLabName: "Lakeview Imaging",
      labName: "Riverside Scans",
    });
    const unprinted = { ...after, studies: [breast, { ...pelvis, labName: null }] };
    expect(settleFinding(pelvisAlert, before, [unprinted])).toMatchObject({ labName: null });
  });
});

function mainSettles(study: VisitStudy, visits: LaterVisit[]) {
  const keys = alertKeys([study.result, study.impression]);
  let settled = false;
  for (const visit of visits) {
    if (!visit.linked) continue;
    const kind = visit.studies.filter((other) => other.kind === study.kind);
    const match =
      visit.studies.find((other) => sameStudy(study, other)) ??
      (kind.length === 1 ? kind[0] : undefined);
    if (!match || !sentencesOf([match.impression, match.result]).length) continue;
    const found = alertKeys([match.result, match.impression]);
    if (!found.size) settled = true;
    else if ([...keys].some((key) => found.has(key))) settled = false;
  }
  return settled;
}

function fixtureStudies(value: unknown): VisitStudy[] {
  if (!value || typeof value !== "object") return [];
  if (
    "impression" in value ||
    "result" in value ||
    "bodyRegion" in value ||
    "performedAt" in value
  ) {
    return [{ ...laterStudy!, ...(value as Partial<VisitStudy>) }];
  }
  return Object.values(value).flatMap(fixtureStudies);
}

test("no pair of fixture studies settles an alert that the original report rule leaves open", () => {
  const files = import.meta.glob(["../fixtures/**/*.json"], {
    eager: true,
    query: "?raw",
    import: "default",
  });
  const studies = Object.values(files).flatMap((file) => fixtureStudies(JSON.parse(file)));
  let cases = 0;
  let settlements = 0;
  for (const study of studies) {
    if (!alertLine([study.result, study.impression])) continue;
    const current = { ...earlier, studies: [study] };
    const finding = { ...alert, citedStudyIds: [study.id] };
    for (const first of studies) {
      for (const second of studies) {
        const together = laterWith({ studies: [first, second] });
        const a = laterWith({ studies: [first] });
        const b = laterWith({ reportId: "b", date: "2025-04-02", studies: [second] });
        for (const visits of [[together], [a, b]]) {
          cases++;
          const settled = mainSettles(study, visits);
          if (settled) settlements++;
          if (settleFinding(finding, current, visits)?.state === "settled" && !settled) {
            throw new Error(JSON.stringify({ study, visits }));
          }
        }
      }
    }
  }
  expect(cases).toBeGreaterThan(0);
  expect(settlements).toBeGreaterThan(0);
});

describe("a cyst size in words or with the unit in full in a first report", () => {
  test.each([
    "Right renal cyst of four cm.",
    "Right renal cyst of 4 centimetres.",
    "Right renal cyst of 40 millimeters.",
    "Right renal cyst of 4 cms.",
    "Right renal cyst of three cm.",
    "Right renal cyst of thirty five mm.",
    "Right renal cyst, Forty-Five mm.",
    "Right renal cyst of one hundred mm.",
    "Right renal cyst, four and a half centimetres.",
    "Right renal cyst, three and a half cm.",
    "Right renal cyst measuring four X five cm.",
    "Right renal cyst, four by two centimeters.",
    "A four-centimetre cyst in right kidney.",
    "Right renal cyst of three point two cm.",
    "Right renal cyst, three and half cm.",
    "Right renal cyst of a hundred mm.",
    "Right renal cyst of one hundred and twenty mm.",
    "Right renal cyst of one hundred twenty mm.",
    "Right renal cyst of two hundred mm.",
    "Right renal cyst of hundred mm.",
    "Right renal cyst of four point zero cm.",
    "Right renal cyst of three point zero cm.",
    "Right renal cyst of four and one half cm.",
    "Right renal cyst of four and one-half centimeters.",
    "Right renal cyst of three and a quarter cm.",
    "Right renal cyst of four (4) cm.",
    "Right renal cyst of four (4) centimetres.",
    "Right renal cyst of four-by-two cm.",
    "Right renal cyst of four into two cm.",
    "Right renal cyst of thirty\u2011five mm.",
    "Right renal cyst of thirty\u2013five mm.",
    "Right renal cyst at its widest point four cm.",
    "Right renal cyst measures at its widest point 4 centimetres.",
    "Right renal cyst of three and three quarters cm.",
    "Right renal cyst of three & a half cm.",
    "Right renal cyst of four-point-zero cm.",
    "Right renal cyst of four point five (4.5) cm.",
    "Right renal cyst of four (4.0) cm.",
    "Right renal cyst of four(4) cm.",
    "Right renal cyst of four x five (4 x 5) cm.",
    "Right renal cyst of one hundred-twenty mm.",
    "Right renal cyst of four cross two cm.",
    "Right renal cyst of three and three quarter cm.",
    "Right renal cyst of three point o one cm.",
  ])("raises the alert for %j", (line) => {
    expect(alertLine([line])).toBe(line);
  });

  test.each([
    "Right renal cyst of two cm.",
    "Right renal cyst of 2 centimetres.",
    "Right renal cyst of twenty five mm.",
    "Right renal cyst of four mm.",
    "Right renal cyst, two and a half centimetres.",
    "Right renal cyst of half a cm.",
    "No renal cyst of four cm.",
    "Right renal cyst, two point five cm.",
    "Right renal cyst of zero point five cm.",
    "Right renal cyst of point five cm.",
    "Right renal cyst of two point two five cm.",
    "Right renal cyst of two point seven five cm.",
    "Right renal cyst of two and a quarter cm.",
    "Right renal cyst of two-point-five cm.",
    "Right renal cyst of zero-point-five cm.",
    "Right renal cyst of two point oh five cm.",
    "Right renal cyst of two point twenty five cm.",
    "Right renal cyst of zero point twenty five cm.",
    "Right renal cyst of two point twelve cm.",
    "Right renal cyst of about point five cm.",
    "Right renal cyst, point five cm.",
    "Right renal cyst of size point five cm.",
    "Right renal cyst of two point o five cm.",
  ])("raises no alert for %j", (line) => {
    expect(alertLine([line])).toBeUndefined();
  });

  test("a line that needs no word reading is quoted before a size in words", () => {
    const mass = "Suspicious mass in liver.";
    expect(alertLine([`Right renal cyst of four cm. ${mass}`])).toBe(mass);
  });

  test("a later report that repeats a mass keeps the mass as the earlier quote", () => {
    const mass = "Mass in right kidney.";
    const report = (size: string) => ({
      ...earlier.studies[0]!,
      result: null,
      impression: `Right renal cyst of ${size}. ${mass}`,
    });
    const current = { ...earlier, studies: [report("four cm")] };
    const visit = laterWith({ studies: [report("4 cm")] });
    const finding = { ...alert, citedStudyIds: [current.studies[0]!.id] };
    expect(settleFinding(finding, current, [visit])).toMatchObject({
      state: "confirmed",
      subject: mass,
      earlier: mass,
    });
  });

  function twoReports(first: string, second: string, region = earlier.studies[0]!.bodyRegion) {
    const base = { ...earlier.studies[0]!, bodyRegion: region, result: null };
    const report = (impression: string) => ({ ...base, impression });
    const current = { ...earlier, studies: [report(first)] };
    const finding = { ...alert, citedStudyIds: [current.studies[0]!.id] };
    return settleFinding(finding, current, [laterWith({ studies: [report(second)] })]);
  }

  const goneThenReason = "Left ovarian mass is no longer seen.\ndue to bowel gas.";

  const gone = "Left ovarian mass is no longer seen.";

  test.each([
    goneThenReason,
    `${goneThenReason}\nRight renal cyst of four cm.`,
    `${gone}\non the right, a four cm renal cyst is seen.`,
    `${gone}\nas before, right renal cyst of four cm.`,
    `${gone}\nright renal cyst of 4 centimetres.`,
  ])("a normal scan does not settle %j", (first) => {
    expect(twoReports(first, "Normal study.")?.state).not.toBe("settled");
  });

  test("a size in words between two masses does not take the earlier quote", () => {
    const [left, right] = ["Mass in left kidney.", "Mass in right kidney."];
    const result = twoReports(
      `${left} Right renal cyst of four cm. ${right}`,
      `Right renal cyst of 4 cm. ${right}`,
      "Right kidney",
    );
    expect(result).toMatchObject({ state: "confirmed", subject: left, earlier: right });
  });

  const range = "Left ovarian cyst reduced from 4 to 2 cm.";
  const right = "Right ovarian cyst of 4 cm.";
  const written = "Right ovarian cyst of four cm.";
  const repeat = "Right ovarian cyst of 5 cm.";
  const mass = "Solid mass in the right ovary.";
  const mixed = `${mass} ${range}`;
  const scan = (impression: string, bodyRegion = "Pelvis", findings = "") => ({
    ...laterStudy!,
    impression,
    bodyRegion,
    findings,
  });
  const firstRepeat = {
    reportId: later.reportId,
    date: later.date,
    earlierDate: earlier.date,
    earlierLabName: earlier.labName,
    labName: later.labName,
  };
  const settledMass = {
    ...firstRepeat,
    state: "settled",
    earlier: mass,
    subject: mass,
    alertKeys: ["mass"],
  };

  test.each([
    ...[range, "Cyst of four to two cm.", "Cyst of 4 or 2 cm.", "Cyst of four or two cm."].map(
      (line) => ({ report: line, line, scans: [scan(right)] }),
    ),
    { report: `${range} ${written}`, line: written, scans: [] },
    { report: `${range} ${mass}`, line: mass, scans: [] },
    {
      report: "Mass in the liver. Left renal cyst reduced from 4 to 2 cm.",
      region: "Right kidney",
      line: "Mass in the liver.",
      scans: [
        scan("Normal study.", "Abdomen and both kidneys"),
        scan("", "Right kidney", "6 mm calculus is seen."),
      ],
      expected: undefined,
    },
    {
      report: right,
      line: right,
      scans: [scan(repeat), scan("Right ovarian cyst reduced from 4 to 2 cm.")],
      expected: {
        ...firstRepeat,
        state: "confirmed",
        earlier: right,
        later: repeat,
        subject: right,
        alertKeys: ["cyst"],
      },
    },
    {
      report: mixed,
      line: mass,
      scans: [scan("No cyst is seen. No mass is seen. Normal study.")],
      expected: { ...settledMass, later: "No mass is seen." },
    },
    {
      report: mixed,
      line: mass,
      scans: [scan("No ovarian mass is seen.")],
      expected: { ...settledMass, later: "No ovarian mass is seen." },
    },
  ])("a range preserves the alert quote and settlement for $report (case $#)", (row) => {
    const bodyRegion = "region" in row ? (row.region ?? "Pelvis") : "Pelvis";
    const study = { ...earlierStudy!, impression: row.report, bodyRegion };
    const current = { ...earlier, studies: [study] };
    const { findings } = buildFindings(current, [], []);
    const finding = findings.find(({ kind }) => kind === "study_alert");
    expect(finding?.facts[0]).toBe(`The ultrasound report prints this line: ${row.line}`);
    const episode = buildEpisode([{ ...current, reportId: "first" }]);
    expect(episode.outstanding.studies[0]?.line).toBe(row.line);
    const visits = row.scans.map((match, index) =>
      laterWith({
        studies: [match],
        date: index ? "2025-04-01" : later.date,
        reportId: index ? "last" : later.reportId,
      }),
    );
    const expected = "expected" in row ? row.expected : undefined;
    expect(settleFinding(alert, current, visits)).toEqual(expected);
  });

  test.each(["4 cm", "four cm", "4 to 2 cm"])("a clear study suppresses a cyst of %s", (size) => {
    const line = `Right renal cyst of ${size} is no longer seen.`;
    const study = { ...earlierStudy!, result: null, impression: line };
    expect(cystGone(study)).toBe(true);
  });

  test("a later normal study still settles a stored alert for a resolved cyst", () => {
    const result = twoReports("The cyst of 4 cm is no longer seen.", "Normal study.");
    expect(result?.state).toBe("settled");
  });

  test("a gone cyst can appear in findings but a normal study alone is insufficient", () => {
    const study = { ...earlierStudy!, impression: "Normal study.", result: null };
    expect(cystGone(study)).toBe(false);
    expect(cystGone({ ...study, findings: "The cyst of 4 cm has resolved." })).toBe(true);
  });

  test.each(["The cyst of 4 cm is no longer seen.", "cyst of four cm has resolved"])(
    "%j neither confirms nor settles an earlier alert",
    (line) => {
      expect(twoReports("4 cm cyst.", line)).toBeUndefined();
    },
  );

  test("a second cyst in either section preserves the earlier and later alerts", () => {
    const result = "The cyst of 4 cm is no longer seen.";
    const other = "A second cyst remains.";
    for (const detail of [{ impression: other }, { findings: other }]) {
      const study = { ...earlierStudy!, result, impression: null, ...detail };
      const current = { ...earlier, studies: [study] };
      const visit = laterWith({ studies: [study] });
      expect(settleFinding(alert, current, [visit])).toMatchObject({
        state: "confirmed",
        earlier: result,
        later: result,
      });
    }
  });

  test("a sized resolution after a normal scan cannot leave a new settlement", () => {
    const study = { ...earlierStudy!, impression: "4 cm cyst." };
    const current = { ...earlier, studies: [study] };
    const normal = laterWith({
      date: "2025-03-01",
      studies: [{ ...study, impression: "Normal." }],
    });
    const impression = "The cyst of 4 cm has resolved.";
    const repeat = laterWith({ studies: [{ ...study, impression }] });
    expect(settleFinding(alert, current, [normal])?.state).toBe("settled");
    expect(settleFinding(alert, current, [normal, repeat])).toBeUndefined();
  });

  test.each(["four ", "four and a half ", "four-", "4 by ", "1".repeat(50) + " "])(
    "20,000 characters repeating %j take under 2000 ms",
    (shape) => {
      const line = "cyst " + "".padEnd(20_000, shape);
      const start = Date.now();
      alertLine([line]);
      expect(Date.now() - start).toBeLessThan(2000);
    },
  );

  test("the report gets a study alert finding", () => {
    const study = { ...earlier.studies[0]!, result: null, impression: "Renal cyst of four cm." };
    const { findings } = buildFindings({ ...earlier, studies: [study] }, [], []);
    expect(findings[0]).toMatchObject({ kind: "study_alert" });
  });
});

describe("linked scans", () => {
  test("a new finding after a resolved finding starts its own alert line", () => {
    const calculus = "6 mm calculus in left kidney";
    expect(alertLine([`Left renal cyst is no longer seen\n${calculus}`])).toBe(calculus);
  });

  test.each(["due to", "because", "secondary to", "owing to"])(
    "a limitation starting with %s keeps the finding positive",
    (reason) => {
      const line = "Left ovarian mass is no longer seen";
      expect(alertLine([`${line}\n${reason} bowel gas.`])).toBe(`${line} ${reason} bowel gas.`);
    },
  );

  test.each(["Separately from the uterus.", "Partially.", "As before.", "On review.", "only."])(
    "a resolution followed by %s retains both original lines",
    (next) => {
      const line = "Left ovarian mass is no longer seen";
      expect(sentencesOf([`${line}\n${next}`])).toEqual([line, `${line} ${next}`, next]);
    },
  );

  test("an unrelated line or a new finding remains separate", () => {
    const text = "Left ovary is not seen\ndue to a large pelvic mass.";
    expect(sentencesOf([text])).toEqual(text.split("\n"));
    expect(alertLine([text])).toBe("due to a large pelvic mass.");
    const separate = "The mass has resolved\nNew nodule.";
    expect(sentencesOf([separate])).toEqual(separate.split("\n"));
  });

  test("normalising an abbreviation cannot hide a separate positive sentence", () => {
    const study = { ...laterStudy!, impression: "Normal study." };
    const read = (findings: string) =>
      settleFinding(alert, earlier, [laterWith({ studies: [{ ...study, findings }] })]);
    expect(read("No hydronephrosis on Rt.")?.state).toBe("settled");
    expect(read("No hydronephrosis on Rt. New nodule.")).toBeUndefined();
  });

  test("joined lines cannot create an unsized alert rule", () => {
    const study = { ...laterStudy!, impression: "Normal study.", findings: "ST\nelevation" };
    expect(settleFinding(alert, earlier, [laterWith({ studies: [study] })])?.state).toBe("settled");
  });

  function repeatedFindings(shape: string, length: number) {
    return shape.repeat(Math.floor(length / shape.length)).padEnd(length);
  }

  const kidneyAlert = { bodyRegion: "Right kidney", impression: "Right renal calculus." };

  function sideStudies(region: string, findings: string, earlierScan = kidneyAlert) {
    const { bodyRegion } = earlierScan;
    const studies = [{ ...earlierStudy!, ...earlierScan }];
    const right = { ...laterStudy!, bodyRegion, impression: "Normal study." };
    const match = { ...right, bodyRegion: region, findings };
    const visit = laterWith({
      studies: region === bodyRegion ? [match] : [right, { ...match, id: "left" }],
    });
    return { current: { ...earlier, studies }, visit };
  }

  function kidneyStudies(region: string, findings: string) {
    return sideStudies(region, findings, kidneyAlert);
  }

  function afterNormalScan(field: "findings" | "impression" | "result", text: string) {
    const { current, visit } = kidneyStudies("Right kidney", "");
    const study = { ...visit.studies[0]!, id: "follow-up", findings: null, impression: null };
    const followUp = laterWith({
      date: "2025-04-02",
      reportId: "follow-up",
      studies: [{ ...study, [field]: text }],
    });
    return { current, visits: [visit, followUp] };
  }

  test.each([
    "Right renal cyst of four cm.",
    "Right renal cyst.\nIt measures four\ncm.",
    "Right renal cyst measuring four X five cm.",
    "Right renal cyst, four and a half centimetres.",
    "Right renal cyst, Forty-Five mm.",
    "Right renal cyst, three by four centimeters.",
  ])("a cyst size written in words keeps the alert open for %j", (findings) => {
    const { current, visit } = kidneyStudies("Right kidney", findings);
    expect(settleFinding(alert, current, [visit])?.state).not.toBe("settled");
  });

  describe.each(["impression", "result"] as const)("a later %s", (field) => {
    test.each(["Right renal cyst of four cm.", "Right renal cyst, four X five cm."])(
      "the alert stays open after a normal scan followed by %j",
      (text) => {
        const { current, visits } = afterNormalScan(field, text);
        expect(settleFinding(alert, current, visits)?.state).not.toBe("settled");
      },
    );
  });

  describe.each(["Right kidney", "Left kidney"])("a scan of the %s", (region) => {
    const side = region === "Left kidney" ? "left" : "right";
    test.each([
      `Measuring 45 mm\nin\nits\nlargest\naxis\nis a ${side} renal cyst.`,
      `A 45 mm\nwell defined\nanechoic\nthin walled\nunilocular\ncyst in ${side} kidney.`,
      `4.5 X 4 cm\nwell defined\nanechoic\nthin walled\nunilocular\ncyst in ${side} kidney.`,
      `Four cm\nwell defined\nanechoic\nthin walled\nunilocular\ncyst in ${side} kidney.`,
    ])("a size several lines before the cyst keeps the alert open for %j", (findings) => {
      const { current, visit } = kidneyStudies(region, findings);
      expect(settleFinding(alert, current, [visit])?.state).not.toBe("settled");
    });
  });

  test.each([
    "Right renal cyst.\nNo free fluid.\nIt measures 45 mm.",
    "Right renal cyst.\nNo lymphadenopathy.\nSize 45 mm.",
    "Right renal cyst.\nLiver is normal.\nDiameter 45 mm.",
    "Right renal cyst.\nLeft kidney is normal.\nDiameter 45 mm.",
    "Right renal cyst.\nNo cyst in left kidney.\nDiameter 45 mm.",
    "Right renal cyst.\nNo hydronephrosis.\nDiameter 4.5 X 4 cm.",
    "Right ovarian cyst.\nNo free fluid.\nRight ovary measures 45 x 40 mm.",
    "Right renal cyst.\nNo free fluid.\nIt measures 45 X\n40 mm.",
    "Right ovarian cyst.\nNo free fluid.\nRight ovary measures\n45 X 40 mm.",
  ])("an unrelated clear statement leaves the cyst measurement in scope for %j", (findings) => {
    const { current, visit } = kidneyStudies("Right kidney", findings);
    expect(settleFinding(alert, current, [visit])?.state).not.toBe("settled");
  });

  test.each([
    "Two cysts in right kidney, 12 mm.",
    "One cyst in right kidney, 12 mm.",
    "Liver is enlarged.\nSmall cyst 12 mm in right kidney.",
    "Right renal cyst 12 mm.\nNo free fluid.",
    "Right renal cyst 12 mm.\nNo free fluid.\nUterus measures 80 x 40 mm.",
    "Right renal cyst 12 mm.\nNo hydronephrosis.\nLiver measures 14 cm.",
    "Right renal cyst 12 mm.\nRight kidney is normal.\nDiameter 45 mm.",
    "No renal cyst.\nGrade 1 fatty liver.",
    "No calculus or cyst in right kidney.\nRight kidney measures 100 x 45 mm.",
    "Right renal cyst 12 mm.\nNo cyst in left kidney.\nUterus measures 80 mm.",
  ])("a normal scan settles the alert with small or absent cysts in %j", (findings) => {
    const { current, visit } = kidneyStudies("Right kidney", findings);
    expect(settleFinding(alert, current, [visit])?.state).toBe("settled");
  });

  test.each([
    "Right renal cyst 12 mm.\nUterus measures 80 x 40 mm.",
    "12 mm cyst in right kidney.\nLiver measures 14 cm.",
    "Right renal cyst 12 mm.\nSpleen measures 95 mm.",
    "Right renal cyst 12 mm.\nProstate measures 40 x 35 x 30 mm.",
    "Cyst in right ovary 12 mm.\nRight kidney measures 100 x 45 mm.",
    "Right renal cyst 12 mm.\nAnother is seen in the liver.\nLiver measures 45 mm.",
    "Right renal cyst.\nUterus measures 80 mm.",
    "Right renal cyst 12 mm.\nUterus measures 80 mm.\nIt measures 45 mm.",
    "Right ovarian cyst 12 mm.\nRight ovary measures 45 x 40 mm.",
    "Liver cyst 12 mm.\nLiver measures 45 mm.",
    "Right renal cyst 12 mm.\nRight kidney measures 45 mm.",
    "Cyst 12 mm.\nUterus measures 80 mm.",
    "Right renal cyst 12 mm.\nUterus measures 80 mm with a 45 mm cyst.",
    "Right renal cyst 12 mm\nUterus measures 80 mm.",
    "Right renal cyst 45 mm.\nUterus measures 80 mm.",
    "Right renal cyst 12 mm.\nLiver measures 45 mm.\nHepatic cyst.",
    "Right renal cyst 12 mm.\nA cyst is seen in the\nliver.\nLiver measures 45 mm.",
    "Right renal cyst 12 mm and cyst in\nliver.\nLiver measures 45 mm.",
    "Right renal cyst 12 mm.\nMyometrial cyst.\nUterus measures 45 mm.",
    "Right renal cyst.\nCommon bile duct 5 mm.\nUterus measures 80 x 40 mm.",
    "Right renal cyst 12 mm.\nLeft renal cyst.\nUterus measures 80 mm.",
    "Abdominal cyst 12 mm.\nLiver measures 45 mm.",
    "Cyst in liver 12 mm.\nNo free fluid.\nRight renal cyst 12 mm.\nLiver measures 45 mm.",
    "Right renal cyst 12 mm.\nLiver measures 45 mm.\nNo free fluid.\nHepatic cyst.",
    "Right renal cyst 12 mm.\nNo calculus\nCyst noted.\nLiver measures 45 mm.",
    "Right renal cyst 12 mm.\nNo hydronephrosis\nLeft renal cyst.\nUterus measures 80 mm.",
    "Right renal cyst 12 mm and a myometrial cyst.\nUterus measures 45 mm.",
    "Right renal cyst\nCommon bile duct 5 mm.\nUterus measures 80 x 40 mm.",
    "Right renal cyst, common bile duct 5 mm.\nUterus measures 80 x 40 mm.",
    "Right renal cyst 12 mm.\nPolycystic liver.\nLiver measures 45 mm.",
  ])("the alert stays open when an organ measurement follows a cyst in %j", (findings) => {
    const { current, visit } = kidneyStudies("Right kidney", findings);
    expect(settleFinding(alert, current, [visit])?.state).not.toBe("settled");
  });

  const cystAlert = { ...kidneyAlert, impression: "Right renal cyst 45 mm." };

  function kidneySettlement(findings: string, earlierScan = kidneyAlert) {
    const { current, visit } = sideStudies("Right kidney", findings, earlierScan);
    return settleFinding(alert, current, [visit]);
  }

  test.each(scanReports)("the right renal cyst alert stays $expected for $findings", (report) => {
    expect(kidneySettlement(report.findings, cystAlert)?.state ?? "open").toBe(report.expected);
  });

  test.each([
    { size: 30, expected: "open" },
    { size: 29, expected: "settled" },
  ])("the right renal cyst alert is $expected for a $size mm haematoma", ({ size, expected }) => {
    const text = `The ${size} mm haematoma remains in the right kidney.`;
    expect(kidneySettlement(text, cystAlert)?.state ?? "open").toBe(expected);
  });

  const additionalSizedReports = [
    "No hydronephrosis but the right renal cortex is compressed. It measures\n45 mm.",
    ...["haematoma", "hematoma"].flatMap((noun) => [
      `The 8 mm ${noun} has nearly resolved but ` +
        `the 45 mm right renal ${noun} has only\npartially resolved.`,
      ...["remains", "persists", "is still seen", "remains visible"].map(
        (verb) => `The 45 mm ${noun} ${verb}\nin the right kidney.`,
      ),
      `The ${noun} in the right kidney still measures\n45 mm.`,
      `The ${noun} still measures 45 mm\nin the right kidney.`,
      `The right renal ${noun} still measures\n45 mm.`,
    ]),
  ];

  test.each(additionalSizedReports.flatMap((text) => [text.replace("\n", " "), text]))(
    "a large finding keeps the right renal cyst alert open for %j",
    (text) => {
      expect(kidneySettlement(text, cystAlert)).toBeUndefined();
      expect(kidneySettlement(text.replace("45 mm", "8 mm"), cystAlert)?.state).toBe("settled");
      expect(kidneySettlement(text.replace("right", "left"), cystAlert)?.state).toBe("settled");
    },
  );

  test.each([" ", "\n"])(
    "current structure loss keeps the right renal cyst alert open with %j",
    (gap) => {
      const text = `The right kidney shows a loss of its normal${gap}structure.`;
      expect(kidneySettlement(text, cystAlert)).toBeUndefined();
      expect(kidneySettlement(text.replace("right", "left"), cystAlert)?.state).toBe("settled");
    },
  );

  test.each(
    [
      "The right kidney shows no loss of its normal\nstructure.",
      "The right kidney shows no evidence of\nloss of its normal structure.",
      "No evidence of\nloss of its normal structure in the right kidney.",
      "The right kidney previously showed a loss of its normal\nstructure.",
      "History of a loss of its normal structure\nin the right kidney.",
      ...["haematoma", "hematoma"].flatMap((noun) => [
        `The 45 mm ${noun} was previously seen\nin the right kidney.`,
        `History of a 45 mm ${noun}\nin the right kidney.`,
      ]),
    ].flatMap((text) => [text.replace("\n", " "), text]),
  )("negated or historical findings allow the right renal cyst alert to settle for %j", (text) => {
    expect(kidneySettlement(text, cystAlert)?.state).toBe("settled");
  });

  test.each([
    "The 8 mm haematoma has nearly resolved on the left and\n" +
      "the 45 mm right renal haematoma has only partially resolved.",
    "The right renal haematoma has partially resolved but the right renal cortex is compressed " +
      "by it. It measures 45 mm.",
    "No loss of normal structure in either kidney; the right renal haematoma still measures 45 mm.",
    "The right renal haematoma has nearly resolved and now measures 8 mm, previously 45 mm; " +
      "its length is still 40 mm.",
  ])("an existing finding keeps the right renal cyst alert open for %j", (text) => {
    expect(kidneySettlement(text, cystAlert)).toBeUndefined();
  });

  test.each([
    "No collection with a 45 mm mass.",
    "No collection with a 45 mm right renal mass.",
    "No collection with a mass measuring\n45 mm.",
    ...["collection", "lesion", "SOL", "anechoic structure", "haematoma"].map(
      (noun) => `No collection with a 45 mm ${noun}.`,
    ),
    "No 8 mm collection with a mass measuring forty-five millimetres.",
    "No 8 mm collection and 45 mm mass.",
    "No 8 mm left renal collection with a 45 mm mass.",
    "No 8 mm collection with a 30 mm mass.",
    "No 8 mm collection with a 3 cm mass.",
    "The right kidney shows loss of\nnormal structure.",
    "There is a loss of\nnormal structure in the right kidney.",
    "The right kidney has lost\nnormal structure.",
    ...[
      "has only partially resolved",
      "has only\npartially resolved",
      "is still seen",
      "is still present",
    ].map(
      (status) =>
        `The 8 mm haematoma has nearly resolved and the 45 mm right renal haematoma ${status}.`,
    ),
  ])("a mixed statement or wrapped loss keeps the right renal cyst alert open for %j", (text) => {
    expect(kidneySettlement(text, cystAlert)).toBeUndefined();
  });

  test.each([
    "No 8 mm collection and a 45 mm mass.",
    "No 8 mm collection, a 45 mm mass.",
    "No collection with a\n45 mm mass.",
    "The right kidney shows a loss of normal\nstructure.",
    "The 8 mm haematoma has nearly resolved but " +
      "the 45 mm right renal haematoma has only partially resolved.",
  ])("control: the right renal cyst alert stays open for %j", (text) => {
    expect(kidneySettlement(text, cystAlert)).toBeUndefined();
  });

  test.each([
    "No 8 mm collection with a 29 mm mass.",
    "No 8 mm right renal collection with a 45 mm left renal mass.",
    "Left kidney shows no collection with a 45 mm mass.",
    "No 45 mm mass.",
    "No mass measuring 45 mm.",
    "No 8 mm collection with no 45 mm mass.",
    "No 8 mm collection with no mass measuring 45 mm.",
    "No 8 mm collection with right kidney length of 98 mm.",
    "No 8 mm collection with liver span of 120 mm.",
    "No 8 mm collection with a mass measuring 8 mm, previously 45 mm.",
    "No 8 mm collection with a mass measuring 45 mm previously.",
    "The left kidney shows loss of\nnormal structure.",
    "The 8 mm right renal haematoma has nearly resolved and " +
      "the 45 mm left renal haematoma is still present.",
  ])("control: the right renal cyst alert settles for %j", (text) => {
    expect(kidneySettlement(text, cystAlert)?.state).toBe("settled");
  });

  test.each([
    ...["visualised", "visualized"].map(
      (status) => `No hydronephrosis and the 45 mm right renal mass is no longer ${status}.`,
    ),
    "Liver shows no biliary dilatation with a 45 mm hepatic lesion.",
    "No hydronephrosis with a 45 mm right ovarian mass.",
    "No hydronephrosis with a 45 mm mass in the liver.",
    "No hydronephrosis with a mass in the liver measuring 45 mm.",
    ...["or", "nor"].map((join) => `No mass, collection, ${join} haematoma measuring 45 mm.`),
    ...["new", "large", "persistent", "residual", "enlarging"].map(
      (word) => `No collection with a ${word} 29 mm right renal mass.`,
    ),
    "The 8 mm haematoma has nearly resolved and the 29 mm haematoma is still present.",
    "The 8 mm haematoma has nearly resolved and the 45 mm hepatic haematoma is still present.",
    "The 8 mm haematoma has nearly resolved and the 45 mm haematoma is still present in the liver.",
    "The 8 mm haematoma has nearly resolved and " +
      "the 45 mm haematoma is still present in the left kidney.",
  ])("control: the right renal cyst alert settles for the mixed report %j", (text) => {
    expect(kidneySettlement(text, cystAlert)?.state).toBe("settled");
  });

  test.each([
    ...["visualised", "visualized"].map(
      (status) => `No hydronephrosis and the 45 mm right renal mass is still ${status}.`,
    ),
    "Liver shows no biliary dilatation with a 45 mm right renal lesion.",
    "Liver shows no lesion with a 45 mm mass.",
    "No hydronephrosis with a 45 mm right renal mass.",
    "No hydronephrosis with a 45 mm mass in the right kidney.",
    "No hydronephrosis with a 45 mm upper abdominal mass in the right kidney.",
    "No hydronephrosis with a mass in the right kidney measuring 45 mm.",
    "No hydronephrosis with a 45 mm mass abutting the liver.",
    "No hydronephrosis with a 45 mm right renal mass near the spleen.",
    "No mass, collection, and a haematoma measuring 45 mm.",
    ...["new", "large", "persistent", "residual", "enlarging"].map(
      (word) => `No collection with a ${word} 45 mm right renal mass.`,
    ),
    "No collection with a new 30 mm right renal mass.",
    "The 8 mm haematoma has nearly resolved and the 45 mm haematoma is still present.",
    "The 8 mm right renal haematoma has nearly resolved and the 45 mm haematoma is still present.",
    "The 8 mm haematoma has nearly resolved and " +
      "the 45 mm haematoma is still present in the right kidney.",
  ])("a current finding in the mixed report %j keeps the right renal cyst alert open", (text) => {
    expect(kidneySettlement(text, cystAlert)).toBeUndefined();
  });

  const completelyResolved = "The previously seen 45 mm collection has completely resolved.";
  const smallCollection = "A collection measures 8 mm in depth.";

  test.each([
    [
      "Loss of normal structure in the left kidney and the right kidney.",
      "open",
      "Loss of normal structure in the left kidney.",
    ],
    [
      "History of trauma, now with loss of normal structure in the right kidney.",
      "open",
      "History of loss of normal structure in the right kidney.",
    ],
    [
      "The right kidney shows loss of normal structure while the left haematoma has now completely resolved.",
      "open",
      "The right haematoma with loss of normal structure has now completely resolved.",
    ],
    [
      "Prior surgery: No\nLoss of normal structure in the right kidney.",
      "open",
      "Prior surgery: No\nNo loss of normal structure in the right kidney.",
    ],
    [
      "The previously seen 45 mm haematoma has nearly resolved and now measures 8 mm in depth and 32 mm in width.",
      "open",
      "The previously seen 45 mm haematoma has nearly resolved and now measures 8 mm in depth and 8 mm in width.",
    ],
    [
      "No hydronephrosis\nanechoic collection measures\n3.2 cm in the right kidney.",
      "open",
      "No hydronephrosis\nanechoic collection measures\n8 mm in the right kidney.",
    ],
    [
      "Right kidney of normal structure measures 10.2 x 4.4 cm.",
      "settled",
      "Right kidney shows distortion of normal structure.",
      "open",
    ],
    [
      "There is no\ndistortion of normal structure in the right kidney.",
      "settled",
      "There is\ndistortion of normal structure in the right kidney.",
      "open",
    ],
    ...["incompletely", "nearly", "mostly", "almost completely", "partly"].map((status) => [
      `The collection in the right kidney has ${status} resolved and measures 45 mm.`,
      "open",
      "The 45 mm collection in the right kidney has completely resolved.",
    ]),
    [
      "The collection in the right kidney has nearly resolved but still measures 3.2 cm.",
      "open",
      "The collection in the right kidney has nearly resolved but still measures 8 mm.",
    ],
    ...["hematoma", "haematoma"].flatMap((noun) =>
      ["right", "left"].map((side) => [
        `The 4.5 cm ${side} renal ${noun} has only partially resolved.`,
        side === "right" ? "open" : "settled",
        `The 8 mm ${side} renal ${noun} has only partially resolved.`,
      ]),
    ),
    [
      "Renal cortex is compressed. It measures 45 mm.",
      "open",
      "Renal cortex is preserved. It measures 45 mm.",
    ],
    [
      "The right renal cortex is compressed. It measures\n4.5 cm.",
      "open",
      "The right renal cortex is compressed. It measures\n8 mm.",
    ],
    ...[
      "anechoic collection measuring",
      "anechoic structure of",
      "anechoic structure measures",
    ].flatMap((finding) =>
      ["\n", "\n\n"].map((gap) => [
        `No hydronephrosis\n\n${finding}${gap}45 mm in the right kidney.`,
        "open",
        `No hydronephrosis\n\nNo ${finding}${gap}45 mm in the right kidney.`,
      ]),
    ),
    ...["of", "measures"].map((verb) => [
      `An anechoic structure ${verb} 45 mm in the right kidney.`,
      "open",
      `An anechoic structure ${verb} 29 mm in the right kidney.`,
    ]),
    ...[
      "loss of the normal structure",
      "lost normal structure",
      "distortion of normal structure",
    ].flatMap((damage) => [
      [
        `A 45 mm haematoma with ${damage} is seen in the right kidney.`,
        "open",
        `No 45 mm haematoma or ${damage} is seen in the right kidney.`,
      ],
      [`The right kidney has ${damage}.`, "open", `No ${damage} is seen in the right kidney.`],
    ]),
    [
      "The 8 mm collection has partly resolved and a second collection measures 30 mm.",
      "open",
      "The 8 mm collection has partly resolved and a second collection measures 29 mm.",
    ],
    ...[
      ["the second", "3.2 cm"],
      ["another", "30 mm"],
    ].map(([subject, size]) => [
      `The collection in the right kidney has nearly resolved and ${subject} collection measures ${size}.`,
      "open",
      `The collection in the right kidney has nearly resolved and ${subject} collection measures 29 mm.`,
    ]),
    ...["its", "the"].map((article) => [
      `The right kidney has lost ${article} normal structure.`,
      "open",
      `The right kidney has not lost ${article} normal structure.`,
    ]),
    [
      "The right kidney shows loss of normal\nstructure.",
      "open",
      "The right kidney shows no loss of normal\nstructure.",
    ],
    [
      "Right kidney with normal structure measures 10.2 x 4.4 cm.",
      "settled",
      "Right kidney with distortion of normal structure measures 10.2 x 4.4 cm.",
      "open",
    ],
    [
      "The previously seen 4.5 cm haematoma has nearly resolved and now measures 8 mm.",
      "settled",
      "The previously seen 4.5 cm haematoma has nearly resolved and now measures 45 mm.",
      "open",
    ],
    [
      "The previously seen 45 mm haematoma with distortion of normal structure has now completely resolved.",
      "settled",
      "The previously seen 45 mm haematoma with distortion of normal structure has now partially resolved.",
      "open",
    ],
    [
      "There is no\nloss of normal structure in the right kidney.",
      "settled",
      "There is\nloss of normal structure in the right kidney.",
      "open",
    ],
    [
      "History of distortion of normal structure in the right kidney. The right kidney is normal today.",
      "settled",
      "History of distortion of normal structure in the right kidney. The right kidney shows loss of normal structure.",
      "open",
    ],
    [
      "Formerly measuring 45 mm in width, this collection measures 8 mm in depth and 6 mm in length. " +
        "Its width has decreased by 2 mm, but its length is unchanged today.",
      "open",
      "This collection measures 8 mm in width, 8 mm in depth and 6 mm in length today.",
    ],
    [
      "Formerly measuring 4.5 cm in height, this collection measures 8 mm in depth and 6 mm in length. " +
        "Its length has decreased by approximately 0.2 cm, but its height is unchanged today.",
      "open",
      "This collection measures 0.8 cm in height, 8 mm in depth and 6 mm in length today.",
    ],
    [
      "A collection measures 8 mm in depth, previously 45 mm in width. Its width is unchanged today.",
      "open",
      "A collection measures 8 mm in depth and 8 mm in width today.",
    ],
    [
      "The 45 mm collection has fully resolved. A new collection is seen in the right kidney.",
      "open",
      completelyResolved + " A new 8 mm collection is seen in the right kidney.",
    ],
    ...["hematoma", "haematoma"].map((noun) => [
      `${smallCollection} No 45 mm renal ${noun} is present.`,
      "settled",
      `${smallCollection} No renal ${noun} is present.`,
    ]),
    [
      smallCollection + " Its depth has decreased by 37 mm.",
      "settled",
      smallCollection + " Its depth is unchanged today.",
    ],
    [
      "The 8 mm collection in the right kidney has nearly resolved. Its depth has decreased by 37 mm.",
      "settled",
      "The 8 mm collection in the right kidney has nearly resolved. It measures 8 mm in depth.",
    ],
    [completelyResolved, "settled", "The 45 mm collection has completely resolved."],
  ])(
    "the right renal cyst alert for %j stays %s",
    (text, expected, twin, twinExpected = "settled") => {
      expect(kidneySettlement(text, cystAlert)?.state ?? "open").toBe(expected);
      expect(kidneySettlement(twin, cystAlert)?.state ?? "open", twin).toBe(twinExpected);
    },
  );

  test.each([
    ["Right kidney is normal. The left kidney shows loss of normal structure.", "settled"],
    ["The right kidney shows loss of normal structure.", "open"],
    ["Loss of normal structure.", "open"],
    ["Both kidneys show loss of normal structure.", "open"],
    ["Loss of normal structure near the left adrenal.", "open"],
    ["The left renal cortex is compressed. It measures\n4.5 cm.", "settled"],
  ])(
    "findings %j leave the right renal cyst alert %s on a scan of both kidneys",
    (findings, state) => {
      const current = { ...earlier, studies: [{ ...earlierStudy!, ...cystAlert }] };
      const scan = {
        ...laterStudy!,
        bodyRegion: "Kidneys",
        impression: "No right renal cyst.",
        findings,
      };
      const visit = laterWith({ studies: [scan] });
      expect(settleFinding(alert, current, [visit])?.state ?? "open").toBe(state);
    },
  );

  test.each([
    {
      name: "control: a measurement preserves the left kidney subject",
      findings: "Left kidney measures 10 cm and shows no hydronephrosis with a 45 mm mass.",
      state: "settled",
    },
    {
      name: "a measurement preserves the right kidney subject",
      findings: "Right kidney measures 10 cm and shows no hydronephrosis with a 45 mm mass.",
      state: "open",
    },
    {
      name: "the subject changes from left to right",
      findings:
        "Left kidney measures 10 cm and right kidney shows no collection with a 45 mm mass.",
      state: "open",
    },
    {
      name: "control: the subject changes from right to left",
      findings:
        "Right kidney measures 10 cm and left kidney shows no collection with a 45 mm mass.",
      state: "settled",
    },
    {
      name: "the subject changes from left to both",
      findings: "Left kidney measures 10 cm and both kidneys show no collection with a 45 mm mass.",
      state: "open",
    },
    {
      name: "control: the subject changes from both to left",
      findings: "Both kidneys measure 10 cm and left kidney shows no collection with a 45 mm mass.",
      state: "settled",
    },
    {
      name: "a measurement preserves the subject of both kidneys",
      findings: "Both kidneys measure 10 cm and show no hydronephrosis with a 45 mm mass.",
      state: "open",
    },
  ])("$name on a scan of both kidneys", ({ findings, state }) => {
    const current = { ...earlier, studies: [{ ...earlierStudy!, ...cystAlert }] };
    const scan = {
      ...laterStudy!,
      bodyRegion: "Kidneys",
      impression: "No right renal cyst.",
      findings,
    };
    const visit = laterWith({ studies: [scan] });
    expect(settleFinding(alert, current, [visit])?.state ?? "open").toBe(state);
  });

  test.each<[string, string, "open" | "settled"]>([
    ["control", "No hydronephrosis with a 45 mm mass arising from the left kidney.", "settled"],
    ["regression", "No hydronephrosis with a 45 mm mass arising from the right kidney.", "open"],
    [
      "control",
      "No hydronephrosis with a 45 mm upper abdominal mass arising from the left kidney.",
      "settled",
    ],
    [
      "regression",
      "No hydronephrosis with a 45 mm upper abdominal mass arising from the right kidney.",
      "open",
    ],
    [
      "control",
      "No hydronephrosis with a 45 mm upper abdominal mass seen in the left kidney.",
      "settled",
    ],
    [
      "regression",
      "No hydronephrosis with a 45 mm upper abdominal mass seen in the right kidney.",
      "open",
    ],
    ["control", "No hydronephrosis with a 45 mm mass within the liver.", "settled"],
    ["regression", "No hydronephrosis with a 45 mm mass within the right kidney.", "open"],
    ["regression", "No hydronephrosis with a 45 mm mass abutting the liver.", "open"],
    [
      "regression",
      "No hydronephrosis with a 45 mm hepatic mass arising from the right kidney.",
      "open",
    ],
    [
      "control",
      "No hydronephrosis with a 45 mm hepatic mass abutting the right kidney.",
      "settled",
    ],
    [
      "regression",
      "No hydronephrosis with a 45 mm mass abutting the liver arising from the right kidney.",
      "open",
    ],
    [
      "control",
      "No hydronephrosis and the 45 mm mass in the right kidney no longer seen.",
      "settled",
    ],
    ["regression", "No hydronephrosis and the 45 mm mass in the right kidney still seen.", "open"],
    [
      "control",
      "No hydronephrosis and the 45 mm right renal mass is completely resolved.",
      "settled",
    ],
    [
      "regression",
      "No hydronephrosis and the 45 mm right renal mass is partially resolved.",
      "open",
    ],
    ["regression", "No hydronephrosis and the 45 mm right renal mass has nearly resolved.", "open"],
    [
      "control",
      "No hydronephrosis and the 42 mm right renal mass was seen previously but has completely resolved.",
      "settled",
    ],
    [
      "control",
      "No hydronephrosis and the 42 mm right renal mass was seen previously but is no longer visible.",
      "settled",
    ],
    [
      "control",
      "No hydronephrosis and the 42 mm right renal mass was seen previously but is now absent.",
      "settled",
    ],
    [
      "control",
      "No obstruction and the 4.2 cm right renal lesion was previously visible but is now absent.",
      "settled",
    ],
    [
      "control",
      "No obstruction and the 4.2 cm bilateral renal lesion was previously visible but is now absent.",
      "settled",
    ],
    [
      "regression",
      "No hydronephrosis and the 42 mm right renal mass was seen previously but has only partially resolved.",
      "open",
    ],
    [
      "regression",
      "No hydronephrosis and the 42 mm right renal mass was seen previously but has not resolved.",
      "open",
    ],
    [
      "regression",
      "No hydronephrosis and the 42 mm right renal mass was seen previously but is still visible.",
      "open",
    ],
    [
      "control",
      "Right kidney measures 10 cm and left kidney demonstrates no hydronephrosis with " +
        "a 45 mm mass.",
      "settled",
    ],
    [
      "regression",
      "Left kidney measures 10 cm and right kidney demonstrates no hydronephrosis with " +
        "a 45 mm mass.",
      "open",
    ],
    [
      "regression",
      "Left kidney measures 10 cm and right kidney reveals no hydronephrosis with a 45 mm mass.",
      "open",
    ],
    [
      "control",
      "Right kidney measures 10 cm and left kidney demonstrates no hydronephrosis with " +
        "a 45 mm mass abutting the right kidney.",
      "settled",
    ],
    [
      "regression",
      "Left kidney measures 10 cm and right kidney demonstrates no hydronephrosis with " +
        "a 45 mm mass abutting the left kidney.",
      "open",
    ],
    ["control", "No hydronephrosis with a 45 mm mass in the L kidney.", "settled"],
    ["regression", "No hydronephrosis with a 45 mm mass in the R kidney.", "open"],
    ["regression", "No hydronephrosis with a 45 mm mass near the L kidney.", "open"],
    ["control", "No hydronephrosis with a 45 mm L renal mass.", "settled"],
    ["regression", "No hydronephrosis with a 45 mm R renal mass.", "open"],
    ["regression", "No hydronephrosis with a 45 mm mass in the R/L kidney.", "open"],
    ["regression", "No hydronephrosis with a 45 mm L/R renal mass.", "open"],
    ["control", "No hydronephrosis with a 45 mm mass in the right psoas muscle.", "settled"],
    [
      "regression",
      "No hydronephrosis with a 45 mm mass in the right kidney abutting the right psoas muscle.",
      "open",
    ],
    ["regression", "No hydronephrosis with a 45 mm mass abutting the right psoas muscle.", "open"],
    ["control", "No hydronephrosis with a 45 mm mass in the right adrenal gland.", "settled"],
    [
      "regression",
      "No hydronephrosis with a 45 mm mass adjacent to the right adrenal gland.",
      "open",
    ],
    [
      "control",
      "No hydronephrosis with " +
        "a 45 mm mass in the upper pole of the left kidney extending into the liver.",
      "settled",
    ],
    [
      "regression",
      "No hydronephrosis with " +
        "a 45 mm mass in the upper pole of the right kidney extending into the liver.",
      "open",
    ],
    [
      "regression",
      "No hydronephrosis with a 45 mm mass in the right upper pole extending into the liver.",
      "open",
    ],
    [
      "regression",
      "No hydronephrosis with a 45 mm mass in the right upper pole extending to the liver.",
      "open",
    ],
    [
      "control",
      "No hydronephrosis with a 45 mm left perinephric collection in the upper abdomen.",
      "settled",
    ],
    [
      "regression",
      "No hydronephrosis with a 45 mm right perinephric collection in the upper abdomen.",
      "open",
    ],
    [
      "regression",
      "No hydronephrosis with a 45 mm perinephric collection in the right upper abdomen.",
      "open",
    ],
    [
      "regression",
      "No hydronephrosis with a 45 mm perirenal collection in the right upper abdomen.",
      "open",
    ],
    [
      "control",
      "The 8 mm right renal haematoma has nearly resolved and " +
        "the 45 mm hepatic haematoma is still present.",
      "settled",
    ],
    [
      "regression",
      "The 8 mm hepatic haematoma has nearly resolved and " +
        "the 45 mm right renal haematoma is still present.",
      "open",
    ],
    [
      "regression",
      "The 8 mm hepatic haematoma has nearly resolved and " +
        "the 45 mm haematoma is still present near the liver.",
      "open",
    ],
    [
      "control",
      "The previously seen 8 mm haematoma has nearly resolved and " +
        "the 45 mm left renal haematoma is still present.",
      "settled",
    ],
    [
      "regression",
      "The previously seen 8 mm haematoma has nearly resolved and " +
        "the 45 mm right renal haematoma is still present.",
      "open",
    ],
    [
      "regression",
      "No hydronephrosis with a 45 mm right renal mass previously measuring 35 mm.",
      "open",
    ],
    [
      "regression",
      "No hydronephrosis with a right renal SOL measuring 3.8 cm whereas the 11 mm left lesion " +
        "is absent.",
      "open",
    ],
    ["regression", "No hydronephrosis with a 36 mm lesion contacting the spleen.", "open"],
    [
      "regression",
      "No hydronephrosis with a lesion between the liver and the left kidney measuring 46 mm.",
      "open",
    ],
    [
      "regression",
      "Left kidney shows no hydronephrosis with a 31 mm right lower pole lesion.",
      "open",
    ],
    [
      "regression",
      "No hydronephrosis with a 38 mm hepatic lesion in the lower pole on the right.",
      "open",
    ],
    [
      "regression",
      "No hydronephrosis with a 34 mm right renal lesion that was previously detected and is " +
        "unchanged.",
      "open",
    ],
    ["regression", "No hydronephrosis with a 32 mm still visible right renal SOL.", "open"],
    ["regression", "No hydronephrosis with a still present collection measuring 3.6 cm.", "open"],
    [
      "control",
      "No hydronephrosis with a renal collection measuring 4.1 cm in the left kidney.",
      "settled",
    ],
    ["control", "No hydronephrosis with a 35 mm left-sided renal haematoma.", "settled"],
    [
      "control",
      "Right kidney shows no hydronephrosis with a 36 mm left lower pole collection.",
      "settled",
    ],
    ["control", "Lt kidney shows no hydronephrosis with a 34 mm renal lesion.", "settled"],
    [
      "control",
      "No hydronephrosis with a 42 mm right renal SOL has completely disappeared.",
      "settled",
    ],
    [
      "control",
      "No hydronephrosis with a 38 mm collection in the right kidney is no longer evident.",
      "settled",
    ],
    ["control", "No hydronephrosis with a 32 mm right renal haematoma has cleared.", "settled"],
    [
      "control",
      "No hydronephrosis with a right renal lesion measuring 3.8 cm resolved.",
      "settled",
    ],
    [
      "regression",
      "No hydronephrosis with a 37 mm right renal lesion has only partially disappeared.",
      "open",
    ],
    [
      "regression",
      "No hydronephrosis with a 37 mm right renal lesion has not completely disappeared.",
      "open",
    ],
  ])("%s for %s (right renal cyst %s)", (_label, findings, state) => {
    const current = { ...earlier, studies: [{ ...earlierStudy!, ...cystAlert }] };
    const scan = {
      ...laterStudy!,
      bodyRegion: "Kidneys",
      impression: "No right renal cyst.",
      findings,
    };
    const visit = laterWith({ studies: [scan] });
    expect(settleFinding(alert, current, [visit])?.state ?? "open").toBe(state);
  });

  test.each(["Renal cyst 45 mm.", "Bilateral renal cysts 45 mm."])(
    "a scan of both kidneys keeps %j open when the damage is on the left",
    (impression) => {
      const bodyRegion = "Kidneys";
      const current = { ...earlier, studies: [{ ...earlierStudy!, bodyRegion, impression }] };
      const scan = {
        ...laterStudy!,
        bodyRegion,
        impression: "Normal study.",
        findings: "The left kidney shows loss of normal structure.",
      };
      expect(settleFinding(alert, current, [laterWith({ studies: [scan] })])).toBeUndefined();
    },
  );

  test("a report with many blank lines settles the right renal cyst alert without throwing", () => {
    const findings =
      "Right kidney measures 103 x 46 mm." + "\n".repeat(19_000) + "no cyst is seen.";
    expect(kidneySettlement(findings, cystAlert)?.state).toBe("settled");
  });

  test("a dense scan sentence with 20,000 characters finishes within 500 ms", () => {
    const findings = "sol 1 mm ".repeat(2222).padEnd(20_000);
    const start = Date.now();
    kidneySettlement(findings, cystAlert);
    expect(Date.now() - start).toBeLessThan(500);
  });

  const negativeList = "No calculus, hydronephrosis or collection";
  const betweenKidneys =
    "right kidney measures 102 x 44 mm\nno calculus, hydronephrosis or collection is seen\nleft kidney measures 101 x 45 mm";
  const numberedList =
    "1) No calculus, hydronephrosis or collection\n2) Right kidney measures 102 x 44 mm";
  test.each([
    negativeList + " is seen in the right kidney and it measures 102 x 44 mm.",
    negativeList + " is seen in the right kidney and it measures 10.2 x 4.4 cm.",
    betweenKidneys,
    betweenKidneys.replaceAll("\n", "\r\n"),
    numberedList,
    numberedList.replace(" x ", " × "),
  ])("a negative list with kidney dimensions settles the cyst alert for %j", (findings) => {
    expect(kidneySettlement(findings, cystAlert)?.state).toBe("settled");
  });

  test.each([
    negativeList + " is seen in the right kidney and it measures 160 x 44 mm.",
    betweenKidneys.replace("101", "161"),
    betweenKidneys.replace("102", "162"),
    numberedList.replace("102", "160"),
    numberedList + "\n3) A 45 mm collection is seen.",
  ])("an abnormal measurement keeps the renal cyst alert open for %j", (findings) => {
    expect(kidneySettlement(findings, cystAlert)?.state).not.toBe("settled");
  });

  const splitStructure =
    "No hydronephrosis\n\nanechoic structure measuring\n45 x 30 mm is seen in the right kidney.";

  const foci = "Anechoic foci are seen in the right kidney. ";
  const smallFocus = "Small focus of 4 mm in right kidney";
  const collectionSeen = "A collection is seen in the upper pole. ";
  const kidneySize = "Right kidney measures 102 x 44 mm";
  const scarring = "A small area of scarring is seen in the right kidney. ";

  test("only the expected reports keep the cyst alert open across 150 organ measurements", () => {
    const { small, organLines, expectedOpen } = scanFalseAlarms;
    const reports = small.flatMap((line) => organLines.map((organ) => line + " " + organ));
    expect(reports).toHaveLength(150);
    const open = reports.filter((line) => kidneySettlement(line, cystAlert)?.state !== "settled");
    expect(open).toEqual(expectedOpen);
  });

  test.each([
    "The collection in the right kidney has partly resolved; right kidney measures 98 x 42 mm, new collection in the lower pole.",
    "The collection in the right kidney has partly resolved, right kidney measures 98 x 42 mm collection.",
    "Loss of normal structure, right kidney measures 98 x 42 mm, collection seen.",
    "The collection in the right kidney has partly resolved and measures 45 mm.",
    "The collection in the right kidney has partially resolved and measures 45 mm.",
    "A collection is seen in the right kidney. Renal parenchyma is compressed. It measures 45 mm.",
    "A collection is seen in the right kidney. Renal parenchyma is compressed. It measures 4.5 cm.",
    splitStructure,
    splitStructure.replaceAll("\n", "\r\n"),
    "A 45 mm haematoma with loss of normal structure is seen in the right kidney.",
    "A 45 mm hematoma with loss of normal structure is seen in the right kidney.",
    "No hydronephrosis, perinephric collection measuring 45 mm is seen.",
    "Right kidney is not enlarged, shows a 45 mm collection.",
    "No calculus is seen\n45 mm collection in the right kidney",
    "No hydronephrosis\ncollection measuring 45 mm in the right kidney",
    "Two collections are seen in the right kidney. They measure 22 mm and 45 mm.",
    collectionSeen + "Size - 45 x 32 mm.",
    "A 45 mm collection free of internal echoes is seen in the right kidney.",
    collectionSeen + "Rest of the renal parenchyma is normal. It measures 45 mm.",
    "A 45 mm vascular structure is seen in the right kidney.",
    "A 45 mm anechoic structure is seen in the right kidney.",
    "A collection measuring approx. 45 mm is seen.",
    "SOL in rt. kidney measuring 45 mm.",
    "A collection measuring\n45 x 30 mm is seen in the right kidney.",
    "A 45 mm\ncollection is seen.",
    "No calculus is seen\nA 45 mm collection is seen",
    "An anechoic collection is seen in the right kidney. Its wall is 3 mm thick. It measures 45 mm.",
    "An anechoic collection is seen in the right kidney. Renal outline is bulging. It measures 45 mm.",
    "Perinephric collections are seen, right 45 mm and left 40 mm.",
    "Collection, right kidney: 45 mm.",
    "No significant change in the 45 mm collection in the right kidney.",
    "No hydronephrosis and a 45 mm collection is seen in the right kidney.",
    "No hydronephrosis, a 45 mm collection is seen.",
    "The collection has not resolved and measures 45 mm.",
    "The 45 mm collection has only partially resolved.",
    "A 45 mm collection is seen with absent internal vascularity.",
    "Vascular structures are normal with a 45 mm collection in the lower pole.",
    "Two 45 mm anechoic structures are seen.",
    "Two collections of 45 and 20 mm are seen in the right kidney.",
    "A collection is seen in the upper pole.\n- Size: 45 x 32 mm.",
    collectionSeen + "Measures 45 x 32 mm.",
    collectionSeen + "It is measuring 45 x 32 mm.",
    collectionSeen + "Its size is 45 mm.",
    "Multiple collections are seen in the right kidney. The largest measures 45 mm.",
    "A 45 mm hypoechoic collection is seen.",
    "There are collections up to forty five mm.",
    "A 4.5 cm SOL is seen in the upper pole of right kidney.",
    "A space occupying lesion measuring 45 x 30 mm is seen.",
    "A space-occupying lesion of 30 mm is seen.",
    "A 45 mm exophytic structure is noted.",
    "A 45 mm mass is seen.",
    "Right kidney: 45 mm, an anechoic collection.",
    "Right kidney: 45 mm collection.",
    "Right kidney measures 102 x 44 mm with a 45 mm collection.",
    "Anechoic focus. It is well defined. It measures 45 mm.",
    "A collection is seen. It has thin walls. Size: three cm.",
    foci + "Margins are smooth. No internal flow is seen. It measures 4.5 cm.",
    foci + "They are well defined. The largest is smooth. Measuring 45 x 30 mm.",
    foci + "They measure 98 x 42 mm.",
    foci + "It is well defined. It measures 9.8 x 4.2 cm.",
    scarring + "Size: 102 x 44 mm.",
    scarring + "It measures 102 x 44 mm.",
    scarring + "It measures 102 mm x 44 mm.",
    scarring + "Size: 45 x 30 mm.",
    scarring + "It measures 98 x 80 mm.",
    scarring + "Size: 45 mm.",
    scarring + "It measures 105 mm.",
    scarring + "Size: 102 x 44 x 35 mm.",
    foci + "It measures 45 mm.",
    foci + "Size 45 mm.",
    foci + "Size: 45 x 30 mm.",
    foci + "Measuring 30 mm.",
    foci + "Measuring 45 mm.",
    foci + "2 more seen, up to 45 mm.",
    "Anechoic foci are seen in the right kidney, 45 mm.",
    "Right kidney: 45 mm, an anechoic area.",
    "Right kidney: 98 mm, hypoechoic lesion.",
    "Right kidney: 98 x 80 mm, anechoic area.",
    "A focus is noted in the right kidney.\nIt measures 4.5 cm.",
    "Right kidney: 45 mm, small anechoic area.",
    "Right kidney: 45 x 30 mm, small focus.",
    "Right kidney: 98 x 80 mm, small focus.",
    "Right kidney: 141 x 42 mm, tiny focus.",
    "Right kidney: 98 x 42 mm, anechoic area.",
    "Right kidney: 98 x 42 mm, small focus and a 30 mm anechoic area.",
    foci + "No lymph nodes are seen. The largest measures 45 mm.",
    foci + "Lymph nodes are not enlarged. The largest measures 45 mm.",
    foci + "Multiple lymph nodes are seen. The largest focus measures 45 mm.",
    foci + "Lymph nodes are also seen. The largest anechoic one measures 45 mm.",
    foci + "A lymph node is seen. The largest cystic one measures 45 mm.",
    "A focus is seen in the right kidney, IVC 45 mm.",
    "An anechoic area near the aorta, 32 mm.",
    "An anechoic area near the aorta, 45 mm.",
    "A focus is seen in the right kidney near the IVC measuring 45 mm.",
    "A focus is seen between the right kidney and the aorta 32 mm.",
    smallFocus + " and inferior vena cava measures 35 mm.",
    smallFocus + ", aorta 3.2 cm.",
    smallFocus + " and portal vein 30 mm.",
    smallFocus + ", portal vein 36 mm.",
    "A focus is seen between the right kidney and the aorta measuring 32 mm.",
    "Right kidney: 98 x 42 mm, small echogenic focus. It measures 45 mm.",
    "Right kidney is normal in size, shape, position and echotexture, measures 45 mm anechoic focus.",
    smallFocus + ", lymph node 45 mm.",
    smallFocus + ", mesenteric lymph node 32 mm.",
    smallFocus + ". Several mesenteric lymph nodes are noted. The largest measures 45 mm.",
    smallFocus + ". Multiple lymph nodes are seen. The largest measures 45 mm.",
    smallFocus + ", mesenteric lymph node 32 mm and a 30 mm focus.",
    "Right kidney is normal in size, shape, position and echotexture and shows anechoic foci, the largest measuring 45 mm.",
    "Right kidney shows a small focus in the lower pole while left kidney shows a 45 mm focus.",
  ])("the right renal cyst alert stays open for %j", (line) => {
    expect(kidneySettlement(line, cystAlert)).toBeUndefined();
  });

  test.each([
    "Few echogenic foci are seen in the right kidney. Spleen is not enlarged. It measures 95 mm.",
    "The 45 mm collection in the right kidney has resolved.",
    "A 12 mm collection is seen in the lower pole, right kidney measures 102 x 44 mm.",
    kidneySize + ", renal sinus structures are preserved.",
    "Right kidney is normal in size and structure. It measures 102 x 44 mm.",
    "Right kidney is normal in size, shape and structure. It measures 102 x 44 mm.",
    kidneySize + ", no calculus, hydronephrosis or collection is seen.",
    "No calculus, mass or collection is seen. It measures 102 x 44 mm.",
    kidneySize + ", vascular structures are preserved.",
    kidneySize + ", hilar structures are within normal limits.",
    kidneySize + ", perinephric collection: nil.",
    kidneySize + ", 12 mm collection in the lower pole.",
    "Right kidney is normal in position. Vascular structures are preserved. It measures 102 x 44 mm.",
    scarring + "Visualised spleen is normal. It measures 95 mm.",
    "Few echogenic foci are seen in the right kidney. Size of the spleen is 110 mm.",
    foci + "Normal uterus. It measures 80 x 40 mm.",
    "Height 162 cm, weight 58 kg, body mass index 24.1.",
    scarring + "It measures 12 mm while the left kidney measures 101 x 45 mm.",
    "No collection or SOL is seen. It measures 45 mm.",
    "A 29 mm collection is seen.",
    "Right kidney measures 103 x 46 mm and the vascular structures are normal.",
    "Right kidney measures 103 x 46 mm with a 12 mm collection.",
    "Right kidney measures 103 x 46 mm. The collecting system is not dilated.",
    foci + "It is well defined. It measures 12 mm.",
    foci + "Size: 12 mm. It measures 102 x 44 mm.",
    smallFocus + ". It is well defined. It measures 102 x 44 mm.",
    scarring + "The liver is normal. It measures 145 mm.",
    "No 45 mm collection is seen.",
    "Right kidney: 98 mm x 42 mm, small echogenic focus in the lower pole.",
    "Right kidney: 98 x 42 mm, small focus. Left kidney: 101 x 45 mm.",
    "Right kidney: 80 x 30 mm, tiny focus. The right kidney measures 80 x 30 mm and the left kidney measures 140 x 65 mm.",
    smallFocus + ", IVC 35 mm.",
    foci + "It measures 29 mm.",
    foci + "No free fluid. Size 45 mm.",
    "No foci are seen in the right kidney. It measures 45 mm.",
    smallFocus + ". Size: 102 x 44 mm.",
    "Right kidney: 98 x 42 mm, small echogenic focus in the lower pole.",
    "Right kidney: 42 x 80 mm, tiny foci.",
    smallFocus + ", IVC 32 mm.",
    "Right kidney measures 98 x 42 mm and shows a small echogenic focus while left kidney measures 101 x 45 mm.",
    "Right kidney shows a small echogenic focus, right kidney measures 98 x 42 mm while left kidney measures 101 x 45 mm.",
    smallFocus +
      ". Right kidney measures 98 x 42 mm with a small focus, while left kidney measures 101 x 45 mm.",
  ])("the right renal cyst alert settles for %j", (line) => {
    expect(kidneySettlement(line, cystAlert)?.state).toBe("settled");
  });

  const kidneyLabel = "Right kidney: 98 x 42 mm, small echogenic focus in the lower pole";
  const position =
    "Right kidney is normal in size, shape, position and echotexture, measures 98 x 42 mm and shows ";
  const area = position + "an anechoic area";
  const bothKidneys =
    "Right kidney measures 98 x 42 mm and shows a small focus in the lower pole while left kidney measures 101 x 45 mm";
  const multipleFoci = "Multiple anechoic foci are seen in the right kidney.";
  const largeCollection = "A 45 mm hypoechoic collection is seen in the upper pole.";
  const collection = kidneyLabel + ". " + largeCollection;
  const posterior = "An anechoic area posterior to the right kidney and IVC measures 34 mm.";
  const singleNode = multipleFoci + " A lymph node is also seen. The largest measures 45 mm.";
  const nodes = "A few lymph nodes are seen. The largest measures 45 mm.";

  test.each([
    "An anechoic area abutting the right kidney and IVC measures 34 mm.",
    posterior,
    "An anechoic area anterior to the right kidney and aorta measures 34 mm.",
    "An anechoic focus abutting the right kidney and the aorta measures 35 mm.",
    "An anechoic area displacing the right kidney and lymph nodes measures 60 mm.",
    "An anechoic area abutting the right kidney and lymph nodes measures 45 mm.",
    "Foci in the right kidney and lymph nodes measure 45 mm and 12 mm respectively.",
    "An anechoic focus abutting the right kidney and the aorta 32 mm.",
    "An anechoic area adjacent to the right kidney and IVC measures 34 mm.",
    "An anechoic area posterior to the right kidney and IVC measures 36 mm.",
    "An anechoic area is seen in the right kidney and IVC measures 34 mm.",
    smallFocus + " and IVC measures 34 mm.",
    area + ". It measures 90 x 70 mm.",
    area + ". Its size is 45 mm.",
    area + ". No internal vascularity is seen. It measures 45 mm.",
    area + ".\nMeasures 45 x 30 mm.",
    area + ". It is 45 mm in diameter.",
    area + " of 45 x 30.",
    position + "a 5 mm echogenic focus and an anechoic area. It measures 45 mm.",
    position + "a large anechoic area occupying the lower pole.",
    area + ". It measures 45 mm.",
    kidneyLabel + ". An exophytic anechoic structure of 45 mm is seen in the upper pole.",
    collection,
    kidneyLabel + "\nand a 45 mm anechoic SOL in the upper pole.",
    kidneyLabel + "\n45 mm in size.",
    kidneyLabel + "\n(45 mm).",
    kidneyLabel + ". Its size is 45 mm.",
    kidneyLabel + ". It measures around 45 mm.",
    kidneyLabel + ". It measures 82 x 45 mm.",
    "Right kidney: 98 x 42 mm, small focus\nin the lower pole measuring 45 mm.",
    kidneyLabel + ". An anechoic area of 45 mm is seen in the upper pole.",
    kidneyLabel + "\nmeasuring 45 mm.",
    bothKidneys + ". It measures 45 mm.",
    bothKidneys + ". Size 45 mm.",
    bothKidneys + ". An anechoic structure of 45 mm is seen in the right kidney.",
    "Anechoic focus is seen in the right kidney, IVC 32 mm. Its size is 45 mm.",
    multipleFoci + " " + nodes,
    singleNode,
    multipleFoci + "\nA few lymph nodes are seen.\nLargest measures 45 mm.",
    "An anechoic area is seen in the right kidney. It measures 90 x 70 mm.",
    "Right kidney measures 98 x 42 mm and shows an anechoic focus. It measures 45 mm.",
    multipleFoci + " Measures 45 mm.",
    multipleFoci + "\n- Size: 45 mm.",
    smallFocus + ", aorta 3.4 cm.",
    kidneyLabel + ". Left kidney is normal. A 45 mm hypoechoic collection is seen.",
    "A 45 mm hypoechoic collection is seen in the right kidney. " + kidneyLabel + ".",
    smallFocus +
      ". Multiple lymph nodes are seen. The largest measures 45 mm. A 45 mm hypoechoic collection is seen in the upper pole.",
    smallFocus + ", anechoic area abutting the liver and IVC measures 34 mm.",
    smallFocus + ", collection abutting the psoas and aorta measures 34 mm.",
    "Right kidney has cortical thickness of 12 mm and an anechoic area abutting the liver and IVC measures 34 mm.",
    smallFocus + ". " + multipleFoci + " " + nodes,
    "Right kidney shows a large anechoic area and a small focus in the lower pole while left kidney measures 101 x 45 mm.",
    kidneyLabel + ". IVC 32 mm.",
    "Right kidney: 98 x 12 mm, small focus.",
    kidneyLabel +
      ". The right kidney measures 98 x 42 mm and the left kidney measures 140 x 66 mm.",
    kidneyLabel + ". Further evaluation advised.",
    smallFocus + ", IVC 36 mm.",
    "An anechoic area measuring 34 mm is seen abutting the right kidney and IVC.",
    kidneyLabel + ". An exophytic SOL is seen in the upper pole, 4.5 x 4.0 cm.",
    "Right kidney measures 98 x 42 mm and shows an anechoic area. Size 45 mm.",
    smallFocus + ". Multiple lymph nodes are seen. No free fluid. The largest measures 45 mm.",
    "Small focus of 10 mm in right kidney, IVC 32 mm.",
    { impression: posterior },
    { result: singleNode },
    { findings: collection },
    { findings: kidneyLabel + ".", result: "A 45 mm exophytic structure is seen." },
    { impression: "Right kidney shows an anechoic area of 45 mm." },
    {
      findings: kidneyLabel + ".",
      impression: "A 45 mm exophytic structure is seen in the right kidney.",
    },
  ])("the cyst alert stays open when the follow-up reports %j", (report) => {
    if (typeof report === "string") {
      expect(kidneySettlement(report, cystAlert)).toBeUndefined();
      return;
    }
    const { current, visits } = afterNormalScan("findings", "");
    current.studies[0] = { ...current.studies[0]!, ...cystAlert };
    const latest = visits[1]!;
    latest.studies[0] = { ...latest.studies[0]!, ...report };
    expect(settleFinding(alert, current, visits)).toBeUndefined();
  });

  const { current: cystVisit, visit: normalVisit } = sideStudies(
    "Right kidney",
    kidneyLabel,
    cystAlert,
  );
  const extraStudy = {
    ...normalVisit.studies[0]!,
    id: "additional",
    impression: null,
    findings: largeCollection,
  };
  const extraVisit = laterWith({
    reportId: "additional",
    date: "2025-04-02",
    studies: [extraStudy],
  });
  const inImpression = { ...extraStudy, findings: null, impression: largeCollection };
  const inRegion = { ...extraStudy, findings: null, bodyRegion: "Right kidney 45 mm" };

  test.each<[string, LaterVisit[]]>([
    ["newer findings", [normalVisit, extraVisit]],
    ["a newer impression", [normalVisit, { ...extraVisit, studies: [inImpression] }]],
    ["the same visit", [{ ...normalVisit, studies: [...normalVisit.studies, extraStudy] }]],
    ["an unlinked visit", [normalVisit, { ...extraVisit, linked: false }]],
    ["an older follow-up", [{ ...extraVisit, date: "2025-03-01" }, normalVisit]],
    ["the body region", [normalVisit, { ...extraVisit, studies: [inRegion] }]],
  ])("the cyst alert stays open with a measurement in %s", (_, visits) => {
    expect(settleFinding(alert, cystVisit, visits)).toBeUndefined();
  });

  test("two harmless follow-up studies settle the cyst alert", () => {
    const studies = [{ ...extraStudy, findings: "Left kidney is normal." }];
    expect(settleFinding(alert, cystVisit, [normalVisit, { ...extraVisit, studies }])?.state).toBe(
      "settled",
    );
  });

  const smallCyst = "Right renal cyst 12 mm.";
  const cleared = smallCyst + "\nRight kidney is normal.\n";
  const liverSize = "\nNo free fluid.\nLiver measures 45 mm.";
  const overlappingSizes =
    "A 12 mm-sized one, the left one measuring 45 mm is seen in the left kidney.";

  const spleenReference = "One measuring 45 mm is seen in the spleen.";
  const sizedOne = "A 45 mm-sized one is seen in the liver.";
  const pairedFoci = [
    "Both the kidneys show anechoic foci. The left one measures 45 mm.",
    "Both kidneys show 2 anechoic foci. The left one measures 45 mm.",
    "Both kidneys are normal in size and show anechoic foci. The left one measures 45 mm.",
  ];
  const measuredReferences = [
    "The left one measuring 45 mm is seen in the left kidney.",
    "Anechoic foci are seen in both kidneys. The left one measures 45 mm.",
    spleenReference,
  ];

  test("a large splenic reference leaves a renal calculus alert settled", () => {
    expect(kidneySettlement(spleenReference, kidneyAlert)?.state).toBe("settled");
  });

  test.each(pairedFoci)(
    "a large focus after a cyst keeps the calculus alert open in %j",
    (line) => {
      expect(kidneySettlement(cleared + line)).toBeUndefined();
    },
  );

  test("a second measured focus keeps both cyst and calculus alerts open after one scan", () => {
    const findings =
      cleared +
      "Both the kidneys show anechoic foci. A sized round small smooth oval sized left one measuring, right one measuring forty one mm is seen in the right kidney.";
    expect(kidneySettlement(findings, cystAlert)).toBeUndefined();
    expect(kidneySettlement(findings, kidneyAlert)).toBeUndefined();
  });

  describe.each(["findings", "impression", "result"] as const)("follow-up %s", (field) => {
    function cystSettlement(text: string) {
      const { current, visits } = afterNormalScan(field, text);
      const study = { ...current.studies[0]!, ...cystAlert };
      return settleFinding(alert, { ...current, studies: [study] }, visits);
    }

    test.each([
      ...measuredReferences.flatMap((line) =>
        ["45 mm", "four cm", "4.5 x 2 cm"].map((size) => line.replace("45 mm", size)),
      ),
      "A larger anechoic one measuring 45 mm is seen in the liver.",
      "One measuring 45 mm is seen in the liver.",
      sizedOne,
      "The liver shows 45 mm and 12 mm ones.",
      "The liver shows 45 and 12 mm ones.",
      "The liver shows a 45 mm, thin walled, similar focus.",
      "The right one measuring four cm is noted in the right kidney.",
      "The lt. one measuring 45 mm is identified in the left kidney.",
      "The rt. one measuring four cm is visualised in the right kidney.",
      "The right one is visualised in the right kidney measuring 45 mm.",
      "The other one measuring four cm is seen in the left kidney.",
      "An anechoic area is present in each kidney. The right one measures four cm.",
      "A focus is seen in each kidney. The lt. one measures 45 mm.",
      overlappingSizes,
      "Anechoic foci are seen in both kidneys. The right kidney shows a 12 mm-sized one, the left one measuring 45 mm.",
      "Anechoic foci are seen in both kidneys. The left one measures 20 to 25 mm and 45 mm thin\u2011walled ones.",
      "One is visualised in the liver measuring 20 to 25 mm and 45 mm thin\u2011walled ones.",
      "A smaller focus is visualised in the liver measuring 20 to 25 mm and 45 mm thin\u2011walled ones.",
      "A 12 mm-sized one, the upper one measuring 45 mm is seen in the liver.",
      "The left one, measuring 45 mm, is seen in the left kidney.",
      "Anechoic foci in both kidneys with no internal vascularity. The left one measures 45 mm.",
      "Anechoic foci are seen in both kidneys, the left one measures 45 mm.",
      "The liver shows 4.5 and 1.2 cm ones.",
      "The liver shows 45, 20 and 12 mm ones.",
      "One measuring 4 to 2 cm is seen in the liver.",
      "2 more are seen in the liver. No free fluid. Liver measures 45 mm.",
      "A 12 mm one is seen in the liver. Liver measures 45 mm.",
      "The right one is seen in the right lower renal pole measuring 45 mm.",
      "No calculus is seen, however both kidneys show anechoic foci. The left one measures 45 mm.",
      "Foci are also noted within bilateral kidneys. The left one measures 45 mm.",
      "Each kidney has a small round thin-walled anechoic focus. The left one measures 45 mm.",
      ...pairedFoci,
      "Anechoic foci are seen in both kidneys. A 45 mm-sized one is seen, left one measures less and right one is normal.",
      "The kidney shows a sized one, sized left one is seen in kidney measuring, left one measuring 45 mm.",
      "The kidney shows a sized one, sized left one is seen in kidney measuring sized one, left one measuring 45 mm.",
    ])("a large measured finding keeps the cyst alert open in %j", (line) => {
      expect(cystSettlement(cleared + line)).toBeUndefined();
    });

    test.each([
      "Right renal cyst.\nIt measures 45 mm.",
      smallCyst + " Right kidney measures 45 mm.",
    ])("a measurement after the cyst keeps the alert open in %j", (text) => {
      expect(cystSettlement(text)).toBeUndefined();
    });

    test("the lesion rule blocks settlement when negation follows the noun", () => {
      const line = "Focal lesion is not seen in either kidney. The left one measures 101 mm.";
      expect(cystSettlement(cleared + line)).toBeUndefined();
    });

    test.each(measuredReferences)("a small reference settles after a cyst in %j", (line) => {
      expect(cystSettlement(cleared + line.replace("45", "29"))?.state).toBe("settled");
    });

    test.each([
      ...measuredReferences,
      sizedOne,
      "A larger 45 mm anechoic one.",
      "One measures 4.5 cm.",
      "An anechoic focus measuring 45 mm is seen in the spleen.",
      "A 45 mm anechoic area is seen in the liver.",
      "One measures 30 mm.",
      "An anechoic focus measuring approximately 45 mm is seen in the spleen.",
      "An anechoic area measuring 3 to 4 cm is seen in the liver.",
      "Anechoic areas measuring 45 mm are seen in the liver.",
      "An anechoic area is seen in the liver measuring 45 mm.",
      "The spleen shows 45 mm and 12 mm foci.",
      "A 45 mm one is seen in the liver, the other one is tiny.",
      "Liver: 45 mm anechoic area.",
      "Anechoic foci are seen in the right kidney, the largest measuring 45 mm.",
      "One is 12 mm, the other one measures 45 mm.",
      "Two anechoic foci are seen in the right kidney. One is 12 mm, the other one measures 45 mm.",
      "Two anechoic foci are seen in the right kidney. One is 45 mm, the other one measures 12 mm.",
      "Anechoic foci are seen in the right kidney, the largest measuring 45 X 30 mm.",
      "Anechoic foci are seen in the right kidney, the largest measuring 4.5 cms.",
      "Liver: 45 X 30 mm, anechoic area.",
      "Liver: 4.5 cms, anechoic area.",
      "Two anechoic foci are seen in the right kidney. One is 12 mm, the other one measures 4.5 cms.",
      "Right kidney is normal in size and shows anechoic foci, the largest measuring 45 mm.",
      "Right kidney is normal in size and shows anechoic foci. One is 12 mm, the other one measures 45 mm.",
      "Anechoic foci are seen in the right kidney, largest measuring 45 mm.",
      "Two anechoic foci are seen in the right kidney. One is 12 mm and the other one measures 45 mm.",
      "2 more are seen in the liver. No free fluid. Liver measures 45 mm.",
      "Liver: 45 mm, anechoic area.",
      "Right kidney: 45 mm anechoic focus in the upper pole.",
      "Spleen: 4.5 cm hypoechoic focus.",
      "Two anechoic foci are seen in the right kidney. One measures 12 mm, the other one measures 45 mm.",
      "An anechoic area is seen in the right lobe of the liver measuring 45 mm.",
      "Anechoic foci are seen in the liver measuring 45 mm.",
      "Right kidney measures 98 mm. Two anechoic areas are seen in the liver. The right one measures 45 mm.",
    ])("a large finding keeps the alert open without naming a cyst in %j", (line) => {
      expect(cystSettlement(line)).toBeUndefined();
    });

    if (field === "impression") {
      test("a large focus in the impression keeps the cyst alert open", () => {
        const line = "An anechoic focus in the right kidney measures 45 mm.";
        expect(cystSettlement(line)).toBeUndefined();
      });
    }

    if (field === "findings") {
      test.each([
        ["An anechoic focus in the lower pole of the right kidney measuring 45 mm.", "open"],
        ["Anechoic area at the upper pole of right kidney measuring 45 x 40 mm.", "open"],
        ["An anechoic focus within the right kidney measuring 45 mm.", "open"],
        ["An anechoic focus at the lower pole of the right kidney measures 45 mm.", "open"],
        ["Length of the right kidney is 98 mm with a small focus.", "settled"],
        [
          "Right kidney appears normal in size and measures 98 x 42 mm with a tiny echogenic focus.",
          "settled",
        ],
        [
          "Right kidney is normal in size, shape and echotexture, measures 98 x 42 mm and shows a small echogenic focus.",
          "settled",
        ],
        ["Right kidney: 98 x 42 mm in size with a small echogenic focus.", "settled"],
        ["Right kidney: 45 mm, well defined anechoic area.", "open"],
        ["Right kidney: 45 mm, round and anechoic area.", "open"],
        ["Right kidney: 45 mm, smooth and thin-walled anechoic area.", "open"],
        ["Right kidney (45 mm anechoic area).", "open"],
        ["An anechoic focus in the right kidney measures 45 mm.", "open"],
        ["Right kidney (98 x 42 mm) shows a small echogenic focus.", "settled"],
      ])("the right renal cyst alert for %j is %s", (line, state) => {
        expect(kidneySettlement(line, cystAlert)?.state ?? "open").toBe(state);
      });

      test.each([
        "Right kidney is normal in size, measures 98 x 42 mm and shows a tiny echogenic focus in the lower pole.",
        "Right kidney is normal in size measuring 98 x 42 mm with a small echogenic focus.",
        "Right kidney (98 x 42 mm) shows a small echogenic focus.",
        "Right kidney: 98 mm with a small anechoic focus.",
        "Right kidney measures 98 mm in length and 45 mm in width with a small echogenic focus.",
        "Right kidney is normal in size. It measures 98 x 42 mm and shows a 4 mm echogenic focus.",
        "Right kidney measures\n98 x 42 mm with a small focus.",
        "Liver is enlarged. Echotexture is raised. A focal area of fatty sparing, 35 mm, is seen.",
      ])("a normal scan settles the right renal cyst alert with %j", (line) => {
        expect(kidneySettlement(line, cystAlert)?.state).toBe("settled");
      });

      test.each([
        ["Echo", "Mitral valve area is 4.2 cm²."],
        ["Breast", "Hypoechoic area at 3 o'clock, 35 mm from the nipple."],
        ["Thyroid", "Hypoechoic lesion in the right lobe measuring 32 mm."],
        ["Left kidney", "Anechoic foci are seen. The largest measures 45 mm."],
      ])("a later %s scan leaves the right renal cyst alert settled", (bodyRegion, line) => {
        const { current, visits } = afterNormalScan("findings", line);
        current.studies[0] = { ...current.studies[0]!, ...cystAlert };
        const followUp = visits[1]!;
        followUp.studies[0] = { ...followUp.studies[0]!, bodyRegion };
        expect(settleFinding(alert, current, visits)?.state).toBe("settled");
      });

      test("free adnexal areas leave the right ovarian cyst alert settled", () => {
        const line = "Right ovary is normal in size, measuring 32 x 20 mm, adnexal areas are free.";
        const { current, visit } = sideStudies("Right ovary", line, {
          bodyRegion: "Right ovary",
          impression: "Right ovarian cyst 45 mm.",
        });
        expect(settleFinding(alert, current, [visit])?.state).toBe("settled");
      });

      test.each([
        ["Liver: 45 mm, well defined anechoic area.", "open"],
        ["A small area of scarring is seen in the liver. Size: 102 x 44 mm.", "open"],
        [
          "Liver is normal in size measuring 145 mm with an area of focal fatty sparing.",
          "settled",
        ],
        ["Foci are seen in the liver. Liver measures 145 mm.", "settled"],
        ["Foci are seen in the liver. Liver: 145 mm.", "settled"],
        ["Foci are seen in the liver. Liver span 145 mm.", "settled"],
        ["Foci are seen in the liver. Liver is 145 mm.", "settled"],
      ])("the liver cyst alert for %j is %s", (line, state) => {
        const { current, visit } = sideStudies("Liver", line, {
          bodyRegion: "Liver",
          impression: "Liver cyst 45 mm.",
        });
        expect(settleFinding(alert, current, [visit])?.state ?? "open").toBe(state);
      });

      test.each([
        "Right kidney is normal in size, shape and echotexture and shows anechoic foci, the largest measuring 45 mm.",
        "Right kidney is normal in size with anechoic foci, the largest measuring 45 mm.",
        "Right kidney is normal in size, shows anechoic foci, the largest measuring 45 mm.",
        "Right kidney appears normal in size and shows anechoic foci, the largest measuring 45 mm.",
        "Anechoic foci are seen in the right kidney. The largest measures 45 mm.",
        "Anechoic foci are seen in the right kidney. The other measures 45 mm.",
        "Anechoic foci are seen in the right kidney. The other one is 45 mm.",
        "Anechoic foci are seen in the right kidney. The larger is 45 mm.",
        "Anechoic foci are seen in the right kidney. One is 45 mm.",
        "Anechoic foci are seen in the right kidney. Two more measure 45 mm.",
        "Anechoic foci are seen in the right kidney. The remaining ones are 45 mm.",
        "Anechoic foci are seen. The largest measures 30 millimetres.",
        "Right kidney shows a well defined 45-mm anechoic area.",
        "Right kidney: 45 mm, well defined anechoic area.",
        "Right kidney (45 mm anechoic area).",
        "An anechoic focus in the right kidney measures 45 mm.",
        "An anechoic focus of 45 mm in the right kidney does not show internal vascularity.",
        "Anechoic foci are seen. The largest on the right measures 45 mm.",
        "Right kidney: 45,anechoic area.",
        "Right kidney measures 98 x 42 mm and shows foci. The largest measures 45 mm.",
      ])("a finding at or above the limit keeps the cyst alert open in %j", (line) => {
        expect(cystSettlement(line)).toBeUndefined();
      });

      test.each([
        "Size: 102 x 44 mm.",
        "It measures 102 x 44 mm.",
        "RK - 102 x 44 mm.",
        "Right kidney measures: 102 x 44 mm.",
        "IVC 32 mm.",
        "102 x 44 mm.",
        "The left one measures 101 mm.",
        "The right one measures 101 mm.",
        "Right kidney measures 98 mm. The other measures 101 mm.",
        "Right kidney measures 98 mm. The other one measures 101 mm.",
      ])("a small focus leaves the alert settled before %j", (line) => {
        expect(cystSettlement("Small focus of 4 mm in right kidney. " + line)?.state).toBe(
          "settled",
        );
      });

      test.each([
        "Right kidney measures 98 x 42 mm, smaller area of scarring seen.",
        "Anechoic foci are seen. Right kidney: 98 mm.",
        "Anechoic foci are seen. Right kidney length is 98 mm.",
        "Anechoic foci are seen. Right kidney is 98 mm.",
        "Anechoic foci are seen. Kidneys: right 98 mm, left 101 mm.",
        "Right kidney measures 98 mm with a small area of scarring. The left one measures 101 mm.",
        "Anechoic foci are seen. Liver span 145 mm.",
        "Anechoic foci are seen. Spleen is 110 mm.",
        "No anechoic area is seen in the right kidney. The largest measures 45 mm.",
        "Anechoic area not seen. The largest measures 45 mm.",
        "Anechoic foci are seen in the right kidney. The largest measures 29 mm.",
        "Anechoic foci are seen in the left kidney. The largest measures 45 mm.",
        "Anechoic foci are seen in the liver. The largest measures 45 mm.",
        "Right kidney shows foci. Left kidney is normal. The largest measures 45 mm.",
      ])("the later findings leave the right renal cyst alert settled in %j", (line) => {
        expect(cystSettlement(line)?.state).toBe("settled");
      });

      test("a later focus does not reopen a calculus alert", () => {
        const line = "Anechoic foci are seen in the right kidney. The largest measures 45 mm.";
        expect(kidneySettlement(line, kidneyAlert)?.state).toBe("settled");
      });
    }

    test.each([
      "One measuring 29 mm is seen in the spleen.",
      "A 29 mm anechoic area is seen in the liver.",
      "Liver measures 145 mm.",
      "Anechoic foci are seen in the right kidney, the largest measuring 29 mm.",
      "Multiple lymph nodes are seen, the largest measuring 45 mm.",
      "One is 12 mm, the other one measures 29 mm.",
      "Two anechoic foci are seen in the right kidney. One is 12 mm, the other one measures 29 mm.",
      "Two anechoic foci are seen in the right kidney. One is 29 mm, the other one measures 12 mm.",
      "Anechoic foci are seen in the right kidney, the largest measuring 29 X 20 mm.",
      "Anechoic foci are seen in the right kidney, the largest measuring 2.9 cms.",
      "Liver: 29 X 20 mm, anechoic area.",
      "Liver: 2.9 cms, anechoic area.",
      "Two anechoic foci are seen in the right kidney. One is 12 mm, the other one measures 2.9 cms.",
      "Right kidney is normal in size and shows anechoic foci, the largest measuring 29 mm.",
      "Right kidney is normal in size and shows anechoic foci. One is 12 mm, the other one measures 29 mm.",
      "Anechoic foci are seen in the right kidney, largest measuring 29 mm.",
      "Two anechoic foci are seen in the right kidney. One is 12 mm and the other one measures 29 mm.",
      "Liver: 29 mm, anechoic area.",
      "2 more are seen in the liver. No free fluid. Liver measures 29 mm.",
      "Liver: 145 mm, no anechoic area.",
      "Liver: 145 mm, focal area of fatty sparing.",
      "Right kidney measures 98 mm.",
      "Right kidney measures 98 x 42 mm. Liver measures 145 mm.",
      "Liver measures 14.5 cm, similar area of fatty sparing.",
      "Right kidney measures 98 x 42 mm with a small area of scarring.",
      "Right kidney measures 98 mm and the left one 102 mm.",
      "Left kidney measures 102 mm, the right one 98 mm.",
      "The right kidney measures 98 mm, the left one measures 101 mm.",
      "Other solid organs are normal. Liver measures 145 mm.",
      "The other kidney is normal. Kidney measures 105 mm.",
      "Spleen measures 95 mm with one small splenunculus.",
      "No larger ones are seen. Liver measures 145 mm.",
      "Two probes were used. A 45 mm one gave clear views.",
      "Two calibration targets were checked. A 4 cm round one was visible.",
      "Liver: 145 mm\nFocal area of fatty sparing is seen.",
      "Spleen is 110 mm in length without any focal area.",
      "Right kidney measures 98 mm. The other one measures 102 mm.",
      "Liver: 145 mm in span, focal area of fatty sparing.",
      "Spleen: 110 mm in length without any focal area.",
      "Right kidney measures 98 mm. No focal area is seen. The left one measures 102 mm.",
      "Left ovary: 3.1 x 1.8 cms\nBoth adnexal areas are clear",
      "Both kidneys measure 98 mm, small area of scarring.",
      "Right kidney is 98 mm, the left one is 102 mm.",
      "Uterus is 75 x 40 x 35 mm, adnexal area is clear.",
      "Liver is 145 mm in span, one small calcified granuloma.",
      "Right kidney measures 98 mm. Cortical thickness is preserved. The left one measures 102 mm.",
    ])("a small finding or organ size leaves the cyst alert settled in %j", (line) => {
      expect(cystSettlement(line)?.state).toBe("settled");
    });

    test.each([
      "Of the probes, one measuring 45 mm is seen.",
      "Two probes were available. One measuring 45 mm was used.",
      "A 45 mm-sized one was selected from the gel pads.",
      "The markers were checked. A 4 cm-sized one was used.",
      "Calibration used a 45 mm-sized one.",
    ])("an equipment size leaves the cyst alert settled in %j", (line) => {
      expect(cystSettlement(cleared + line)?.state).toBe("settled");
      expect(cystSettlement(line)?.state).toBe("settled");
    });

    test.each([
      "Uterine fibroid measures 45 mm.",
      "Two uterine fibroids, the largest 45 mm.",
      "Liver measures 145 mm.",
      "Right kidney measures 98 x 42 mm. The left one measures 101 x 45 mm.",
      "Both ovaries are normal, the right one measures 32 x 20 mm.",
      "Both kidneys are normal. The lt. one measures 101 mm.",
      "Both kidneys are normal. The rt. one measures 98 mm.",
      "No foci are seen in either kidney. The left one measures 101 mm.",
      "The areas in both kidneys are normal. The right one measures 98 mm.",
      "Both kidneys are seen in normal position, the left one measures 101 mm.",
      "Both ovaries are identified in the pelvis, the right one measures 32 x 20 mm.",
      "Both kidneys are seen within the renal fossae, the rt. one measures 98 mm.",
      "Focal area of fatty sparing is seen in the liver. Right kidney measures 98 x 42 mm. The left one measures 101 x 45 mm.",
      "Visualised areas of the pancreas are unremarkable. Right kidney measures 98 mm. The left one measures 101 mm.",
      "Liver is fatty with focal areas of sparing. Right kidney measures 98 x 42 mm. The left one measures 101 x 45 mm.",
      "Right kidney measures 98 x 42 mm with a small area of scarring. The left one measures 101 x 45 mm.",
      "No calculus, hydronephrosis or focal lesion is seen in either kidney. Right kidney measures 98 x 42 mm. The left one measures 101 x 45 mm.",
      "Both adnexal areas are clear. Right ovary measures 32 x 20 mm. The left one measures 34 x 20 mm.",
      "Visualised areas of both kidneys are unremarkable. Right kidney measures 98 mm. The left one measures 101 mm.",
      "Left kidney shows a small focal area of scarring. Right kidney measures 98 x 42 mm. The left one measures 101 x 45 mm.",
      "A 5 mm echogenic focus is seen in the right kidney. Right ovary measures 32 x 20 mm. The left one measures 34 x 20 mm.",
      "Both kidneys are normal. The left one is seen in normal position measuring 101 mm.",
      "Right kidney is seen in the right renal fossa, measuring 98 x 42 mm. The left one is seen in the left renal fossa, measuring 101 x 45 mm.",
      "Both kidneys are normal. The left one is seen in the renal bed measuring 101 mm.",
      "No calculus, hydronephrosis or focal lesion is seen in either kidney. The left one measures 101 mm.",
      "Both adnexal areas are clear. The left one measures 34 x 20 mm.",
      "Visualised areas of both kidneys are unremarkable. The left one measures 101 mm.",
      "Both adnexal areas show no mass. The left one measures 34 x 20 mm.",
      "Both adnexal areas show no mass. Right ovary measures approximately 32 x 20 mm. The left one measures 34 x 20 mm.",
      "An echogenic focus is not seen in either kidney. The left one measures 101 mm.",
      "Both adnexal areas appear clear. The left one measures 34 x 20 mm.",
      "Both kidneys are normal. The left one is seen in its normal position measuring 101 mm.",
      "Both kidneys are normal. The left one is seen in their normal position measuring 101 mm.",
      "Foci are seen in both ovaries. Right ovary measures approximately 32 mm. The left one measures 34 mm.",
      "Both kidneys show no focal areas. The left one measures 101 mm.",
      "Both the kidneys are normal. The left one measures 101 mm.",
      "Both kidneys are normal in size and show no focal areas. The left one measures 101 mm.",
    ])("the cyst alert stays settled for %j", (line) => {
      expect(cystSettlement(cleared + line)?.state).toBe("settled");
    });

    if (field === "impression") {
      test("an intervening liver measurement keeps the split cyst size open", () => {
        expect(cystSettlement("Liver cyst 45\nLiver measures 14 mm.\nmm")).toBeUndefined();
      });
    }

    if (field !== "findings") {
      test.each([
        "No residual renal cyst is seen. Right kidney measures 98 mm.",
        "Right renal cyst 12 mm. Follow-up ultrasound after 6 months.",
        "Right renal cyst 12 mm, Bosniak 1.",
        "Right renal cyst 10 to 12 mm.",
        "Two right renal cysts, 10 and 12 mm.",
        "Right renal cyst, Bosniak 1, 12 mm.",
        "Liver measures 145 mm. Right renal cyst 12 mm. Follow-up ultrasound after 6 months.",
        "Liver measures 145 mm. Right renal cyst 12 mm, Bosniak 1.",
        "Right renal cyst 12 mm. Liver measures 145 mm.",
        "Liver measures 145 mm. " + smallCyst,
      ])("unrelated numbers leave the alert settled in %j", (text) => {
        expect(cystSettlement(text)?.state).toBe("settled");
      });
    }
  });

  test.each(["impression", "result"] as const)(
    "a measured reference in the follow-up %s keeps the alert open",
    (field) => {
      const text = cleared + "A larger four cm anechoic one.";
      const { current, visits } = afterNormalScan(field, text);
      expect(settleFinding(alert, current, visits)).toBeUndefined();
    },
  );

  test("a measured reference in the second study keeps the alert open", () => {
    const findings = cleared + "A larger 45 mm anechoic one.";
    const { current, visit } = kidneyStudies("Right kidney", findings);
    const first = { ...visit.studies[0]!, id: "first", findings: null };
    const combined = { ...visit, studies: [first, ...visit.studies] };
    expect(settleFinding(alert, current, [combined])).toBeUndefined();
  });

  test.each(["impression", "result"] as const)(
    "a written size in the follow-up %s keeps the alert open after a small measured reference",
    (field) => {
      const prefix = cleared + "A 12 mm one is seen in the liver. ";
      const small = afterNormalScan(field, prefix + "One measuring two cm is seen in the spleen.");
      const large = afterNormalScan(field, prefix + "One measuring four cm is seen in the spleen.");
      expect(settleFinding(alert, small.current, small.visits)?.state).toBe("settled");
      expect(settleFinding(alert, large.current, large.visits)).toBeUndefined();
    },
  );

  test.each(["A 45 mm one is seen in the liver.", "One measuring four cm is seen in the liver."])(
    "conflicting date orders prevent a delayed repeat from confirming %j",
    (text) => {
      const findings = cleared + text;
      const { current, visit } = kidneyStudies("Right kidney", findings);
      const normal = { ...visit, date: "2025-04-11" };
      const delayed = laterWith({
        reportId: "delayed",
        date: "2025-04-21",
        studies: [{ ...laterStudy!, ...kidneyAlert, id: "repeat", performedAt: "2025-04-01" }],
      });
      expect(settleFinding(alert, current, [delayed])?.state).toBe("confirmed");
      expect(settleFinding(alert, current, [normal, delayed])).toBeUndefined();
      const earlierScan = laterWith({
        reportId: "earlier-scan",
        date: "2025-04-22",
        studies: [{ ...visit.studies[0]!, id: "first", performedAt: "2025-03-30", findings: null }],
      });
      const clear = {
        ...normal,
        studies: [{ ...normal.studies[0]!, findings: cleared }],
      };
      expect(settleFinding(alert, current, [clear, delayed, earlierScan])?.state).toBe("settled");
      expect(settleFinding(alert, current, [normal, delayed, earlierScan])).toBeUndefined();
    },
  );

  test.each([
    "A larger 45 mm anechoic one",
    "A larger 4.5 cms one is seen in the liver.",
    "A smaller 30 mms one is seen in the liver.",
    "Larger ones up to 45 mm",
    "A larger four cm one",
    "The liver shows a 45 mm, thin walled, similar one.",
    "Other organs are normal. A 45 mm one is seen in the liver.",
    "A 45 mm one is seen in the liver. It is similar to the first.",
    "A smaller 2 x 3 cm round, thin-walled anechoic one.",
    "Identical ones measuring 4.5 x 2 cm.",
    "A smaller four and a half cm one.",
    "The liver shows 45 x 20 mm, smooth, round, identical ones.",
    "Other organs are normal. Two 3 cm ones are seen in the liver.",
    "A 4.5 cm one is seen in the liver. It is identical to the first.",
    "A larger 45 x 30 mm one is seen in the liver.",
    "A smaller 2 x 3 cm one is seen in the liver.",
    "An identical 2.5x3.1x2 cm one is seen in the liver.",
    "A 45 mm, thin walled, similar one in the liver.",
    "A four and a half cm, thin walled and similar one in the liver.",
    "A larger 45 mm x 30 mm one is seen in the liver.",
    "A larger 45 by 30 mm one is seen in the liver.",
    "A larger 45-mm one is seen in the liver.",
    "A larger, 45 x 30 mm one is seen in the liver.",
    "A larger (45 x 30 mm) one is seen in the liver.",
    "The other kidney is normal. A 45 mm one is seen.",
    "Other solid organs are normal. A 45 mm one is seen in the liver.",
    "A 45 mm, thin walled, similar one.",
    "Many more, a hundred and 45 (45) mm similar one.",
    "A 45 mm in the liver, thin walled, similar one.",
    "A 45 mm, in the liver, similar one.",
  ])("a measured reference to a previous cyst keeps the alert open in %j", (description) => {
    expect(kidneySettlement(cleared + description)).toBeUndefined();
    expect(kidneySettlement(description, cystAlert)).toBeUndefined();
    expect(kidneySettlement(description, kidneyAlert)?.state).toBe("settled");
  });

  test.each([
    ["Right kidney measures 98 x 42 mm. The left one measures 101 x 45 mm.", "settled"],
    ["Both ovaries are normal, the right one measures 32 x 20 mm.", "settled"],
    ["Right kidney measures 98 x 42 mm, smaller area of scarring seen.", "settled"],
    ["Liver measures 14.5 cm, similar area of fatty sparing.", "settled"],
    ["Liver measures 98 x 42 mm and 12 mm ones are seen.", "settled"],
    ["Liver measures about 145 mm, smaller areas of fatty sparing.", "settled"],
    ["Both kidneys are normal. The lt. one measures 101 mm.", "settled"],
    ["Both kidneys are normal. The rt. one measures 98 mm.", "settled"],
    ["Bilateral renal cysts. The left one measures 45 mm.", "open"],
    ["A 45 x 30 mm, similar focus is seen.", "open"],
    ["On the linear probe, one measuring 45 mm is seen in the liver.", "open"],
    ["In this clinical setting, one measuring 45 mm is seen in the liver.", "open"],
    ["One measuring 45 mm is seen in the right adnexa, tender on probe pressure.", "open"],
    ["Scanned with a 3.5 MHz probe. One measuring 45 mm is identified in the liver.", "open"],
    ["No soft markers. One measures 45 mm.", "open"],
    ["One is seen in the right kidney measuring 45 mm.", "open"],
    ["One is noted in the liver measuring 45 mm.", "open"],
    ["One is identified in right kidney measuring 45 mm.", "open"],
    ["One is seen in the right lower renal pole measuring 45 mm.", "open"],
    [
      "Both kidneys are normal. The left one measures 98 mm, a separate one measures 45 mm.",
      "open",
    ],
  ])("after a small cyst, %j leaves the alert %s", (input, expected) => {
    expect(kidneySettlement(cleared + input)?.state ?? "open").toBe(expected);
  });

  test.each([
    "Probe tenderness is noted. The liver shows 45 mm and 12 mm ones.",
    "Grey-scale imaging shows one measuring 45 mm.",
    "In the setting of pain, one measuring 45 mm is seen in the liver.",
    "Tumour markers are raised. One measures 45 mm.",
    "One measuring 45 mm is seen in the liver with probe tenderness.",
    "Probe tenderness. One measures four cm.",
    "One measuring approx. 45 mm is seen.",
    "One measured 45 mm.",
    "One measuring 45 to 50 mm is seen.",
    "One measuring 25 to 30 mm is seen.",
    "One measuring 4 to 2 cm is seen.",
    "One is seen in the liver measuring 45 mm.",
    "The liver shows 45 mm and 12 mm anechoic ones.",
    "The liver shows 45 and 12 mm ones.",
    "The liver shows 45 mm, 20 mm and 12 mm ones.",
    "The liver shows 45, 20 and 12 mm ones.",
    "45, 20 and 12 mm ones",
    "The liver shows 4.5 and 1.2 cm ones.",
    "The liver shows forty-five, twenty and twelve millimetres ones.",
    "The liver shows a four cm, approx. round, similar focus.",
    "A four cm, max. diameter, identical area is seen.",
    "Probe tenderness. Right kidney is normal. One measures four cm.",
    "One measuring up to 45 mm is seen in the liver.",
    "One measuring about 45 mm is seen in the liver.",
    "One measuring upto 45 mm is seen in the liver.",
    "One measures 45 mm.",
    "The largest one measures 45 mm.",
    "The liver shows a similar focus measuring 45 mm.",
    "On grey scale imaging one measuring 45 mm is seen in the liver.",
    "On gray scale imaging one measuring 45 mm is seen in the liver.",
    "Probe tenderness is noted. One measuring 45 mm is seen in the liver.",
    "Probe tenderness is noted. One measuring 45 mm is noted in the liver.",
    "Probe tenderness is noted. One measuring 45 mm is visualised in the liver.",
    "Probe tenderness is noted. One measuring 45 mm is visualized in the liver.",
    "A larger anechoic one measuring 45 mm is seen in the liver.",
    "One measuring 45 mm is seen in the liver.",
    sizedOne,
    "The liver shows 45 mm and 12 mm ones.",
    "The liver shows a 45 mm, thin walled, similar focus.",
    "A smaller round, thin-walled anechoic one measuring 4.5 x 2 cm is seen in the liver.",
    "An identical smooth one measuring four cm is seen in the liver.",
    "Ones measuring 12 x 30 mm are seen in the liver.",
    "One measuring four and a half cm is seen in the liver.",
    "A 2 x 3 cm-sized one is seen in the liver.",
    "Two four cm-sized ones are seen in the liver.",
    "The liver shows 12 mm and 45 mm ones.",
    "The liver shows four cm and two cm ones.",
    "The liver shows 3 x 2 cm and 12 mm ones.",
    "The liver shows a 4 cm, smooth, thin walled, identical area.",
    "The liver shows a four cm, round, thin-walled, smaller focus.",
  ])("a measured finding in %j keeps the cyst alert open", (description) => {
    expect(kidneySettlement(cleared + description)).toBeUndefined();
    expect(kidneySettlement(description, cystAlert)).toBeUndefined();
    expect(kidneySettlement(description, kidneyAlert)?.state).toBe("settled");
  });

  test("a similar lesion keeps the alert open even without a previous cyst", () => {
    const description = "The liver shows a 45 mm, thin walled, similar lesion.";
    expect(kidneySettlement(cleared + description)).toBeUndefined();
    expect(kidneySettlement(description)).toBeUndefined();
  });

  test("a later liver measurement preserves the existing result for larger ones", () => {
    const description = "No larger ones are seen. Liver measures 145 mm.";
    expect(kidneySettlement(cleared + description)).toBeUndefined();
    expect(kidneySettlement(description)?.state).toBe("settled");
  });

  const delayedSite = "Another is seen. It is thin walled. It is in the liver.";
  test.each([
    "2 more are seen in the liver." + liverSize,
    "Four more are seen in the liver. No free fluid. Liver measures 30 mm.",
    delayedSite + liverSize,
    "Many more are seen in the liver. The largest measures 45 mm.",
    "A couple more are seen in the liver, largest 45 mm.",
    "Another is seen. Spleen is bulky. It is in the liver. Liver measures 45 mm.",
    "Another is seen, away from the kidney. It is in the liver and measures 45 mm.",
    "Seven more are seen in the liver. Liver measures 45 mm.",
    "2 more views of the liver were obtained. A thin walled one is seen. It measures 45 mm.",
  ])("a large second cyst keeps the alert open in %j", (description) => {
    expect(kidneySettlement(cleared + description)).toBeUndefined();
    expect(kidneySettlement(description)?.state).toBe("settled");
  });

  test.each([
    "Liver measures 145 mm and shows a similar focus.",
    "Liver measures 145 mm and a thin walled, similar focus is seen.",
    "Right kidney measures 98 x 42 mm and shows a smaller area of scarring.",
    "Liver measures 145 mm, and no similar focus is seen.",
    "Liver measures 145 mm and 12 mm ones are seen.",
    "Liver is 145 mm sized with grade 1 fatty change.",
    "Segment one measuring 45 mm.",
    "Grade one, measuring 45 mm.",
    "Segment 4 and 2 cm ones are seen.",
    "No similar focus measuring 45 mm is seen.",
    "No larger one measuring 45 mm is seen.",
    "One measuring approx. 29 mm is seen.",
    "One measured 29 mm.",
    "One measuring 20 to 29 mm is seen.",
    "One is seen in the liver measuring 29 mm.",
    "The liver shows 29 mm and 12 mm anechoic ones.",
  ])("the scan settles with or without a prior cyst in %j", (description) => {
    expect(kidneySettlement(cleared + description)?.state).toBe("settled");
    expect(kidneySettlement(description)?.state).toBe("settled");
  });

  test.each([
    "The liver shows 29 and 12 mm ones.",
    "The liver shows 29 mm, 20 mm and 12 mm ones.",
    "The liver shows 29, 20 and 12 mm ones.",
    "The liver shows 29 mm and 1.2 cm ones.",
    "One measuring up to 29 mm is seen in the liver.",
    "One measuring about 29 mm is seen in the liver.",
    "One measuring upto 29 mm is seen in the liver.",
    "One measures 29 mm.",
    "The largest one measures 29 mm.",
    "The liver shows a similar focus measuring 29 mm.",
    "Of the probes, one measuring 45 mm is seen.",
    "One measuring four cm is visualised beside the probe.",
    "Segment 1 measuring 45 mm.",
    "Grade 1, measuring 45 mm.",
    "A larger anechoic one measuring 29 mm is seen in the liver.",
    "One measuring 2.9 cm is seen in the liver.",
    "A 29 mm-sized one is seen in the liver.",
    "The liver shows 29 mm and 12 mm ones.",
    "The liver shows a 29 mm, thin walled, similar focus.",
    "Liver measures 145 mm.",
    "Right kidney measures 98 x 42 mm.",
    "Two probes were available. One measuring 45 mm was used.",
    "A 45 mm-sized one was selected from the gel pads.",
    "The markers were checked. A 4 cm-sized one was used.",
    "Calibration used a 45 mm-sized one.",
    "One measuring 12 mm is seen in the liver. Liver measures 145 mm.",
    "One view was obtained. Liver measures 145 mm.",
    "A larger 29 mm anechoic one.",
    "Smaller ones up to 2.9 cm.",
    "An identical two cm one.",
    "The liver shows a 29 mm, thin walled, similar one.",
    "Other organs are normal. A 29 mm one is seen in the liver.",
    "A 2 x 1 cm one is seen in the liver. It is similar to the first.",
    "The liver measures 145 mm.",
    "Spleen measures 95 mm, a 12 mm one is seen in the liver.",
    "A larger 29 x 20 mm one is seen in the liver.",
    "A smaller 2 x 1 cm one in the liver. Spleen measures 45 mm.",
    "2 more are seen in the liver. Liver measures 29 mm.",
    "Four more are seen in the liver. Spleen measures 45 mm.",
    "A 29 mm, thin walled, similar one in the liver.",
    "Spleen measures 45 mm, a 12 mm, thin walled, similar one in the liver.",
    "Liver measures 45 mm and a thin walled, similar one is seen.",
    delayedSite + " Liver measures 29 mm.",
    delayedSite + " Spleen measures 45 mm.",
  ])("the alert settles without a large size for the second cyst in %j", (description) => {
    expect(kidneySettlement(cleared + description)?.state).toBe("settled");
  });

  test.each([
    "Similar is seen in",
    "Similar findings in",
    "Similar ones in",
    "A similar focus is seen in",
    "Second in",
    "The other is in",
    "Others are seen in",
    "Two more in",
    "One is also seen in",
    "A smaller one in",
    "A larger one in",
    "An identical one in",
    "A fourth in",
    "No calculus\nAnother is seen in",
    "Another is seen. It is in",
  ])("the alert stays open when %j links a cyst to the liver measurement", (reference) => {
    const findings = smallCyst + "\n" + reference + " the liver." + liverSize;
    expect(kidneySettlement(findings)).toBeUndefined();
  });

  test.each([
    "Right renal cyst 12 mm.\nAnother is seen in the liver.\nNo free fluid.\nLiver measures 45 mm.",
    "Right renal cyst 12 mm. A second is in the spleen. No free fluid. Spleen measures 3 cm.",
    cleared + "A similar\none in the liver.\nNo free fluid.\nLiver measures\nfour cm.",
    cleared + "Another one in the Lt. kidney. No free fluid. Left kidney measures 30 mm.",
    "Renal cyst 12 mm. A second one in the\nuterus. No free fluid. Uterus measures 15 x 32 mm.",
    "Renal cyst 12 mm. Another in liver. A third in spleen. No free fluid. Liver measures 40 mm.",
    "Renal cyst 12 mm. No free fluid. An additional one in liver. Liver is normal. Liver measures 35 mm.",
    "Right renal cyst 12 mm and another in liver. Right kidney and liver are normal. Liver measures 35 mm.",
    "Renal cyst 12 mm. Similar finding in liver. No free fluid. Liver measures 30 mm.",
    "Renal cyst 12 mm. Second one in spleen. No free fluid. Spleen measures 31 mm.",
    "Renal cyst 12 mm. One more in liver. No free fluid. Spleen measures 20 mm. Liver measures 3 cm.",
    smallCyst + "\nNo free fluid.\nAnother is seen in the liver\nLiver measures 45 mm.",
    cleared + "Another in the liver measures 45 mm.",
    cleared + "Another in the liver, 45 mm.",
    cleared + "Another 45 mm one in the liver.",
    cleared + "Another is seen. It measures 45 mm.",
    cleared + "Another in the liver. It is simple. It measures 45 mm.",
    "No calculus\nRight renal cyst.\nAnother is seen in the liver.\nNo free fluid.\nLiver measures 45 mm.",
    cleared + "A 45 mm similar one in the liver.",
    cleared + "A larger 45 mm one in the liver.",
    cleared + "Three more in the liver. Liver measures 45 mm.",
    cleared + "A few more in the liver. Liver measures 45 mm.",
    cleared + "Several more in the liver. Liver measures 45 mm.",
    cleared + "A number more in the liver. Liver measures 45 mm.",
    smallCyst + "\nLiver. Another is seen here." + liverSize,
    smallCyst + "\nAnother is seen in the liver.\nRight kidney is normal.\nIt measures 45 mm.",
    cleared + "Another in liver. Liver.\nIt measures 45 mm.",
    cleared + "Another in liver. Liver size.\n45 mm.",
    cleared + "Another in liver. Liver max. diameter 45 mm.",
    cleared + "Another in liver. Liver dia. 45 mm.",
    cleared + "Another in liver. Liver diam. 45 mm.",
    smallCyst + "\nAnother in seg. VI of liver." + liverSize,
    cleared + "Another in myometrium. Spleen measures 20 mm. Uterus measures 45 mm.",
    cleared + "Liver. Another in the lower pole. Spleen measures 20 mm. Kidney measures 45 mm.",
  ])("a later size for the second cyst's organ keeps the alert open in %j", (findings) => {
    expect(kidneySettlement(findings)).toBeUndefined();
  });

  test.each([
    "the right lobe",
    "the left lobe",
    "the caudate lobe",
    "segment VI",
    "segment VII",
    "seg. IVb",
    "segment 4a",
  ])("a reference to %s links the cyst to a later liver size", (location) => {
    const findings =
      cleared + "Another in " + location + ". Spleen measures 20 mm. Liver measures 45 mm.";
    expect(kidneySettlement(findings)).toBeUndefined();
  });

  test.each(["A 45 mm one is seen.", "One measuring 45 mm is seen."])(
    "a left scan carries the kidney site into %j and keeps the right alert open",
    (description) => {
      const prefix = "Left renal cyst 12 mm. Left kidney is normal. ";
      const small = kidneyStudies("Left kidney", prefix + description.replace("45", "29"));
      const large = kidneyStudies("Left kidney", prefix + description);
      expect(settleFinding(alert, small.current, [small.visit])?.state).toBe("settled");
      expect(settleFinding(alert, large.current, [large.visit])).toBeUndefined();
    },
  );

  test("an unnamed measurement on a left scan can keep a right kidney alert open", () => {
    const findings =
      "Left renal cyst 12 mm.\nLeft kidney is normal.\nAnother in the right kidney.\nIt measures 45 mm.";
    const { current, visit } = kidneyStudies("Left kidney", findings);
    expect(settleFinding(alert, current, [visit])).toBeUndefined();
  });

  test.each([
    "Right renal cyst 12 mm. Another in liver. No free fluid.",
    "Right renal cyst 12 mm. Another in liver. No free fluid. Liver measures 29 mm.",
    "Right renal cyst 12 mm. Another in liver. No free fluid. Spleen measures 45 mm.",
    "Another in liver. No free fluid. Liver measures 45 mm.",
    "No renal cyst. Another in liver. No free fluid. Liver measures 45 mm.",
    "Right renal cyst 12 mm. No free fluid. Liver measures 45 mm. Another in liver.",
    smallCyst + "\nNo other finding in the liver.\nNo free fluid.\nLiver measures 145 mm.",
    smallCyst + "\nNo further finding in the liver.\nNo free fluid.\nLiver measures 145 mm.",
    smallCyst + "\nLiver shows no additional finding.\nNo free fluid.\nLiver measures 145 mm.",
    smallCyst + "\nWithout another in liver.\nNo free fluid.\nLiver measures 145 mm.",
    cleared + "Another in spleen. No other finding in the liver. Liver measures 145 mm.",
    cleared + "Liver measures 45 mm and another is seen in the liver.",
    cleared + "Liver measures 45 mm, another is seen in the liver.",
    cleared + "Other organs are normal. Liver measures 145 mm.",
    cleared + "Other viscera are normal. Liver measures 145 mm.",
    cleared + "Other structures are normal. Liver measures 145 mm.",
  ])("a normal scan settles without a later large size linked to a cyst in %j", (findings) => {
    expect(kidneySettlement(findings)?.state).toBe("settled");
  });

  function timingCase(field: string, shape: string) {
    const text = "".padEnd(20_000, shape);
    if (field === "impression" || field === "result") return afterNormalScan(field, text);
    const { current, visit } = kidneyStudies("Left kidney", text);
    if (field === "all") {
      visit.studies[1] = { ...visit.studies[1]!, impression: text, result: text };
    }
    return { current, visits: [visit] };
  }

  const repeatedSizes =
    "Abdomen pelvis KUB kidney ureter bladder gallbladder liver pancreas spleen " +
    "adrenal ovary adnexa uterus prostate breast chest lung pleura heart echo pericardium " +
    "mediastinum neck thyroid carotid head brain skull sinus orbit whole body hip foot limb " +
    "arm leg knee shoulder ankle wrist hand 3cm one; ";

  test.each([
    ...["findings", "impression"].flatMap((field) =>
      [
        "One measuring 29 mm. ",
        "one measures 3cm: ",
        "29 mm, thin, one; ",
        "Right kidney measures 98 mm. The left one measures 29 mm. ",
        "Anechoic foci are seen in the right kidney, the largest measuring 29 mm. ",
        "One is 12 mm, the other one measures 29 mm. ",
        "2 more are seen in the liver. No free fluid. Liver measures 29 mm. ",
        "Liver: 29 mm, anechoic area. ",
      ].map((shape) => [field, shape, "cyst"]),
    ),
    ["findings", "right kidney measures 29 mm ", "cyst"],
    ["impression", cleared + "One measuring 29 mm is seen in the spleen. Spleen length 95 mm. "],
    ["findings", cleared + overlappingSizes + " "],
    ["result", cleared + "Anechoic foci in both kidneys. The left one measures 29 mm. 95 mm. "],
    ["findings", cleared + "The right one measuring 29 mm is seen in the right kidney. "],
    ["findings", "Left renal cyst 45 mm.\nNo calculus\n"],
    ["findings", "No renal cyst\n"],
    ["findings", "Rt. renal cyst.\nNo calculus\n"],
    ["findings", "Renal cyst.\nNo calculus\n"],
    ["findings", "Left renal cyst 45 mm\n"],
    ["findings", "Left renal cyst 45 mm "],
    ["findings", "Renal cyst.\nNo free fluid.\n"],
    ["findings", "Renal cyst 12 mm. Another in liver. No free fluid. Liver measures 29 mm."],
    ["findings", "Cyst. Another. Liver. Four cm. Similar. Kidney. 45 mm. "],
    ["findings", "Cyst 12 mm. " + ",".repeat(19_900) + " similar one."],
    ["findings", "Cyst 12 mm. " + "a,".repeat(9_900) + " similar one."],
    ["findings", "Cyst 12 mm. A 29 mm, thin walled, one, one, one, one, one. "],
    ["findings", cleared + "One measuring 29 mm. A 29 mm, round, thin walled, similar focus. "],
    ["findings", cleared + "The liver shows 29 and 12 mm ones. 29, 20 and 12 mm ones. "],
    ["findings", cleared + "29 mm, 20 mm and 12 mm ones. One measuring up to 29 mm. "],
    ["findings", cleared + "The largest one measures 29 mm. A similar focus measuring 29 mm. "],
    ["findings", cleared + "Probe tenderness. On grey scale imaging one measuring 29 mm is seen. "],
    ["findings", cleared + "One measuring about two cm. One measuring upto 29 mm. "],
    ["findings", cleared + "29 mm, thin, thin, thin, thin, thin, thin, thin, thin, similar view. "],
    ["findings", ("Cyst 12 mm. " + repeatedSizes).padEnd(20_000, "3cm; ")],
    ["findings", (cleared + repeatedSizes).padEnd(20_000, "3cm; ")],
    [
      "findings",
      "Cyst 12 mm. A 29 mm," +
        " thin,".repeat(500) +
        " similar one. A larger 2 x 1 cm one. Four more. It is simple. Liver measures 29 mm. ",
    ],
    ["findings", "Right renal cyst.\nRight kidney is normal.\n"],
    ["findings", "cyst\n"],
    ["findings", "cyst " + "one measures 3cm hip ".repeat(952)],
    ["findings", "Cyst 12 mm. " + "9 and 9cm ones ".repeat(1330)],
    [
      "findings",
      "Left renal cyst 12 mm. Left kidney is normal. " + "one measures 3cm: ".repeat(1100),
    ],
    ["findings", "four cm\n"],
    ["findings", "four cm cyst "],
    ["findings", "Uterus measures 80 mm.\nRenal cyst 12 mm.\n"],
    ["impression", "Right renal cyst of four cm.\n"],
    ["all", "four cm cyst.\n"],
    ["findings", "one hundred and twenty "],
    ["findings", "cyst two point five "],
  ])(
    "20,000 characters of %s repeating %j take under 2000 ms on a CI runner with coverage",
    (field, shape, kind) => {
      const { current, visits } = timingCase(field, shape);
      if (kind === "cyst") current.studies[0] = { ...current.studies[0]!, ...cystAlert };
      const start = Date.now();
      settleFinding(alert, current, visits);
      expect(Date.now() - start).toBeLessThan(2000);
    },
  );

  test("a digit size beyond 20,000 impression characters keeps the alert open", () => {
    const text = repeatedFindings("Normal study.\n", 20_000) + "\nOne measuring 45 mm.";
    const { current, visits } = afterNormalScan("impression", text);
    expect(settleFinding(alert, current, visits)).toBeUndefined();
  });

  test("a cyst size in words beyond 20,000 impression characters keeps the alert open", () => {
    const text = repeatedFindings("Normal study.\n", 20_000) + "\nRight renal cyst of four cm.";
    const { current, visits } = afterNormalScan("impression", text);
    expect(settleFinding(alert, current, visits)?.state).not.toBe("settled");
  });

  test.each([
    { length: 19_999, expected: "settled" },
    { length: 20_000, expected: "settled" },
    { length: 20_001, expected: "open" },
  ])("the alert is $expected for $length characters of clear findings", ({ length, expected }) => {
    const findings = repeatedFindings("Normal study.\n", length);
    const { current, visit } = kidneyStudies("Right kidney", findings);
    expect(settleFinding(alert, current, [visit])?.state ?? "open").toBe(expected);
  });

  test.each([
    {
      region: "Right kidney",
      findings: "Right renal cyst. No hydronephrosis in the Lt. kidney. Diameter 45 mm.",
    },
    {
      region: "Left kidney",
      findings: "Left renal cyst.\nNo calculus\nRenal cyst.\nDiameter 45 mm.",
    },
    { region: "Left kidney", findings: "Left renal cyst.\nRenal cyst.\nDiameter 45 mm." },
    { region: "Left kidney", findings: "Left renal cyst.\nAnother renal\ncyst.\nDiameter 45 mm." },
    { region: "Left kidney", findings: "Right renal\ncyst.\nDiameter 45 mm." },
    {
      region: "Left kidney",
      findings: "Left renal cyst.\nRenal cyst.\nNo calculus\nDiameter 45 mm.",
    },
    {
      region: "Left kidney",
      findings:
        "Left renal cyst.\nRenal cyst.\nNo calculus\nIt measures 45 mm.\nNo hydronephrosis.",
    },
    {
      region: "Left kidney",
      findings: "Renal cyst.\nNo calculus\nDiameter 45 mm\nNo left hydronephrosis.",
    },
    {
      earlierScan: kidneyAlert,
      region: "Left kidney",
      findings:
        "Left renal cyst 12 mm.\nRenal cyst 45 mm, larger than left.\nIt has a thin wall.\nUrinary bladder is partly filled.",
    },
    {
      earlierScan: { bodyRegion: "Right hip", impression: "Right femoral head lesion." },
      region: "Left hip",
      findings:
        "Left femoral\nhead cyst 45 mm.\nRight side is similar\nNo effusion\nPelvis is intact.",
    },
  ])(
    "the right-side alert stays open after $region ($findings)",
    ({ region, findings, earlierScan }) => {
      const { current, visit } = sideStudies(region, findings, earlierScan);
      expect(settleFinding(alert, current, [visit])).toBeUndefined();
    },
  );

  test.each(clear)(
    "the alert is $expected after $answer ($detail, $findings)",
    ({
      region = "Pelvis",
      scan: name,
      alert: impression = "Right mass.",
      answer,
      detail,
      findings,
      withoutSize,
      prior,
      olderScan,
      expected,
    }) => {
      const scan =
        region === "ECG"
          ? { kind: "ecg", bodyRegion: null }
          : { kind: "ultrasound", bodyRegion: region };
      const studies = [{ ...earlierStudy!, ...scan, impression }];
      const match = {
        ...laterStudy!,
        ...scan,
        bodyRegion: name === undefined ? scan.bodyRegion : name,
        impression: answer,
        result: detail ?? null,
        findings: findings ?? null,
        performedAt: olderScan ? "2025-03-01" : null,
      };
      const visit = laterWith({ studies: [match] });
      const normal = laterWith({
        date: "2025-03-10",
        reportId: "prior",
        studies: [{ ...laterStudy!, ...scan, impression: "Normal study." }],
      });
      if (withoutSize) {
        const control = laterWith({ studies: [{ ...match, findings: withoutSize }] });
        expect(settleFinding(alert, { ...earlier, studies }, [control])?.state).toBe("settled");
      }
      const visits = prior ? [normal, visit] : [visit];
      const result = settleFinding(alert, { ...earlier, studies }, visits);
      expect(result?.state ?? "open").toBe(expected);
      if (expected === "settled") expect(alertLine([answer, detail])).toBeUndefined();
    },
  );

  test.each(quotes)("$name", ({ region, alert: impression, scan, answer, expected }) => {
    const studies = [{ ...earlierStudy!, bodyRegion: region, impression }];
    const match = { ...laterStudy!, bodyRegion: scan, impression: answer };
    const visit = laterWith({ studies: [match] });
    const result = settleFinding(alert, { ...earlier, studies }, [visit]);
    if (expected) expect(result).toMatchObject(expected);
    else expect(result).toBeUndefined();
  });

  const repeat = { ...laterStudy!, ...scans.repeat };
  const normal = { ...laterStudy!, performedAt: repeat.performedAt };

  test("a later report repeating the mass on an older scan prevents settlement", () => {
    const first = laterWith({ studies: [normal] });
    const studies = [{ ...repeat, performedAt: "2025-03-05" }];
    const last = laterWith({ reportId: "last", date: "2025-04-02", studies });
    expect(settleFinding(alert, earlier, [first, last])).toBeUndefined();
  });

  test("a report that says only See findings cannot override a repeat in report order", () => {
    const first = laterWith({ studies: [normal] });
    const studies = [{ ...repeat, performedAt: "2025-03-05" }];
    const second = laterWith({ reportId: "second", date: "2025-04-02", studies });
    const last = laterWith({ reportId: "last", date: "2025-04-03" }, "See findings.");
    expect(settleFinding(alert, earlier, [first, second, last])).toBeUndefined();
  });

  test("a pelvic nodule on the first scan prevents a second normal scan from settling", () => {
    const nodule = { ...repeat, impression: "A pelvic nodule.", performedAt: "2025-03-01" };
    const visit = laterWith({ studies: [nodule, normal] });
    expect(settleFinding(alert, earlier, [visit])).toBeUndefined();
  });

  test("two normal ECGs without printed regions in one report leave the alert open", () => {
    const ecg = { kind: "ecg", bodyRegion: null };
    const studies = [{ ...earlierStudy!, ...ecg, impression: "ST elevation." }];
    const clear = { ...laterStudy!, ...ecg, impression: "Normal ECG." };
    const visit = laterWith({ studies: [clear, { ...clear, id: "second-ecg" }] });
    expect(settleFinding(alert, { ...earlier, studies }, [visit])).toBeUndefined();
  });

  const abdomen = laterWith({
    studies: [{ ...laterStudy!, bodyRegion: "Abdomen", impression: "Normal abdomen." }],
  });

  test("a normal scan of another region leaves the alert open", () => {
    const studies = [{ ...laterStudy!, ...scans.otherRegion }];
    expect(settleFinding(alert, earlier, [laterWith({ studies })])).toBeUndefined();
  });

  test("a second scan that repeats the alert wins over a normal scan in the same report", () => {
    const visit = laterWith({ studies: [normal, repeat] });
    expect(settleFinding(alert, earlier, [visit])).toMatchObject({
      state: "confirmed",
      later: repeat.impression,
    });
  });

  test("a delayed report of an older normal scan preserves the newer confirmation", () => {
    const { reportId, date, performedAt } = scans.delayed;
    const first = laterWith({ studies: [repeat] });
    const last = laterWith({ reportId, date, studies: [{ ...laterStudy!, performedAt }] });
    expect(settleFinding(alert, earlier, [first, last])).toMatchObject({
      state: "confirmed",
      date: repeat.performedAt,
      reportId: first.reportId,
    });
  });

  test("a normal scan before the alert scan leaves the alert open", () => {
    const studies = [{ ...laterStudy!, ...scans.beforeAlert }];
    expect(settleFinding(alert, earlier, [laterWith({ studies })])).toBeUndefined();
  });

  test("a repeat wins across reports even when the same-day normal report comes last", () => {
    const first = laterWith({ studies: [repeat] });
    const last = laterWith({ reportId: "normal", studies: [normal] });
    expect(settleFinding(alert, earlier, [first, last])).toMatchObject({
      state: "confirmed",
      reportId: first.reportId,
    });
  });

  test("a different alert blocks a same-day settlement and preserves an earlier confirmation", () => {
    const other = { ...laterStudy!, id: "other", impression: "A pelvic nodule." };
    const visit = laterWith({ studies: [laterStudy!, other] });
    expect(settleFinding(alert, earlier, [visit])).toBeUndefined();
    const first = laterWith({ reportId: "first", studies: [repeat] });
    expect(settleFinding(alert, earlier, [first, visit])?.reportId).toBe("first");
  });

  test("a repeat without a region removes an older settlement without confirming the alert", () => {
    const studies = [{ ...repeat, bodyRegion: null, performedAt: null }];
    const last = laterWith({ reportId: "unknown", date: "2025-04-01", studies });
    expect(settleFinding(alert, earlier, [later, last])).toBeUndefined();
  });

  test("a repeat outside the wanted region blocks and clears settlement without confirming", () => {
    const outside = { ...laterStudy!, ...scans.outside, id: "outside" };
    const last = laterWith({ date: "2025-04-01", reportId: "outside", studies: [outside] });
    expect(settleFinding(alert, earlier, [later, last])).toBeUndefined();
    const sameDay = laterWith({
      studies: [normal, { ...outside, performedAt: normal.performedAt }],
    });
    expect(settleFinding(alert, earlier, [sameDay])).toBeUndefined();
  });

  test("a different alert on a later scan clears a settlement", () => {
    const last = laterWith({ date: "2025-04-01", reportId: "other" }, "A pelvic nodule.");
    expect(settleFinding(alert, earlier, [later, last])).toBeUndefined();
  });

  test("a repeat without a region preserves an earlier confirmation", () => {
    const first = laterWith({ studies: [repeat] });
    const studies = [{ ...laterStudy!, bodyRegion: null, impression: repeat.impression }];
    const last = laterWith({ reportId: "last", studies });
    expect(settleFinding(alert, earlier, [first, last])).toMatchObject({
      state: "confirmed",
      reportId: first.reportId,
    });
  });

  test("a confirmation quotes the first matching alert and keeps the original subject", () => {
    const mass = "A mass in the right adnexa.";
    const study = { ...earlierStudy!, result: "A liver lesion.", impression: mass };
    const current = { ...earlier, studies: [{ ...study, bodyRegion: "Abdomen and pelvis" }] };
    const visit = laterWith({ studies: [repeat] });
    expect(settleFinding(alert, current, [visit])).toMatchObject({
      state: "confirmed",
      earlier: mass,
      subject: study.result,
    });
  });

  test("each alert sentence contributes regions and a partial scan can only confirm", () => {
    const study = { ...earlierStudy!, bodyRegion: "Abdomen and pelvis", result: "A liver lesion." };
    const current = { ...earlier, studies: [study] };
    expect(settleFinding(alert, current, [later])).toBeUndefined();
    expect(settleFinding(alert, current, [abdomen])).toBeUndefined();
    const partial = laterWith({ studies: [repeat] });
    expect(settleFinding(alert, current, [partial])?.state).toBe("confirmed");
  });

  test("the head of the pancreas leaves all regions of the abdominal scan in scope", () => {
    const impression = "A mass in the head of the pancreas.";
    const studies = [{ ...earlierStudy!, bodyRegion: "Abdomen", impression }];
    expect(settleFinding(alert, { ...earlier, studies }, [abdomen])?.state).toBe("settled");
  });

  test("a normal ultrasound without a region leaves the alert open", () => {
    const studies = [{ ...laterStudy!, bodyRegion: null }];
    expect(settleFinding(alert, earlier, [laterWith({ studies })])).toBeUndefined();
  });

  test("studies without a modality must have the same kind to settle an alert", () => {
    const current = { ...earlier, studies: [{ ...earlierStudy!, kind: "pathology" }] };
    const followUp = (kind: string) => laterWith({ studies: [{ ...laterStudy!, kind }] });
    expect(settleFinding(alert, current, [followUp("examination")])).toBeUndefined();
    expect(settleFinding(alert, current, [followUp("pathology")])?.state).toBe("settled");
  });

  test("a same-day ECG can settle an alert without a printed region", () => {
    const ecg = { kind: "ecg", bodyRegion: null };
    const studies = [{ ...earlierStudy!, ...ecg, impression: "ST elevation." }];
    const clear = { ...laterStudy!, ...ecg, impression: "Normal ECG." };
    const visit = laterWith({ date: earlier.date, studies: [clear] });
    expect(settleFinding(alert, { ...earlier, studies }, [visit])?.state).toBe("settled");
  });
});

describe("settleFinding", () => {
  test("a linked study with null impression and result leaves the alert open", () => {
    expect(settleFinding(alert, earlier, [emptyVisit])).toBeUndefined();
  });

  test("a linked study with no impression or result fields leaves the alert open", () => {
    const { id, kind, bodyRegion, measurements } = emptyStudy;
    const study = { id, kind, bodyRegion, measurements } as VisitStudy;
    expect(settleFinding(alert, earlier, [{ ...emptyVisit, studies: [study] }])).toBeUndefined();
  });

  test.each(["", " \n\t "])("a study with %j in both fields leaves the alert open", (text) => {
    const studies = [{ ...emptyStudy, impression: text, result: text }];
    expect(settleFinding(alert, earlier, [{ ...emptyVisit, studies }])).toBeUndefined();
  });

  test("a linked study with only measurements leaves the alert open", () => {
    const measurements = [{ key: "uterus_length", value: 7, unit: "cm", status: null }];
    const studies = [{ ...emptyStudy, measurements }];
    expect(settleFinding(alert, earlier, [{ ...emptyVisit, studies }])).toBeUndefined();
  });

  test("an empty third study preserves the confirmation from the second report", () => {
    const repeat = laterWith({}, "A 4.0 x 3.0 cm mass in the right adnexa persists.");
    expect(settleFinding(alert, earlier, [repeat, emptyVisit])).toMatchObject({
      state: "confirmed",
      reportId: repeat.reportId,
    });
  });

  test("an empty third study preserves the settlement from the second report", () => {
    expect(settleFinding(alert, earlier, [later, emptyVisit])).toMatchObject({
      state: "settled",
      reportId: later.reportId,
    });
  });

  test("a negative result alone settles the alert", () => {
    const result = "No adnexal mass is seen.";
    const studies = [{ ...emptyStudy, result }];
    expect(settleFinding(alert, earlier, [{ ...emptyVisit, studies }])).toMatchObject({
      state: "settled",
      later: result,
    });
  });

  test("a linked later study with a normal impression settles the alert", () => {
    expect(settleFinding(alert, earlier, [later])).toMatchObject({
      state: "settled",
      reportId: later.reportId,
      date: "2025-03-24",
      earlier: "A 4.2 x 3.1 cm complex mass in the right adnexa.",
      later: "No adnexal mass is seen.",
    });
  });

  test("a linked later study that prints the same alert confirms it", () => {
    const repeat = laterWith({}, "A 4.0 x 3.0 cm mass in the right adnexa persists.");
    expect(settleFinding(alert, earlier, [repeat])?.state).toBe("confirmed");
  });

  test("a linked later study with a different alert leaves the alert open", () => {
    const other = laterWith({}, "A 5 mm calculus in the right kidney.");
    expect(settleFinding(alert, earlier, [other])).toBeUndefined();
  });

  test("a later study that is not linked leaves the alert open", () => {
    expect(settleFinding(alert, earlier, [laterWith({ linked: false })])).toBeUndefined();
  });

  test("the latest linked study decides", () => {
    const third = laterWith(
      { reportId: "third", date: "2025-05-01" },
      "A 4.1 cm mass in the right adnexa.",
    );
    expect(settleFinding(alert, earlier, [later, third])).toMatchObject({
      state: "confirmed",
      reportId: "third",
    });
  });

  test("a repeat of a marker within 30 days drives its status, linked or not", () => {
    const risk = { kind: "risk" as const, citedKeys: ["tsh"], citedStudyIds: [] };
    const soon = laterWith({ date: "2025-03-05", linked: false });
    expect(settleFinding(risk, earlier, [soon])).toMatchObject({
      state: "settled",
      earlier: "6.1 µIU/mL with risk status",
      later: "2.1 µIU/mL with optimal status",
      severity: "optimal",
    });
    expect(settleFinding(risk, earlier, [later])).toBeUndefined();
  });

  test("in a weekly history a risk value still settles, an optimal value does not", () => {
    const soon = laterWith({ date: "2025-03-05", linked: false });
    const risk = { kind: "risk" as const, citedKeys: ["tsh"], citedStudyIds: [] };
    expect(settleFinding(risk, earlier, [soon], 7)?.state).toBe("settled");
    const optimal = {
      ...earlier,
      markers: earlier.markers.map((row) =>
        row.markerKey === "tsh" ? { ...row, value: 2.4, status: "optimal" as const } : row,
      ),
    };
    const change = { kind: "change" as const, citedKeys: ["tsh"], citedStudyIds: [] };
    expect(settleFinding(change, optimal, [soon], 7)).toBeUndefined();
    expect(settleFinding(change, optimal, [soon], 60)?.state).toBe("settled");
  });
});

describe("buildFindings with a later report", () => {
  test("an empty linked study keeps the alert first with its headline and doctor question", () => {
    const open = buildFindings(earlier, [], []);
    const { findings, headline, doctorQuestions } = buildFindings(earlier, [], [], [emptyVisit]);
    expect(findings[0]).toMatchObject({ kind: "study_alert", rank: 0 });
    expect(findings[0]?.settlement).toBeUndefined();
    expect(headline).toBe(open.headline);
    expect(doctorQuestions).toContain(open.findings[0]?.askDoctor);
  });

  test("the settled alert leaves the top findings, the headline and the questions", () => {
    const open = buildFindings(earlier, [], []);
    expect(open.findings[0]).toMatchObject({ kind: "study_alert", rank: 0 });
    expect(open.headline?.startsWith(alertHeadlineStart)).toBe(true);

    const { findings, headline, doctorQuestions } = buildFindings(earlier, [], [], [later]);
    const settled = findings.find(({ kind }) => kind === "study_alert");
    expect(findings.at(-1)).toBe(settled);
    expect(settled).toMatchObject({
      settlement: { state: "settled" },
      fallback: "Settled by the report of 24 Mar 2025.",
    });
    expect(settled?.askDoctor).toBeUndefined();
    expect(settled?.note).toBeUndefined();
    expect(settled?.facts).toContain(
      "Write that the report of 24 Mar 2025 settles it. Do not write about it as a current result.",
    );
    expect(headline).toBeUndefined();
    expect(doctorQuestions.some((question) => question.includes("adnexa"))).toBe(false);
  });

  test("a confirmed alert stays first with the later line in its facts", () => {
    const repeat = laterWith({}, "A 4.0 x 3.0 cm mass in the right adnexa persists.");
    const { findings, headline } = buildFindings(earlier, [], [], [repeat]);
    expect(findings[0]).toMatchObject({ kind: "study_alert", settlement: { state: "confirmed" } });
    expect(findings[0]?.facts.at(-1)).toBe(
      "The report of 24 Mar 2025 repeats it. It reads: A 4.0 x 3.0 cm mass in the right adnexa persists.",
    );
    expect(headline).toBeDefined();
  });
});

test.each(["optimal", "watch"] as const)(
  "a later %s row cannot settle a different printed repeat",
  (status) => {
    const marker = {
      markerKey: "systolic_bp",
      value: 115,
      unit: "mmHg",
      valueText: null,
      calibratedLow: null,
      calibratedHigh: 120,
      status: "optimal" as const,
    };
    const finding = {
      kind: "risk" as const,
      title: "Systolic blood pressure 164 mmHg has risk status",
      citedKeys: ["systolic_bp"],
      citedStudyIds: [],
    };
    const original = { ...earlier, date: "2025-02-10", markers: [marker] };
    const next = { ...later, date: "2025-02-20", markers: [{ ...marker, status }] };
    expect(settleFinding(finding, original, [next])).toBeUndefined();
  },
);

describe("sample adequacy", () => {
  const scan = { kind: "pathology", bodyRegion: "Breast" };
  const studies = [{ ...earlierStudy!, ...scan, impression: "Right breast mass." }];
  const current = { ...earlier, studies };

  function state(adequacy: string | null, impression = "Normal study.") {
    const match = { ...laterStudy!, ...scan, adequacy, impression };
    return settleFinding(alert, current, [laterWith({ studies: [match] })])?.state;
  }

  test.each([
    "Inadequate",
    "Inadequate for evaluation",
    "Unsatisfactory for evaluation",
    "Insufficient material",
    "Not adequate",
    "Less than adequate",
    "Suboptimal",
    "Scant cellularity",
    "Satisfactory for evaluation but limited by blood",
    "Adequate. Repeat advised.",
    "Partially adequate",
    "Unknown",
    "अपर्याप्त",
    "Satisfactory\nbut limited",
  ])("%j prevents an otherwise clear study from settling the alert", (adequacy) => {
    expect(state(null)).toBe("settled");
    expect(state(adequacy)).toBeUndefined();
  });

  test.each([
    "  ",
    "Satisfactory",
    "Adequate",
    "Adequate for evaluation",
    "Smear is satisfactory for evaluation.",
    "Specimen is adequate",
    "Sample is satisfactory",
    "Satisfactory for evaluation; endocervical/transformation zone component present",
  ])("%j permits a clear result", (adequacy) => {
    expect(state(adequacy)).toBe("settled");
  });

  test("a positive finding in an inadequate study can still reopen a settlement", () => {
    const normal = { ...laterStudy!, ...scan, impression: "Normal study.", adequacy: null };
    const first = laterWith({ studies: [normal] });
    const conflict = { ...normal, adequacy: "Inadequate", findings: "A 4 cm mass persists." };
    const next = laterWith({ date: "2025-03-25", reportId: "next", studies: [conflict] });
    expect(settleFinding(alert, current, [first])?.state).toBe("settled");
    expect(settleFinding(alert, current, [first, next])).toBeUndefined();
  });

  test("an inadequate sample can still confirm a finding", () => {
    expect(state("Inadequate", "Right breast mass.")).toBe("confirmed");
  });
});

describe("held counts after a neutrophil repeat", () => {
  const markerKey = "neutrophils_abs";
  const finding = { kind: "risk" as const, citedKeys: [markerKey], citedStudyIds: [] };
  const low = {
    markerKey,
    value: 0.6,
    valueText: null,
    unit: "10^3/µL",
    calibratedLow: 2,
    calibratedHigh: 7,
    status: "risk" as const,
  };
  const current = { date: "2026-01-01", markers: [low], studies: [], labName: null };
  const normal = {
    ...current,
    date: "2026-01-10",
    reportId: "normal",
    linked: false,
    markers: [{ ...low, value: 4, status: "optimal" as const }],
  };
  const watch = { ...normal, markers: [{ ...low, value: 1.7, status: "watch" as const }] };
  const held = { ...low, status: null, value: 4 };

  test.each(["2026-01-10", "2026-01-11", "2026-03-01"])(
    "a later unchecked count on %s prevents closure and demotion",
    (date) => {
      for (const row of [held, { ...held, markerKey: "neutrophils_pct", unit: "/cu.mm" }]) {
        const last = { ...normal, reportId: "held", date, markers: [row] };
        for (const repeat of [normal, watch]) {
          expect(settleFinding(finding, current, [repeat, last])).toBeUndefined();
        }
        const older = { ...last, date: date === normal.date ? date : "2026-01-08" };
        expect(settleFinding(finding, current, [older, normal])?.state).toBe("settled");
      }
    },
  );

  test("other cells, percentages and missing numbers cannot block a normal repeat", () => {
    for (const row of [
      { ...held, markerKey: "lymphocytes_abs" },
      { ...held, markerKey: "neutrophils_pct", unit: "%" },
      { ...held, value: null },
    ]) {
      const last = { ...normal, reportId: "last", date: "2026-01-11", markers: [row] };
      expect(settleFinding(finding, current, [normal, last])?.state).toBe("settled");
    }
  });
});

describe("later conflicts with a renal cyst settlement", () => {
  const finding = { kind: "study_alert" as const, citedKeys: [], citedStudyIds: ["original"] };
  const scan: VisitStudy = {
    id: "original",
    kind: "ultrasound",
    bodyRegion: "KUB",
    impression: null,
    findings: null,
    measurements: [],
  };

  function original(impression: string, changes: Partial<VisitStudy> = {}): Visit {
    return {
      date: "2026-01-01",
      labName: null,
      markers: [],
      studies: [{ ...scan, impression, ...changes }],
    };
  }

  function followUp(reportId: string, date: string, changes: Partial<VisitStudy>): LaterVisit {
    return {
      date,
      reportId,
      linked: true,
      labName: null,
      markers: [],
      studies: [{ ...scan, id: reportId, ...changes }],
    };
  }

  function mixedFindings(side: string) {
    return `No collection with a 45 mm ${side} renal mass.`;
  }

  const normal = followUp("normal", "2026-01-02", { impression: "Normal study." });
  const lastNormal = followUp("last-normal", "2026-01-04", { impression: "Normal study." });
  const conflict = followUp("conflict", "2026-01-03", { findings: mixedFindings("right") });
  const right = original("Right renal cyst 45 mm.");
  const directions = [
    { side: "Right", opposite: "left" },
    { side: "Left", opposite: "right" },
  ];

  test.each(directions)("a wrapped $side renal cyst keeps its side", ({ side, opposite }) => {
    const current = original(`${side} renal\ncortical cyst 45 mm.`);
    for (const direction of [opposite, side.toLowerCase()]) {
      const visit = followUp("conflict", normal.date, {
        impression: "Normal study.",
        findings: mixedFindings(direction),
      });
      const state = direction === opposite ? "settled" : "open";
      expect(settleFinding(finding, current, [visit])?.state ?? "open").toBe(state);
    }
  });

  test.each([
    {
      bodyRegion: "Abdomen",
      impression: "Liver normal. Right renal\ncortical cyst 45 mm.",
      findings: null,
      timing: "selected",
    },
    {
      bodyRegion: "KUB",
      impression: "Right renal\ncyst 45 mm. Bladder normal.",
      findings: null,
      timing: "selected",
    },
    {
      bodyRegion: "Abdomen",
      impression: "Cortical cyst 45 mm.",
      findings: "Liver normal. Right kidney: 45 mm cortical cyst.",
      timing: "selected",
    },
    {
      bodyRegion: "Abdomen and pelvis",
      impression: "Left ovarian cyst 45 mm. Right renal\ncyst 45 mm.",
      findings: null,
      timing: "selected",
    },
    {
      bodyRegion: "Abdomen",
      impression: "Liver normal. Right renal\ncortical cyst 45 mm.",
      findings: null,
      timing: "later",
    },
    {
      bodyRegion: "KUB",
      impression: "Right renal\ncyst 45 mm. Bladder normal.",
      findings: null,
      timing: "later",
    },
    {
      bodyRegion: "Abdomen",
      impression: "Cortical cyst 45 mm.",
      findings: "Liver normal. Right kidney: 45 mm cortical cyst.",
      timing: "later",
    },
    {
      bodyRegion: "Abdomen and pelvis",
      impression: "Left ovarian cyst 45 mm. Right renal\ncyst 45 mm.",
      findings: null,
      timing: "later",
    },
  ])(
    "a renal cyst alert stays open with a $timing conflict after $impression",
    ({ bodyRegion, impression, findings, timing }) => {
      const current = original(impression, { bodyRegion, findings });
      const normalScan = { bodyRegion, impression: "Normal study." };
      const mass = mixedFindings("right");
      const clearId = timing === "selected" ? "conflict" : "normal3";
      const clear = followUp(clearId, "2026-01-03", normalScan);
      const withConflict =
        timing === "selected"
          ? [followUp("conflict", clear.date, { ...normalScan, findings: mass })]
          : [clear, followUp("conflict", "2026-01-04", { bodyRegion, findings: mass })];
      expect(settleFinding(finding, current, [clear])?.state).toBe("settled");
      expect(settleFinding(finding, current, withConflict)).toBeUndefined();
    },
  );

  test("a liver cyst with normal kidneys settles despite a later renal finding", () => {
    const bodyRegion = "Abdomen";
    const current = original("Hepatic cyst 45 mm.", { bodyRegion, findings: "Kidneys normal." });
    const clear = followUp("normal3", "2026-01-03", { bodyRegion, impression: "Normal study." });
    const laterConflict = followUp("conflict", "2026-01-04", {
      bodyRegion,
      findings: mixedFindings("right"),
    });
    expect(settleFinding(finding, current, [clear, laterConflict])?.state).toBe("settled");
  });

  test.each(directions)("a newer $side renal conflict keeps it open", ({ side, opposite }) => {
    const current = original(`${side} renal cyst 45 mm.`);
    const other = followUp("opposite", conflict.date, { findings: mixedFindings(opposite) });
    const same = followUp("conflict", conflict.date, {
      findings: mixedFindings(side.toLowerCase()),
    });
    expect(settleFinding(finding, current, [normal, other])?.state).toBe("settled");
    expect(settleFinding(finding, current, [normal, same])).toBeUndefined();
  });

  test.each([
    ["Left KUB", "Cortical cyst 45 mm."],
    ["KUB", "Left cortical cyst 45 mm."],
  ])("%s supplies the organ for %j", (bodyRegion, impression) => {
    const current = original(impression, { bodyRegion });
    for (const side of ["right", "left"]) {
      const visit = followUp("conflict", normal.date, {
        bodyRegion,
        impression: "Normal study.",
        findings: mixedFindings(side),
      });
      expect(settleFinding(finding, current, [visit])?.state ?? "open").toBe(
        side === "right" ? "settled" : "open",
      );
    }
  });

  test.each([
    ["KUB", "Right ovarian cyst 45 mm."],
    ["Abdomen", "Hepatic cyst 45 mm."],
    ["KUB", "Right breast cyst 45 mm."],
    ["Abdomen", "Thyroid cyst 45 mm."],
    ["Pelvis", "Right ovarian cyst 45 mm."],
    ["KUB", "Liver\ncortical cyst 45 mm."],
  ])("a %s study keeps the organ named in %j", (bodyRegion, impression) => {
    const current = original(impression, { bodyRegion, findings: "Right kidney is normal." });
    const visit = followUp("conflict", normal.date, {
      bodyRegion,
      impression: "Normal study.",
      findings: mixedFindings("right"),
    });
    expect(settleFinding(finding, current, [visit])?.state).toBe("settled");
  });

  test("an older scan reported after the selected normal scan leaves the alert settled", () => {
    const older = followUp("older", conflict.date, {
      performedAt: "2026-01-01",
      findings: mixedFindings("right"),
    });
    expect(settleFinding(finding, right, [normal, older])?.reportId).toBe("normal");
  });

  test("the existing report order veto still applies to an older repeat", () => {
    const older = followUp("older", conflict.date, {
      performedAt: "2026-01-01",
      impression: "Right renal cyst 45 mm.",
    });
    expect(settleFinding(finding, right, [normal, older])).toBeUndefined();
  });

  test("the last of two normal scans settles the alert", () => {
    expect(settleFinding(finding, right, [normal, lastNormal])?.reportId).toBe("last-normal");
  });

  test("a clearly normal scan after a conflicting scan settles the alert again", () => {
    expect(settleFinding(finding, right, [normal, conflict, lastNormal])?.reportId).toBe(
      "last-normal",
    );
  });

  test("a conflict on the selected scan date keeps the alert open", () => {
    const sameDay = { ...conflict, date: normal.date };
    expect(settleFinding(finding, right, [normal, sameDay])).toBeUndefined();
  });

  test("a second study in the selected report can keep the alert open", () => {
    const visit = { ...normal, studies: [...normal.studies, ...conflict.studies] };
    expect(settleFinding(finding, right, [visit])).toBeUndefined();
  });

  test("scan date determines which reports can add a conflict", () => {
    const delayed = { ...normal, date: lastNormal.date };
    const newerScan = followUp("newer", conflict.date, {
      performedAt: "2026-01-05",
      findings: mixedFindings("right"),
    });
    expect(settleFinding(finding, right, [newerScan, delayed])).toBeUndefined();
  });

  test.each([
    { kind: "mri" },
    { bodyRegion: "Neck" },
    { bodyRegion: "Left KUB", findings: "No collection with a 45 mm mass." },
  ])("a scan with %j leaves the alert settled", (changes) => {
    const visit = followUp("other", conflict.date, {
      findings: mixedFindings("right"),
      ...changes,
    });
    expect(settleFinding(finding, right, [normal, visit])?.state).toBe("settled");
  });

  test("an unlinked scan leaves the alert settled", () => {
    const unlinked = { ...conflict, linked: false };
    expect(settleFinding(finding, right, [normal, unlinked])?.state).toBe("settled");
  });
});
