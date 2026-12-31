import type { Visit } from "@mediwise/engine";
import { describe, expect, test } from "vitest";
import repeat from "@mediwise/engine/fixtures/repeat-study.json" with { type: "json" };
import {
  buildContext,
  day,
  estimateTokens,
  maxContextTokens,
  type Snapshot,
  type SnapshotMarker,
} from "./assistant.context.js";
import { validateAnswer } from "./assistant.validator.js";

const earlierId = "a0000000-0000-4000-8000-000000000001";
const laterId = repeat.later.reportId;
const yearlyId = "a0000000-0000-4000-8000-000000000003";
const episodeId = "e0000000-0000-4000-8000-000000000001";
const [earlierStudy] = repeat.earlier.studies;
const [laterStudy] = repeat.later.studies;

function marker(
  reportId: string,
  markerKey: string,
  value: number,
  status: SnapshotMarker["status"],
) {
  return {
    reportId,
    markerKey,
    rawName: markerKey,
    value,
    valueText: null,
    unit: markerKey === "tsh" ? "µIU/mL" : "%",
    labRangeLow: 4,
    labRangeHigh: 5.6,
    status,
    calibratedLow: 4,
    calibratedHigh: 5.6,
  };
}

function snapshot(): Snapshot {
  return {
    person: { ageYears: 38, sex: "female", ancestry: "south_asian" },
    reports: [
      {
        id: yearlyId,
        date: "2025-08-04",
        createdAt: new Date("2025-08-05T00:00:00Z"),
        labName: "Sunrise Diagnostics",
        score: 81,
        tier: "gold",
        coverage: 100,
        verdict: "Two markers need attention.",
        patterns: [
          {
            key: "prediabetes",
            name: "Prediabetes range",
            description: "HbA1c in the prediabetes range.",
            severity: "watch",
            whatItSuggests: "Your blood sugar may run higher than optimal.",
            whatToDo: "Ask your doctor about a retest.",
            askDoctor: [],
            sources: [],
            matched: [],
          },
        ],
        episodeId: null,
      },
      {
        id: laterId,
        date: repeat.later.date,
        createdAt: new Date("2025-03-25T00:00:00Z"),
        labName: repeat.later.labName,
        score: 70,
        tier: "silver",
        coverage: 20,
        verdict: "One marker is optimal.",
        patterns: [],
        episodeId,
      },
      {
        id: earlierId,
        date: repeat.earlier.date,
        createdAt: new Date("2025-02-11T00:00:00Z"),
        labName: repeat.earlier.labName,
        score: 60,
        tier: "bronze",
        coverage: 20,
        verdict: null,
        patterns: [],
        episodeId,
      },
    ],
    markers: [
      marker(earlierId, "tsh", 6.1, "risk"),
      marker(laterId, "tsh", 2.1, "optimal"),
      marker(earlierId, "hba1c", 5.9, "watch"),
      marker(yearlyId, "hba1c", 6.1, "watch"),
      { ...marker(yearlyId, "hba1c", 6.1, "watch"), markerKey: null, rawName: "Unmapped" },
    ],
    studies: [
      {
        ...earlierStudy!,
        reportId: earlierId,
        pageIndex: 0,
        performedAt: repeat.earlier.date,
        labName: repeat.earlier.labName,
        findingsText: "x".repeat(2_000),
        measurements: [],
      },
      {
        ...laterStudy!,
        reportId: laterId,
        pageIndex: 0,
        performedAt: repeat.later.date,
        labName: repeat.later.labName,
        findingsText: null,
        measurements: [],
      },
    ],
    findings: [
      {
        id: "f0000000-0000-4000-8000-000000000001",
        reportId: earlierId,
        kind: "study_alert",
        severity: "risk",
        title: "The ultrasound shows a mass",
        body: "Ask your doctor about it.",
        citedKeys: [],
        citedStudyIds: [earlierStudy!.id],
        rank: 1,
      },
      {
        id: "f0000000-0000-4000-8000-000000000002",
        reportId: yearlyId,
        kind: "risk",
        severity: "watch",
        title: "HbA1c is above optimal",
        body: "HbA1c was 6.1% in Aug 2025.",
        citedKeys: ["hba1c"],
        citedStudyIds: [],
        rank: 1,
      },
    ],
    followUps: [
      {
        id: "u0000000-0000-4000-8000-000000000001",
        reportId: yearlyId,
        kind: "retest",
        markerKey: "hba1c",
        title: "Retest HbA1c",
        why: "It is above optimal.",
        nextAction: "Retest in 3 months.",
        rank: 1,
      },
      {
        id: "u0000000-0000-4000-8000-000000000002",
        reportId: yearlyId,
        kind: "measure",
        markerKey: "apob",
        title: "Measure ApoB",
        why: "It was not measured.",
        nextAction: "Add it next time.",
        rank: 2,
      },
    ],
    links: [
      {
        id: "l0000000-0000-4000-8000-000000000001",
        earlierReportId: earlierId,
        laterReportId: laterId,
        kind: "repeat",
        state: "confirmed",
      },
    ],
    episodes: [
      { id: episodeId, startedOn: "2025-02-01", endedOn: null, summary: ["Two reports."] },
    ],
  };
}

describe("buildContext", () => {
  test.each([
    ["wbc_count", 6000, "/cu.mm", 6.5, "10^3/µL", null],
    ["platelet_count", 250, "/cu.mm", 260, "10^3/µL", null],
    ["wbc_count", 6000, "/cu.mm", 6500, "/cu.mm", 500],
    ["wbc_count", 6000, null, 6.5, "10^3/µL", null],
    ["wbc_count", 6.5, "10^3/µL", 6000, null, null],
    ["wbc_count", 0.005, "/cumm", 0.014, "/cumm", 0.009],
    ["wbc_count", 6, null, 8, "unknown", null],
    ["urine_pus_cells", 2, "cells/hpf", 8, "cells/hpf", 6],
    ["hemoglobin", 13, null, 14, null, 1],
    ["hemoglobin", 13, "g/dL", 140, "g/L", 127],
  ] as const)(
    "%s from %s %s to %s %s omits the change only for counts with different units",
    (key, before, firstUnit, after, lastUnit, change) => {
      const data = snapshot();
      data.markers = [
        { ...marker(earlierId, key, before, null), unit: firstUnit },
        { ...marker(yearlyId, key, after, null), unit: lastUnit },
      ];
      const { text, refs } = buildContext(data);
      const latest = refs.get(`R3:${key}`);
      if (change === null) {
        expect(text).not.toContain("Change between the last two values");
        expect(latest?.fact).not.toContain("change between the last two values");
        return;
      }
      expect(text).toContain(`Change between the last two values: +${change} `);
      expect(latest?.fact).toContain(`change between the last two values ${change}`);
      expect(latest?.numbers).toContain(change);
    },
  );

  test("a repeat outside its printed range stays in the report citation", () => {
    const data = snapshot();
    const count = { ...marker(yearlyId, "neutrophils_abs", 5, "optimal"), unit: "10^3/µL" };
    data.markers = [count, { ...count, value: 4.2, status: null, labRangeHigh: 4 }];
    const { refs } = buildContext(data);
    expect(refs.get("R3:neutrophils_abs")?.numbers).toEqual(expect.arrayContaining([5, 4.2]));
  });

  test("two flagged counts share a report citation and do not imply a change over time", () => {
    const data = snapshot();
    const count = {
      ...marker(yearlyId, "neutrophils_abs", 0.8, "risk"),
      unit: "10^3/µL",
      calibratedLow: 2,
      calibratedHigh: 7,
    };
    data.markers = [count, { ...count, value: 12 }];
    const { text, refs } = buildContext(data);
    expect(text).toContain("0.8 10^3/µL risk");
    expect(text).toContain("12 10^3/µL risk");
    expect(text).not.toContain("Change between the last two values");
    expect(refs.get("R3:neutrophils_abs")?.numbers).toEqual(expect.arrayContaining([0.8, 12]));
    data.markers.push({ ...count, reportId: earlierId, value: 5, status: "optimal" });
    expect(buildContext(data).text).toContain("Change between the last two values: +7 10^3/µL");
  });

  test("reversed bounds cannot appear in assistant facts or support a numeric citation", () => {
    const data = snapshot();
    data.markers.push({
      ...marker(yearlyId, "ferritin", 5, "risk"),
      unit: "ng/mL",
      labRangeLow: 30,
      labRangeHigh: 13,
      calibratedLow: 30,
      calibratedHigh: 13,
    });
    const { text, refs } = buildContext(data);
    const ref = refs.get("R3:ferritin")!;
    expect(text).not.toContain("30 to 13");
    expect(ref.fact).toContain("5 ng/mL risk");
    expect(ref.fact).not.toContain("30 to 13");
    expect(ref.numbers).toContain(5);
    expect(ref.numbers).not.toContain(30);
    expect(ref.numbers).not.toContain(13);
  });

  test("reports are numbered oldest first and every reference kind maps to its source", () => {
    const { text, refs } = buildContext(snapshot());
    expect(text).toContain("R1: 10 Feb 2025, Lakeview Imaging.");
    expect(text).toContain("R3: 4 Aug 2025, Sunrise Diagnostics. Score 81 (gold), coverage 100%.");
    expect(refs.get("R3:hba1c")?.cite).toEqual({
      kind: "value",
      reportId: yearlyId,
      target: "hba1c",
    });
    expect(refs.get("R1:S1")?.cite).toEqual({
      kind: "study",
      reportId: earlierId,
      target: earlierStudy!.id,
    });
    expect(refs.get("F1")?.fact).toContain("Thyroid stimulating hormone 6.1");
    expect(refs.get("F1")?.cite).toEqual({ kind: "report", reportId: earlierId, target: null });
    expect(refs.get("F2")?.cite.kind).toBe("finding");
    expect(refs.get("P:prediabetes")?.names).toEqual(["Prediabetes range"]);
    expect(refs.get("U:1")?.cite).toEqual({
      kind: "follow_up",
      reportId: yearlyId,
      target: "u0000000-0000-4000-8000-000000000001",
    });
    expect(refs.get("L1")?.cite).toEqual({ kind: "link", reportId: earlierId, target: laterId });
    expect(refs.get("E1")?.cite).toEqual({ kind: "episode", reportId: null, target: episodeId });
    expect(refs.get("C:hba1c")?.cite).toEqual({
      kind: "catalog",
      reportId: null,
      target: "hba1c",
    });
    expect([...refs.keys()].some((ref) => ref.includes("Unmapped"))).toBe(false);
  });

  test.each(["hba1c", "retired_key", null, "hcv_antibody"])(
    "the follow-up for %s uses current copy in the prompt and citation",
    (markerKey) => {
      const data = snapshot();
      const row = { ...data.followUps[0]!, markerKey, nextAction: "Aspirin 75 mg." };
      data.followUps = [row];
      const { text, refs } = buildContext(data);
      const next =
        markerKey === "hba1c"
          ? "Book a retest in 8 to 12 weeks. Take both reports to your doctor."
          : "Ask your doctor to read the full report.";
      const fact = `U:1 ${row.title}. ${row.why} ${next}`;
      expect(text).toContain(fact);
      expect(text).not.toContain(row.nextAction);
      expect(refs.get("U:1")).toMatchObject({
        fact,
        text: `${row.why} ${next}`,
        cite: { target: row.id, reportId: yearlyId },
      });
      expect(refs.get("U:1")?.numbers).not.toContain(75);
    },
  );

  test("a renamed hepatitis follow-up keeps the warning in the prompt and citation", () => {
    const data = snapshot();
    const row = {
      ...data.followUps[0]!,
      markerKey: "hbsag",
      title: "Old title",
      why: "HBsAg is reactive. This result can mean that the hepatitis B virus is in your blood now.",
      nextAction: "Old step",
    };
    data.followUps = [row];
    const { text, refs } = buildContext(data);
    const next =
      "Ask your doctor about a confirmatory test. Do not start treatment before your doctor confirms the result.";
    expect(text).toContain(`U:1 ${row.title}. ${row.why} ${next}`);
    expect(refs.get("U:1")?.text).toBe(`${row.why} ${next}`);
    expect(text).not.toContain(row.nextAction);
  });

  test("a measure step without a key still has a citation", () => {
    const data = snapshot();
    const row = { ...data.followUps[1]!, markerKey: null, nextAction: "Aspirin 75 mg." };
    data.followUps = [row];
    const { text, refs } = buildContext(data);
    expect(text).toContain(
      "U:2 Measure ApoB. It was not measured. Ask your doctor to read the full report.",
    );
    expect(refs.get("U:2")?.cite.target).toBe(row.id);
    expect(text).not.toContain(row.nextAction);
  });

  test("the engine block shows the newest report on the broadest score scale", () => {
    const { text } = buildContext(snapshot());
    expect(text).toContain("MediWise summary of R3 (4 Aug 2025):");
    expect(text).toContain("Verdict: Two markers need attention.");
    expect(text).toContain("U:1 Retest HbA1c.");
    expect(text).toMatch(/Not measured in R3: [^\n]+\./);
  });

  test("the same data gives the same bytes in any input order", () => {
    const first = buildContext(snapshot()).text;
    const shuffled = snapshot();
    shuffled.reports.reverse();
    shuffled.markers.reverse();
    shuffled.studies.reverse();
    shuffled.findings.reverse();
    expect(buildContext(shuffled).text).toBe(first);
    expect(buildContext(snapshot()).text).toBe(first);
  });

  test("values sit oldest first under their key with the absolute change and no percent", () => {
    const { text, refs } = buildContext(snapshot());
    expect(text).toMatch(/R1:hba1c 5\.9 % watch[^\n]*\n {2}R3:hba1c 6\.1 % watch/);
    expect(text).toContain("Change between the last two values: +0.2 %.");
    expect(text).toContain("Change between the last two values: -4 µIU/mL.");
    expect(text).not.toMatch(/\d %\)|percent/i);
    expect(refs.get("R3:hba1c")?.fact).toContain("change between the last two values 0.2");
    expect(refs.get("R1:hba1c")?.fact).not.toContain("change between");
  });

  test("dates read as day, short month and year", () => {
    expect(day("2026-08-04")).toBe("4 Aug 2026");
    expect(day("2025-12-31")).toBe("31 Dec 2025");
  });

  test("study findings text stops at 1,500 characters and the impression is quoted as printed", () => {
    const { text, refs } = buildContext(snapshot());
    expect(text).toContain(`"${"x".repeat(1_500)}"`);
    expect(text).not.toContain("x".repeat(1_501));
    expect(refs.get("R1:S1")?.quotes).toContain(
      "A 4.2 x 3.1 cm complex mass in the right adnexa. Suggest clinical correlation.",
    );
  });

  test("a reopened alert excludes the stored settlement from the fact and its numbers", () => {
    const data = snapshot();
    data.links = [];
    data.findings = [{ ...data.findings[0]!, body: "Settled by the report of 24 Mar 2025." }];

    const { text, refs } = buildContext(data);
    expect(text).not.toContain("Settled by");
    expect(refs.get("F1")?.fact).toContain("Ask your doctor about this line of the report.");
    expect(refs.get("F1")?.numbers).toEqual([]);
  });

  test("a reopened risk excludes the stale date and value from the fact and its numbers", () => {
    const data = snapshot();
    const body = "The report of 24 Sep 2025 settles it with a value of 5.2%.";
    data.findings = [{ ...data.findings[1]!, severity: "risk", body }];

    const { text, refs } = buildContext(data);
    expect(text).not.toContain(body);
    const risk = [...refs.values()].find(({ cite }) => cite.target === data.findings[0]!.id);
    expect(risk?.fact).toContain("This report has this result.");
    expect(risk?.fact).toContain("4 Aug 2025, risk");
    expect(risk?.numbers).toEqual([]);
  });

  test("a settled alert leaves the findings and shows both printed lines and both dates", () => {
    const { text, refs, settled } = buildContext(snapshot());
    expect(text).not.toContain("The ultrasound shows a mass");
    const ref = refs.get("L2");
    expect(ref?.fact).toContain("the report of 24 Mar 2025");
    expect(ref?.fact).toContain('Later line as printed: "No adnexal mass is seen."');
    expect(ref?.dates).toEqual(["2025-02-10", "2025-03-24"]);
    expect(settled).toHaveLength(1);
  });

  test("a limitation in the later findings keeps the linked alert open", () => {
    const data = snapshot();
    data.studies[1]!.findingsText = "Right adnexa not visualised.";
    expect(buildContext(data).settled).toEqual([]);
  });

  test("an alert stays open when another matching study on the same page repeats it", () => {
    const data = snapshot();
    const later = data.studies[1]!;
    data.studies.splice(1, 0, {
      ...later,
      id: "ff000000-0000-4000-8000-000000000001",
      impression: earlierStudy!.impression,
    });

    expect(buildContext(data).settled).toEqual([]);
  });

  test("a repeat in the watch range replaces risk in the finding fact and text", () => {
    const data = snapshot();
    data.reports[1]!.date = "2025-02-17";
    data.markers = [
      marker(earlierId, "hba1c", 7.1, "risk"),
      marker(laterId, "hba1c", 6.1, "watch"),
    ];
    const body = "The report of 17 Feb 2025 repeats it.";
    data.findings = [{ ...data.findings[1]!, reportId: earlierId, severity: "risk", body }];

    const { refs, text } = buildContext(data);
    expect(refs.get("F1")?.fact).toContain(body);
    const line = "F1 (R1, 10 Feb 2025, watch):";
    expect(refs.get("F1")?.fact).toContain(line);
    expect(text).toContain(line);
  });

  test("a linked report being read again settles an alert without being listed", () => {
    const data = snapshot();
    const [later] = data.reports.splice(1, 1);
    data.markers = data.markers.filter(({ reportId }) => reportId !== laterId);
    data.studies = data.studies.filter(({ reportId }) => reportId !== laterId);
    data.linkedVisits = new Map([
      [laterId, { visit: repeat.later as Visit, createdAt: later!.createdAt }],
    ]);

    const { refs, text, settled } = buildContext(data);
    expect(settled).toMatchObject([{ reportId: laterId }]);
    expect(text).not.toContain("The ultrasound shows a mass");
    expect(text).toContain("Reports, oldest first (2 in total)");
    expect([...refs.values()].some(({ cite }) => cite.reportId === laterId)).toBe(false);
    expect(refs.get("L1")?.settlement?.reportId).toBe(laterId);
    expect(refs.has("L2")).toBe(false);

    data.links[0]!.state = "dismissed";
    expect(buildContext(data).settled).toEqual([]);
  });

  test("the older unlinked repeat wins over a newer linked repeat on the same day", () => {
    const data = snapshot();
    const [unlinked, linked, earlier] = data.reports;
    const date = "2025-02-17";
    data.reports = [
      earlier!,
      { ...unlinked!, date, createdAt: new Date("2025-02-17T09:00:00Z") },
      { ...linked!, date, createdAt: new Date("2025-02-17T10:00:00Z") },
    ];
    data.markers = [
      marker(earlierId, "hba1c", 7.1, "risk"),
      marker(yearlyId, "hba1c", 5.2, "optimal"),
      marker(laterId, "hba1c", 6.1, "watch"),
    ];
    data.findings = [{ ...data.findings[1]!, reportId: earlierId, severity: "risk" }];
    data.studies = [];
    data.followUps = [];

    expect(buildContext(data).settled).toMatchObject([
      { reportId: yearlyId, later: "5.2 % with optimal status", state: "settled" },
    ]);
  });

  test("a profile with no read report says so", () => {
    const { text, refs } = buildContext({
      ...snapshot(),
      reports: [],
      markers: [],
      studies: [],
      findings: [],
      followUps: [],
      links: [],
      episodes: [],
    });
    expect(text).toContain("This person has no read reports yet.");
    expect(refs.size).toBe(0);
  });

  test("over the cap, old optimal values go first, then study text, then old reports", () => {
    const reports = Array.from({ length: 60 }, (_, index) => ({
      id: `r-${String(index).padStart(3, "0")}`,
      date: new Date(Date.UTC(2020, 0, 1 + index * 30)).toISOString().slice(0, 10),
      createdAt: new Date(Date.UTC(2020, 0, 1 + index * 30)),
      labName: "Lab",
      score: null,
      tier: null,
      coverage: null,
      verdict: null,
      patterns: null,
      episodeId: null,
    }));
    const markers = reports.flatMap(({ id }, index) =>
      Array.from({ length: 120 }, (_, key) =>
        marker(id, `marker_${key}`, index, index < 40 ? "optimal" : "watch"),
      ),
    );
    const big: Snapshot = {
      ...snapshot(),
      reports,
      markers,
      studies: reports.map(({ id }) => ({
        id: `s-${id}`,
        reportId: id,
        pageIndex: 0,
        kind: "ultrasound",
        bodyRegion: "Abdomen",
        performedAt: null,
        labName: null,
        impression: "Normal study.",
        findingsText: "y".repeat(1_500),
        result: null,
        measurements: [],
      })),
      findings: [],
      followUps: [],
      links: [],
      episodes: [],
    };
    const { text, cuts } = buildContext(big);
    expect(estimateTokens(text)).toBeLessThanOrEqual(maxContextTokens);
    expect(cuts).toEqual([
      expect.stringMatching(/^Older optimal values: \d+\.$/),
      "Study findings text (the impression stays).",
      expect.stringMatching(/^Older reports not included: \d+\.$/),
    ]);
    expect(
      Number(/Older reports not included: (\d+)\./.exec(cuts[2]!)?.[1]),
    ).toBeGreaterThanOrEqual(12);
    expect(text).toContain(`Left out to keep this short: ${cuts.join(" ")}`);
    expect(text).not.toContain("R49:");
  }, 15_000);

  test("two rows of one marker in one report give one value, the scored one", () => {
    const duplicated = snapshot();
    duplicated.markers.push({
      ...marker(yearlyId, "hba1c", 15, null),
    });
    const { text, refs } = buildContext(duplicated);
    expect(text.match(/R3:hba1c /g)).toHaveLength(1);
    expect(refs.get("R3:hba1c")?.fact).toContain("R3:hba1c 6.1 % watch");
    expect(refs.get("R3:hba1c")?.numbers).not.toContain(15);
  });

  test("a value reference allows its value, ranges and signed change, never the digits of its reference", () => {
    const { refs } = buildContext(snapshot());
    expect(refs.get("R3:hba1c")?.numbers).toEqual([6.1, 4, 5.6, 4, 5.6, 0.2]);
    expect(refs.get("R2:tsh")?.numbers).toContain(-4);
    expect(refs.get("R3")?.numbers).toEqual([81, 100, 3]);
  });

  test("a scored report with no coverage allows the 100 the block prints", () => {
    const open = snapshot();
    open.reports[0]!.coverage = null;
    expect(buildContext(open).refs.get("R3")?.numbers).toEqual([81, 100, 3]);
  });
});

test("the assistant checks adequacy before settlement", () => {
  const data = snapshot();
  expect(buildContext(data).settled).toHaveLength(1);
  data.studies[1]!.adequacy = "Unsatisfactory";
  expect(buildContext(data).settled).toEqual([]);
});

test("assistant facts omit clear alerts and follow the current printed line", () => {
  const data = snapshot();
  data.links = [];
  const scan = data.studies[0]!;
  scan.impression = "The mass has resolved.";
  scan.findingsText = null;
  const finding = data.findings[0]!;
  finding.title = 'Your ultrasound report says: "The mass has resolved."';
  const facts = () =>
    [...buildContext(data).refs.values()].filter(
      ({ cite }) => cite.kind === "finding" && cite.target === finding.id,
    );
  expect(facts()).toEqual([]);
  scan.result = "New nodule.";
  expect(facts()[0]?.fact).toContain('Your ultrasound report says: "New nodule."');
  expect(facts()[0]?.fact).not.toContain(finding.body);
});

test("a settled chest X-ray leaves the CT mass open in the assistant context", () => {
  const data = snapshot();
  const [first, repeatScan] = data.studies;
  const xray = { kind: "xray", bodyRegion: "Chest", findingsText: null };
  data.studies = [
    { ...first!, ...xray, impression: "A mass." },
    { ...repeatScan!, ...xray, impression: "Normal chest X-ray." },
    {
      ...repeatScan!,
      id: "ct",
      reportId: yearlyId,
      performedAt: "2025-08-04",
      kind: "ct",
      bodyRegion: "Chest",
      impression: "A left lung mass.",
    },
  ];
  const alert = data.findings[0]!;
  data.findings = [
    { ...alert, title: "The X-ray shows a mass" },
    {
      ...alert,
      id: "open",
      reportId: yearlyId,
      title: "The CT shows a mass",
      citedStudyIds: ["ct"],
    },
  ];

  const context = buildContext(data);
  expect(context.settled).toMatchObject([{ study: { kind: "xray", bodyRegion: "Chest" } }]);
  const link = [...context.refs.values()].find((ref) => ref.settlement);
  expect(link?.settlement).toBe(context.settled[0]);
  const finding = [...context.refs].find(([, ref]) => ref.cite.target === "open")![0];
  const check = (text: string, ref: string) =>
    validateAnswer({ kind: "answer", sentences: [{ text, cites: [ref] }] }, context).problems;
  expect(check("Your CT chest report prints a mass.", finding)).toEqual([]);
  expect(check('The CT report prints "A left lung mass."', "R3:S1")).toEqual([]);
  expect(check("Your X-ray prints a mass.", finding)).toContainEqual(
    expect.objectContaining({ rule: "settled_as_current" }),
  );
});

test("each report fact distinguishes unchecked values, pages and lab ranges", () => {
  const data = snapshot();
  const report = data.reports[2]!;
  const page = "We could not check 1 page.";
  const range = "Lab ranges that we could not read: 1.";
  const pageText = "We could not check every page of this report.";
  const rangeText = "We could not read every lab range in this report.";
  const fact = () => buildContext(data).refs.get("R1")?.fact;
  const checked = fact();
  expect(checked).toBeTruthy();
  expect(checked).not.toContain(pageText);
  expect(checked).not.toContain(rangeText);
  const value = "We could not check every value on this report.";
  report.verdict = value;
  expect(fact()).toBe(`${checked} ${value}`);
  report.verdict = page;
  expect(fact()).toBe(`${checked} ${pageText}`);
  report.verdict = range;
  expect(fact()).toBe(`${checked} ${rangeText}`);
  report.verdict = `${range} ${page}`;
  expect(fact()).toBe(`${checked} ${rangeText} ${pageText}`);
});

test("a flagged reading supplies no optimal range or calibrated citation numbers", () => {
  const data = snapshot();
  data.markers = [
    {
      ...marker(yearlyId, "ferritin", 80, null),
      unit: "ng/mL",
      calibratedLow: 45,
      calibratedHigh: 300,
    },
  ];
  const { text, refs } = buildContext(data);
  const ref = refs.get("R3:ferritin")!;
  expect(text).not.toContain("optimal 45 to 300");
  expect(ref.fact).toContain("80 ng/mL no status");
  expect(ref.numbers).not.toContain(45);
  expect(ref.numbers).not.toContain(300);

  data.markers.push({ ...data.markers[0]!, reportId: earlierId });
  data.markers[0]!.status = "optimal";
  const older = buildContext(data).refs.get("R1:ferritin")!;
  expect(older.fact).not.toContain("optimal 45 to 300");
  expect(older.numbers).not.toContain(45);
  expect(older.numbers).not.toContain(300);
});

test("the assistant avoids a stored reassurance about a withheld free T4", () => {
  const data = snapshot();
  data.markers = [marker(yearlyId, "free_t4", 1.2, null)];
  const pattern = data.reports[0]!.patterns![0]!;
  pattern.key = "subclinical_hypothyroidism";
  pattern.whatItSuggests = "Free T4 is still in range.";
  const { text } = buildContext(data);
  expect(text).toContain("MediWise could not check free T4.");
  expect(text).not.toContain("Free T4 is still in range.");
});

test("the assistant avoids a stored reassurance about withheld ferritin", () => {
  const data = snapshot();
  data.markers = [marker(yearlyId, "ferritin", 80, null)];
  const pattern = data.reports[0]!.patterns![0]!;
  pattern.key = "anaemia_of_inflammation";
  pattern.whatItSuggests = "Ferritin is not low.";
  const { text } = buildContext(data);
  expect(text).toContain("MediWise could not check ferritin.");
  expect(text).not.toContain("Ferritin is not low.");
});

test.each([false, true])("trimming keeps history and warnings with derived=%s", (derived) => {
  const data = snapshot();
  const full = data.reports[0]!;
  full.date = "2020-01-01";
  data.reports[1]!.date = "2024-03-01";
  data.reports[2]!.date = "2024-02-01";
  const pattern = full.patterns![0]!;
  pattern.key = "subclinical_hypothyroidism";
  pattern.whatItSuggests = "Free T4 is still in range.";
  data.reports.push(
    ...Array.from({ length: 30 }, (_, day) => ({
      ...full,
      id: `old-${day}`,
      date: new Date(Date.UTC(2021, 1, day + 1)).toISOString().slice(0, 10),
      score: null,
      patterns: null,
    })),
  );
  data.markers = data.reports.flatMap(({ id }) =>
    Array.from({ length: 100 }, (_, i) =>
      i === 0
        ? marker(id, "free_t4", 1.2, null)
        : { ...marker(id, `marker_${i}`, 5, derived ? null : "optimal"), derived },
    ),
  );
  data.markers.push(
    marker(yearlyId, "hba1c", 9, "risk"),
    marker("old-0", "hba1c", 5.6, null),
    marker(laterId, "hba1c", 6, "watch"),
  );
  data.studies[0]!.findingsText = "Repeat this scan.";
  const { text, refs, cuts } = buildContext(data);
  expect(estimateTokens(text)).toBeLessThanOrEqual(maxContextTokens);
  expect(cuts).toEqual(
    derived
      ? ["Older optimal values: 0.", `Older unchecked calculations: ${31 * 99}.`]
      : [`Older optimal values: ${31 * 99}.`],
  );
  expect(text).toContain("Change between the last two values: +0.4 %.");
  expect(refs.get("R1:hba1c")?.fact).toContain("9 % risk");
  expect(text).toContain("Repeat this scan.");
  expect(text).toContain("MediWise could not check free T4.");
  expect(text).not.toContain("Free T4 is still in range.");
});

test("a risk glucose reading changes the blood sugar pattern name in assistant facts", () => {
  const data = snapshot();
  data.markers.push({ ...marker(yearlyId, "glucose_fasting", 50, "risk"), unit: "mg/dL" });
  expect(buildContext(data).refs.get("P:prediabetes")?.names).toEqual(["Blood sugar"]);
});

test("the assistant keeps both warnings when risk glucose and withheld free T4 occur together", () => {
  const data = snapshot();
  const patterns = data.reports[0]!.patterns!;
  patterns.push({
    ...patterns[0]!,
    key: "subclinical_hypothyroidism",
    name: "Subclinical hypothyroidism pattern",
    whatItSuggests: "Free T4 is still in range.",
  });
  data.markers.push(
    { ...marker(yearlyId, "glucose_fasting", 50, "risk"), unit: "mg/dL" },
    {
      ...marker(yearlyId, "free_t4", 1.2, null),
      unit: "ng/dL",
      calibratedLow: 0.9,
      calibratedHigh: 1.7,
    },
  );
  const { refs } = buildContext(data);
  expect(refs.get("P:prediabetes")?.fact).toContain("Blood sugar");
  expect(refs.get("P:subclinical_hypothyroidism")?.fact).toContain(
    "MediWise could not check free T4.",
  );
});

test("the assistant keeps scan values and omits only the reversed printed range", () => {
  const data = snapshot();
  const measurements = data.studies[0]!.measurements;
  const row = { valueText: null, unit: "mm", status: null };
  measurements.push(
    { ...row, key: "right_kidney_length", value: 105, printedRange: "120 - 90" },
    { ...row, key: "left_kidney_length", value: 110, printedRange: "90 - 120" },
  );
  const { text } = buildContext(data);
  expect(text).toContain("Right kidney length 105 mm");
  expect(text).toContain("Left kidney length 110 mm (printed range 90 - 120)");
  expect(text).not.toContain("120 - 90");
  expect(measurements[0]?.printedRange).toBe("120 - 90");
});

test("a later unchecked count keeps the assistant from reporting settlement", () => {
  const data = snapshot();
  data.reports[1]!.date = "2025-02-17";
  data.studies = [];
  data.links = [];
  data.followUps = [];
  const key = "neutrophils_abs";
  const low = { ...marker(earlierId, key, 0.6, "risk"), unit: "10^3/µL" };
  data.markers = [low, { ...low, reportId: laterId, value: 4, status: "optimal" }];
  data.findings = [
    {
      ...data.findings[1]!,
      reportId: earlierId,
      severity: "risk",
      title: "Low neutrophils",
      citedKeys: [key],
    },
  ];
  expect(buildContext(data).settled).toHaveLength(1);
  data.markers.push({
    ...low,
    reportId: yearlyId,
    status: null,
    calibratedLow: null,
    calibratedHigh: null,
  });
  expect(buildContext(data).settled).toEqual([]);
});

test("the assistant gives a withheld calculation no status or optimal range", () => {
  const data = snapshot();
  data.markers = [
    {
      ...marker(yearlyId, "tg_hdl_ratio", 1.5, null),
      derived: true,
      unit: "ratio",
      calibratedLow: null,
      calibratedHigh: 2,
    },
  ];
  const ref = buildContext(data).refs.get("R3:tg_hdl_ratio")!;
  expect(ref.fact).toContain("1.5 ratio no status");
  expect(ref.fact).not.toContain("optimal");
});

test("assistant facts retain risk from a repeated sugar reading", () => {
  const data = snapshot();
  data.reports[0]!.patterns![0]!.askDoctor = [
    "A blood sugar value is at risk status. What should I do about this result?",
  ];
  expect(buildContext(data).refs.get("P:prediabetes")?.names).toEqual(["Blood sugar"]);
});
