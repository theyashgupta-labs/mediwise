import { reopenedAlert, settleFinding, type Visit } from "@mediwise/engine";
import { beforeEach, describe, expect, test, vi } from "vitest";
import split from "../../../../../packages/engine/fixtures/repeat-study-split.json" with { type: "json" };
import markerRepeat from "../../../../../packages/engine/fixtures/repeat-study.json" with { type: "json" };
import {
  listReportLinks,
  loadLaterVisits,
  proposeLinks,
  settleReport,
  settleStored,
} from "./links.service.js";

const store = vi.hoisted(() => {
  type Link = {
    id: string;
    earlierReportId: string;
    laterReportId: string;
    kind: string;
    createdBy: string;
    state: string;
  };
  const visits = new Map<string, { visit: Visit; createdAt: Date }>();
  const links: Link[] = [];
  return {
    visits,
    links,
    near: [] as { id: string; date: string; createdAt: Date }[],
    insertDetectedLinks: async (
      _owner: string,
      rows: Omit<Link, "id" | "createdBy" | "state">[],
    ) => {
      for (const row of rows) {
        links.push({
          id: `link-${links.length + 1}`,
          createdBy: "detector",
          state: "confirmed",
          ...row,
        });
      }
    },
  };
});

vi.mock("./links.repo.js", () => ({
  listReportsAfter: async () => store.near,
  listVisitDates: async () => store.near.map(({ date }) => date),
  listNearReports: async () => store.near,
  insertDetectedLinks: store.insertDetectedLinks,
  listLinks: async (reportId: string) =>
    store.links
      .filter((link) => link.earlierReportId === reportId || link.laterReportId === reportId)
      .map((link) => {
        const id = link.earlierReportId === reportId ? link.laterReportId : link.earlierReportId;
        const { date, labName } = store.visits.get(id)!.visit;
        return { ...link, other: { id, date, labName } };
      }),
}));

vi.mock("../findings/findings.repo.js", () => ({
  findVisits: async (ids: string[]) => new Map(ids.map((id) => [id, store.visits.get(id)!])),
}));

const earlierId = "2c7d9e10-4a5b-4c6d-8e7f-0a1b2c3d4e01";
const laterId = "2c7d9e10-4a5b-4c6d-8e7f-0a1b2c3d4e02";
const earlier = split.earlier as Visit;
const later = split.later as Visit;

beforeEach(() => {
  store.links.length = 0;
  store.visits.clear();
  const createdAt = new Date("2026-10-12T10:00:00Z");
  store.visits.set(earlierId, { visit: earlier, createdAt });
  store.visits.set(laterId, { visit: later, createdAt: uploaded.createdAt });
  store.near = [{ id: earlierId, date: earlier.date, createdAt }];
});

const uploaded = { id: laterId, date: later.date, createdAt: new Date("2026-10-13T10:00:00Z") };

test("a TVS pelvis study 10 days after an abdomen and pelvis study links itself as a repeat on both reports", async () => {
  await proposeLinks("owner", "p1", uploaded, later);

  const link = { kind: "repeat", state: "confirmed", createdBy: "detector" };
  expect(await listReportLinks(earlierId)).toEqual([
    expect.objectContaining({
      ...link,
      role: "earlier",
      other: expect.objectContaining({ id: laterId }),
    }),
  ]);
  expect(await listReportLinks(laterId)).toEqual([
    expect.objectContaining({
      ...link,
      role: "later",
      other: expect.objectContaining({ id: earlierId }),
    }),
  ]);
});

test("a report with only a breast ultrasound does not link to a pelvis ultrasound", async () => {
  await proposeLinks("owner", "p1", uploaded, { ...later, studies: [later.studies[0]!] });
  expect(store.links).toEqual([]);
});

test("a pelvis ultrasound 100 days later does not link", async () => {
  const studies = [{ ...later.studies[1]!, performedAt: "2025-05-12" }];
  await proposeLinks(
    "owner",
    "p1",
    { ...uploaded, date: "2025-05-12" },
    { date: "2025-05-12", studies },
  );
  expect(store.links).toEqual([]);
});

const originalStudy = earlier.studies[0]!;
const repeat = later.studies[1]!;

const clear = { ...later, studies: [repeat] };
const flagged = { ...later, studies: [{ ...repeat, impression: originalStudy.impression }] };
const studyCase = {
  current: earlier,
  finding: { kind: "study_alert" as const, citedKeys: [], citedStudyIds: [originalStudy.id] },
  linked: ["a", "b"],
  reportId: "a",
};
const risk = markerRepeat.earlier as Visit;
const recheck = { ...(markerRepeat.later as Visit), date: "2025-02-11" };

const storedRisk = {
  findings: [
    {
      kind: "risk" as const,
      severity: "risk" as const,
      title: "TSH",
      body: "Settled by the report of 11 Feb 2025.",
      citedKeys: ["tsh"],
      citedStudyIds: [],
    },
  ],
  doctorQuestions: [],
  narrative: null,
};
const riskQuestion =
  "My Thyroid stimulating hormone is 6.1 µIU/mL. Should we retest or investigate?";
const optimal = { ...recheck, reportId: laterId, linked: false };
const newerRisk = { ...optimal, reportId: "newer", date: "2025-02-12", markers: risk.markers };

test.each([
  { later: [], state: undefined },
  { later: [optimal, newerRisk], state: "confirmed" },
])("an open risk replaces settled wording when the repeat state is $state", ({ later, state }) => {
  const result = settleStored(earlierId, { current: risk, later, typicalGap: null }, storedRisk);
  expect(result.findings[0]?.sequence?.state).toBe(state);
  expect(result.findings[0]?.body).not.toContain("Settled");
  expect(result.doctorQuestions).toEqual([riskQuestion]);
});

test("an optimal repeat keeps the risk in settled without a question", () => {
  const result = settleStored(
    earlierId,
    { current: risk, later: [optimal], typicalGap: null },
    storedRisk,
  );
  expect(result.findings).toEqual([]);
  expect(result.settled).toMatchObject([{ title: "TSH", state: "settled" }]);
  expect(result.doctorQuestions).toEqual([]);
});

const storedAlert = {
  ...studyCase.finding,
  severity: "risk" as const,
  title: "Ultrasound finding",
  body: "Settled by the report of 11 Feb 2025.",
};
const question =
  'My ultrasound report says: "A 3.8 x 2.9 cm complex mass in the left adnexa." What does this line mean for me?';

const sixQuestions = ["One?", "Two?", "Three?", "Four?", "Five?", "Six?"];

test.each([
  { name: "settleStored", settle: settleStored, state: "confirmed" },
  { name: "settleReport", settle: settleReport, state: "confirmed" },
  { name: "settleStored", settle: settleStored, state: "absent" },
  { name: "settleReport", settle: settleReport, state: "absent" },
])("$name keeps the scan question when the uric acid repeat is $state", ({ settle, state }) => {
  const impression = "Uric acid calculus in the left kidney.";
  const study = { ...originalStudy, bodyRegion: "Abdomen", impression };
  const urate = {
    ...risk.markers[0]!,
    markerKey: "uric_acid",
    value: 9.5,
    unit: "mg/dL",
    calibratedHigh: 7,
  };
  const current = { ...risk, studies: [study], markers: [urate] };
  const repeats = [
    { ...optimal, studies: [], markers: [{ ...urate, value: 5, status: "optimal" as const }] },
    { ...newerRisk, studies: [], markers: [urate] },
  ];
  const findings = [
    {
      ...storedAlert,
      title: `Your ultrasound report says: "${impression}"`,
      body: "Ask your doctor about this line of the report.",
    },
    {
      ...storedRisk.findings[0]!,
      title: "Uric acid 9.5 mg/dL has risk status",
      citedKeys: [urate.markerKey],
    },
  ];
  const studyQuestion = `My ultrasound report says: "${impression}" What does this line mean for me?`;
  const markerQuestion = "My Uric acid is 9.5 mg/dL. Should we retest or investigate?";
  const result = settle(
    earlierId,
    { current, later: state === "absent" ? [] : repeats, typicalGap: null },
    { findings, doctorQuestions: [studyQuestion, ...sixQuestions], narrative: null },
  );
  expect(result.doctorQuestions).toEqual([
    studyQuestion,
    ...sixQuestions.slice(0, 5),
    markerQuestion,
  ]);
});

test.each([
  { name: "settleStored", settle: settleStored },
  { name: "settleReport", settle: settleReport },
])("$name keeps the scan question without a stored uric acid finding", ({ settle }) => {
  const impression = "Uric acid calculus in the left kidney.";
  const study = { ...originalStudy, bodyRegion: "Abdomen", impression };
  const urate = {
    ...risk.markers[0]!,
    markerKey: "uric_acid",
    value: 7.5,
    unit: "mg/dL",
    status: "watch" as const,
    calibratedHigh: 7,
  };
  const current = { ...risk, studies: [study], markers: [...risk.markers, urate] };
  const alert = {
    ...storedAlert,
    title: `Your ultrasound report says: "${impression}"`,
    body: "Ask your doctor about this line of the report.",
  };
  const studyQuestion = `My ultrasound report says: "${impression}" What does this line mean for me?`;
  const result = settle(
    earlierId,
    { current, later: [], typicalGap: null },
    {
      findings: [alert, ...storedRisk.findings],
      doctorQuestions: [studyQuestion, ...sixQuestions],
      narrative: null,
    },
  );
  expect(result.doctorQuestions).toEqual([
    studyQuestion,
    ...sixQuestions.slice(0, 5),
    riskQuestion,
  ]);
});

describe("stored X-ray and CT alerts with the same impression", () => {
  const xray = {
    ...originalStudy,
    kind: "xray",
    bodyRegion: "Chest",
    impression: "Mass seen.",
  };
  const ct = { ...xray, id: "ct", kind: "ct" };
  const normalXray = {
    ...later,
    reportId: laterId,
    linked: true,
    studies: [{ ...repeat, kind: "xray", bodyRegion: "Chest", impression: "Normal study." }],
  };
  const body = "Ask your doctor about this line of the report.";
  const findings = [
    { ...storedAlert, body, title: 'Your X-ray report says: "Mass seen."' },
    {
      ...storedAlert,
      body,
      title: 'Your CT scan report says: "Mass seen."',
      citedStudyIds: [ct.id],
    },
  ];
  const xrayQuestion = 'My X-ray report says: "Mass seen." What does this line mean for me?';
  const ctQuestion = 'My CT scan report says: "Mass seen." What does this line mean for me?';
  const current = { ...earlier, studies: [xray, ct] };

  test.each([
    {
      name: "settleStored",
      settle: settleStored,
      dismissed: false,
      count: 6,
      markers: [],
      extra: [],
    },
    {
      name: "settleReport",
      settle: settleReport,
      dismissed: false,
      count: 5,
      markers: risk.markers,
      extra: [riskQuestion],
    },
    {
      name: "settleStored",
      settle: settleStored,
      dismissed: true,
      count: 6,
      markers: [],
      extra: [xrayQuestion],
    },
    {
      name: "settleReport",
      settle: settleReport,
      dismissed: true,
      count: 5,
      markers: risk.markers,
      extra: [riskQuestion, xrayQuestion],
    },
  ])(
    "$name keeps all six questions alongside the CT question when dismissed is $dismissed",
    ({ settle, dismissed, count, markers, extra }) => {
      const doctorQuestions = sixQuestions.slice(0, count);
      const later = dismissed ? [] : [normalXray];
      const result = settle(
        earlierId,
        { current: { ...current, markers }, later, typicalGap: null },
        {
          findings: dismissed
            ? [{ ...findings[0]!, body: storedAlert.body }, findings[1]!]
            : findings,
          doctorQuestions: dismissed ? [ctQuestion, ...doctorQuestions] : doctorQuestions,
          narrative: null,
        },
      );
      expect(result.doctorQuestions).toEqual([...extra, ctQuestion, ...doctorQuestions]);
      if (settle === settleReport) expect(result).not.toHaveProperty("sharedLineQuestions");
    },
  );

  test.each([
    { action: "keeps", doctorQuestions: [xrayQuestion, ctQuestion] },
    { action: "restores", doctorQuestions: [] },
  ])("a normal chest X-ray $action the CT question", ({ doctorQuestions }) => {
    const result = settleStored(
      earlierId,
      { current, later: [normalXray], typicalGap: null },
      { findings, doctorQuestions, narrative: null },
    );
    expect(result.settled).toMatchObject([{ title: findings[0]!.title, state: "settled" }]);
    expect(result.findings).toMatchObject([{ citedStudyIds: [ct.id] }]);
    expect(result.doctorQuestions).toEqual([ctQuestion]);
  });

  test("without a later study missing questions for different lines stay absent", () => {
    const studies = [xray, { ...ct, impression: "Nodule seen." }];
    const other = { ...findings[1]!, title: 'Your CT scan report says: "Nodule seen."' };
    const result = settleStored(
      earlierId,
      { current: { ...current, studies }, later: [], typicalGap: null },
      { findings: [findings[0]!, other], doctorQuestions: [], narrative: null },
    );
    expect(result.doctorQuestions).toEqual([]);
  });
});

const reopenedChange = {
  ...storedRisk.findings[0]!,
  kind: "change" as const,
  title: "Thyroid stimulating hormone worsening: 2 µIU/mL in Jan 2025, 6.1 µIU/mL in Feb 2025",
  severity: "watch" as const,
};
const confirmedAlert = {
  ...storedAlert,
  body: "A later scan repeats it. Ask your doctor about this line of the report.",
};
const unlinked = { current: { ...earlier, markers: risk.markers }, later: [], typicalGap: null };

test("restored marker questions follow open questions without moving their findings", () => {
  const findings = [confirmedAlert, ...storedRisk.findings, reopenedChange];
  const doctorQuestions = ["Other?", riskQuestion];
  const result = settleStored(earlierId, unlinked, { findings, doctorQuestions, narrative: null });
  expect(result.findings.map(({ title }) => title)).toEqual(findings.map(({ title }) => title));
  expect(result.doctorQuestions).toEqual([
    ...doctorQuestions,
    "My Thyroid stimulating hormone went from 2 µIU/mL to 6.1 µIU/mL. What could explain this change?",
  ]);
});

const changeQuestion =
  "My Thyroid stimulating hormone went from 2 µIU/mL to 6.1 µIU/mL. What could explain this change?";

function restoredQuestions(
  findings: Parameters<typeof settleStored>[2]["findings"],
  doctorQuestions = sixQuestions,
) {
  return settleStored(earlierId, unlinked, { findings, doctorQuestions, narrative: null })
    .doctorQuestions;
}

test("a reopened risk replaces only the last of six stored questions", () => {
  expect(restoredQuestions(storedRisk.findings)).toEqual([
    ...sixQuestions.slice(0, 5),
    riskQuestion,
  ]);
});

function lipid(markerKey: string, value: number) {
  return { ...risk.markers[0]!, markerKey, value, unit: "mg/dL" };
}

function lipidFinding({ markerKey }: Visit["markers"][number]) {
  return { ...storedRisk.findings[0]!, title: markerKey, citedKeys: [markerKey] };
}

const nonHdl = lipid("non_hdl_cholesterol", 220);
const nonHdlQuestion = "My Non-HDL cholesterol is 220 mg/dL. Should we retest or investigate?";

test("two reopened risks replace the last two stored questions when a repeat confirms both", () => {
  const markers = [nonHdl, ...risk.markers];
  const result = settleStored(
    earlierId,
    { current: { ...risk, markers }, later: [{ ...newerRisk, markers }], typicalGap: null },
    {
      findings: [lipidFinding(nonHdl), ...storedRisk.findings],
      doctorQuestions: sixQuestions,
      narrative: null,
    },
  );
  expect(result.doctorQuestions).toEqual([
    ...sixQuestions.slice(0, 4),
    nonHdlQuestion,
    riskQuestion,
  ]);
});

const lipids = [
  nonHdl,
  lipid("ldl_cholesterol", 180),
  lipid("hdl_cholesterol", 30),
  lipid("triglycerides", 300),
  lipid("total_cholesterol", 250),
];
const lipidVisit = { ...earlier, markers: [...lipids, ...risk.markers] };
const lipidSequence = { ...unlinked, current: lipidVisit };
const lipidRisks = lipids.map(lipidFinding);
const lipidQuestions = lipidRisks.map((finding) => reopenedAlert(finding, lipidVisit)!.askDoctor!);
const openAlert = {
  ...storedAlert,
  body: "Your ultrasound report prints this line. Ask your doctor about this line of the report.",
};

test("a stored open alert keeps its first slot when six risks reopen", () => {
  const result = settleStored(earlierId, lipidSequence, {
    findings: [openAlert, ...lipidRisks, ...storedRisk.findings],
    doctorQuestions: [question, ...sixQuestions.slice(1)],
    narrative: null,
  });
  expect(result.doctorQuestions).toEqual([question, ...lipidQuestions]);
});

test("a reopened risk replaces the fifth open risk and keeps the stored alert", () => {
  const openRisks = lipidRisks.map((finding) => ({ ...finding, body: "Review this result." }));
  const result = settleStored(earlierId, lipidSequence, {
    findings: [...openRisks, openAlert, ...storedRisk.findings],
    doctorQuestions: [...lipidQuestions, question],
    narrative: null,
  });
  expect(result.doctorQuestions).toEqual([...lipidQuestions.slice(0, 4), question, riskQuestion]);
});

test("a reopened risk replaces the last watch change and keeps the stored B12 pattern", () => {
  const names = [
    "Non-HDL cholesterol",
    "LDL cholesterol",
    "HDL cholesterol",
    "Triglycerides",
    "Total cholesterol",
  ];
  const changes = lipids.map((marker, i) => ({
    ...reopenedChange,
    citedKeys: [marker.markerKey],
    title: `${names[i]} worsening: 60 mg/dL in Jan 2025, ${marker.value} mg/dL in Feb 2025`,
  }));
  const markers = lipids.map((marker) => ({ ...marker, status: "watch" as const }));
  const current = { ...risk, markers: [...markers, ...risk.markers] };
  const watch = changes.map((finding) => reopenedAlert(finding, current)!.askDoctor!);
  const pattern = "Could my high homocysteine come from low vitamin B12?";
  const sequence = { ...unlinked, current };
  const result = settleStored(earlierId, sequence, {
    findings: [
      ...changes.map((finding) => ({ ...finding, body: "Review this change." })),
      ...storedRisk.findings,
    ],
    doctorQuestions: [...watch, pattern],
    narrative: null,
  });
  expect(result.doctorQuestions).toEqual([...watch.slice(0, 4), pattern, riskQuestion]);
});

test("an improving marker still at risk keeps its first stored question when TSH reopens", () => {
  const vldl = lipid("vldl_cholesterol", 55);
  const current = { ...lipidVisit, markers: [vldl, ...lipidVisit.markers] };
  const improving = {
    ...lipidFinding(vldl),
    kind: "change" as const,
    title: "VLDL cholesterol improving: 70 mg/dL in Jan 2025, 55 mg/dL in Feb 2025",
    body: "Review this change.",
  };
  const first = reopenedAlert(lipidFinding(vldl), current)!.askDoctor!;
  const openRisks = lipidRisks.map((finding) => ({ ...finding, body: "Review this result." }));
  const sequence = { ...unlinked, current };
  const result = settleStored(earlierId, sequence, {
    findings: [improving, ...openRisks, ...storedRisk.findings],
    doctorQuestions: [first, ...lipidQuestions],
    narrative: null,
  });
  expect(result.doctorQuestions).toEqual([first, ...lipidQuestions.slice(0, 4), riskQuestion]);
});

test("settling HDL moves the open Non-HDL risk behind watch questions but keeps its slot", () => {
  const hdl = lipid("hdl_cholesterol", 30);
  const repeatHdl = { ...hdl, value: 60, status: "optimal" as const };
  const result = settleStored(
    earlierId,
    {
      current: { ...risk, markers: [hdl, nonHdl, ...risk.markers] },
      later: [{ ...optimal, markers: [repeatHdl] }],
      typicalGap: null,
    },
    {
      findings: [
        lipidFinding(hdl),
        { ...lipidFinding(nonHdl), body: "Review this result." },
        ...storedRisk.findings,
      ],
      doctorQuestions: [nonHdlQuestion, ...sixQuestions.slice(0, 5)],
      narrative: null,
    },
  );
  expect(result.doctorQuestions).toEqual([
    ...sixQuestions.slice(0, 4),
    nonHdlQuestion,
    riskQuestion,
  ]);
});

test("a stored open risk in the last slot survives ahead of a reopened risk", () => {
  const result = settleStored(earlierId, lipidSequence, {
    findings: [{ ...lipidFinding(nonHdl), body: "Review this result." }, ...storedRisk.findings],
    doctorQuestions: [...sixQuestions.slice(0, 5), nonHdlQuestion],
    narrative: null,
  });
  expect(result.doctorQuestions).toEqual([
    ...sixQuestions.slice(0, 4),
    nonHdlQuestion,
    riskQuestion,
  ]);
});

test("six stored open alerts leave no slot for a reopened risk", () => {
  const studies = sixQuestions.map((id, i) => ({
    ...originalStudy,
    id,
    impression: `A ${i + 1} mm nodule.`,
  }));
  const visit = { ...risk, studies };
  const alerts = studies.map(({ id }) => ({ ...storedAlert, citedStudyIds: [id] }));
  const doctorQuestions = alerts.map((finding) => reopenedAlert(finding, visit)!.askDoctor!);
  const findings = alerts.map((finding) => ({ ...finding, body: openAlert.body }));
  const sequence = { ...unlinked, current: visit };
  const result = settleStored(earlierId, sequence, {
    findings: [...findings, ...storedRisk.findings],
    doctorQuestions,
    narrative: null,
  });
  expect(result.doctorQuestions).toEqual(doctorQuestions);
});

test("an open alert without a stored question takes no slot from a reopened risk", () => {
  expect(restoredQuestions([openAlert, ...storedRisk.findings])).toEqual([
    ...sixQuestions.slice(0, 5),
    riskQuestion,
  ]);
});

test("a stored risk question reopens in place without a duplicate or an eviction", () => {
  const questions = [...sixQuestions.slice(0, 5), riskQuestion];
  expect(restoredQuestions(storedRisk.findings, questions)).toEqual(questions);
});

test("a reopened risk fills the sixth slot without removing a stored question", () => {
  const questions = sixQuestions.slice(0, 5);
  expect(restoredQuestions(storedRisk.findings, questions)).toEqual([...questions, riskQuestion]);
});

test("a reopened watch change cannot displace a stored question or a reopened risk", () => {
  const findings = [reopenedChange, ...storedRisk.findings];
  const expected = [...sixQuestions.slice(0, 5), riskQuestion];
  expect(restoredQuestions(findings)).toEqual(expected);
  expect(restoredQuestions(findings, sixQuestions.slice(0, 5))).toEqual(expected);
});

test("a watch repeat removes the eviction priority of a reopened risk", () => {
  const watch = { ...optimal, markers: [{ ...optimal.markers[0]!, status: "watch" as const }] };
  const result = settleStored(
    earlierId,
    { current: risk, later: [watch], typicalGap: null },
    { ...storedRisk, doctorQuestions: sixQuestions },
  );
  expect(result.doctorQuestions).toEqual(sixQuestions);
});

test("a reopened study alert stays first when a risk also needs a slot", () => {
  expect(restoredQuestions([...storedRisk.findings, storedAlert])).toEqual([
    question,
    ...sixQuestions.slice(0, 4),
    riskQuestion,
  ]);
});

test("stored questions keep their order and duplicates when nothing reopens", () => {
  const questions = ["One?", "Two?", "One?"];
  expect(restoredQuestions([], questions)).toEqual(questions);
});

test("a watch change still displays before a later risk when both fit", () => {
  const questions = sixQuestions.slice(0, 4);
  expect(restoredQuestions([reopenedChange, ...storedRisk.findings], questions)).toEqual([
    ...questions,
    changeQuestion,
    riskQuestion,
  ]);
});

test("reopened markers and an unlinked repeat alert keep their stored order and severity", () => {
  const findings = [reopenedChange, ...storedRisk.findings, confirmedAlert];
  const result = settleStored(earlierId, unlinked, { ...storedRisk, findings });
  expect(result.findings.map(({ kind, severity }) => [kind, severity])).toEqual([
    ["change", "watch"],
    ["risk", "risk"],
    ["study_alert", "risk"],
  ]);
});

test("an unlinked repeat alert with its note replaces only the body", () => {
  const doctorQuestions = ["Other?", question];
  const result = settleStored(earlierId, unlinked, {
    findings: [confirmedAlert],
    doctorQuestions,
    narrative: null,
  });
  expect(result.findings[0]?.body).toBe(
    "Your ultrasound report prints this line. Ask your doctor about this line of the report.",
  );
  expect(result.doctorQuestions).toEqual(doctorQuestions);
});

test("a live repeat keeps its wording and takes its severity from the repeat", () => {
  const body = "The report of 11 Feb 2025 repeats it.";
  const watch = { ...optimal, markers: [{ ...optimal.markers[0]!, status: "watch" as const }] };
  const result = settleStored(
    earlierId,
    { current: risk, later: [watch], typicalGap: null },
    { ...storedRisk, findings: [{ ...storedRisk.findings[0]!, body }] },
  );
  expect(result.findings).toMatchObject([{ body, severity: "watch" }]);
});

test("a reopened alert and its missing question come first", () => {
  const other = {
    kind: "risk" as const,
    severity: "risk" as const,
    title: "TSH",
    body: "TSH is high.",
    citedKeys: ["tsh"],
    citedStudyIds: [],
  };
  const questions = ["One?", "Two?", "Three?", "Four?", "Five?", "Six?"];
  const result = settleStored(
    earlierId,
    { current: earlier, later: [], typicalGap: null },
    {
      findings: [
        other,
        storedAlert,
        { ...other, title: "LDL", body: "LDL is high.", citedKeys: ["ldl"] },
      ],
      doctorQuestions: questions,
      narrative: null,
    },
  );
  expect(result.findings.map(({ body }) => body)).toEqual([
    "Your ultrasound report prints this line. Ask your doctor about this line of the report.",
    other.body,
    "LDL is high.",
  ]);
  expect(result.doctorQuestions).toEqual([question, ...questions.slice(0, 5)]);
});

test("a confirmed alert moves its question to the front only once", () => {
  const result = settleStored(
    earlierId,
    {
      current: earlier,
      later: [{ ...flagged, reportId: laterId, linked: true }],
      typicalGap: null,
    },
    { findings: [storedAlert], doctorQuestions: ["Other?", question], narrative: null },
  );
  expect(result.findings[0]?.sequence?.state).toBe("confirmed");
  expect(result.findings[0]?.body).not.toContain("Settled");
  expect(result.doctorQuestions).toEqual([question, "Other?"]);
});

test("a still-settled alert stays out of the findings and questions", () => {
  const result = settleStored(
    earlierId,
    { current: earlier, later: [{ ...clear, reportId: laterId, linked: true }], typicalGap: null },
    { findings: [storedAlert], doctorQuestions: [], narrative: null },
  );
  expect(result.findings).toEqual([]);
  expect(result.settled).toMatchObject([{ title: storedAlert.title, state: "settled" }]);
  expect(result.doctorQuestions).toEqual([]);
});

test.each([
  { ...studyCase, first: flagged, last: clear, state: "confirmed", reportId: "b" },
  { ...studyCase, first: clear, last: flagged, state: "confirmed" },
  {
    current: risk,
    finding: { kind: "risk" as const, citedKeys: ["tsh"], citedStudyIds: [] },
    linked: ["a"],
    first: recheck,
    last: { ...recheck, markers: risk.markers },
    state: "settled",
    reportId: "b",
  },
])("same-day $finding.kind follow-ups leave the finding $state via $reportId", async (row) => {
  const { current, finding, first, last, linked, state, reportId } = row;
  const createdAt = new Date("2026-10-13T09:00:00Z");
  store.near = [{ id: "b", date: first.date, createdAt }];
  store.visits.set("b", { visit: first, createdAt });
  store.visits.set("a", { visit: last, createdAt: new Date("2026-10-13T10:00:00Z") });
  await store.insertDetectedLinks(
    "owner",
    linked.map((laterReportId) => ({
      earlierReportId: earlierId,
      laterReportId,
      kind: "repeat",
    })),
  );

  const visits = await loadLaterVisits("p1", earlierId, current.date);
  const settlement = settleFinding(finding, current, visits.later, visits.typicalGap);
  expect(settlement).toMatchObject({ state, reportId });
});

test("settling the picked row keeps the other risk and its question", () => {
  const title = "Thyroid stimulating hormone 12 µIU/mL has risk status";
  const question = "My Thyroid stimulating hormone is 12 µIU/mL. Should we retest or investigate?";
  const result = settleReport(
    earlierId,
    { current: { ...risk, studies: [] }, later: [optimal], typicalGap: null },
    {
      findings: [...storedRisk.findings, { ...storedRisk.findings[0]!, title, body: "Review it." }],
      doctorQuestions: [riskQuestion, question],
      narrative: null,
    },
  );
  expect(result.settled).toMatchObject([{ title: "TSH" }]);
  expect(result.findings).toMatchObject([{ title, severity: "risk" }]);
  expect(result.doctorQuestions).toEqual([question]);
});

test("a resolved quote gives way to the current alert and its settlement", () => {
  const old = "The mass has resolved.";
  const finding = {
    ...storedAlert,
    title: 'Your ultrasound report says: "The mass has resolved."',
  };
  const input = {
    findings: [finding],
    doctorQuestions: [
      'My ultrasound report says: "The mass has resolved." What does this line mean for me?',
    ],
    narrative: null,
  };
  const study = { ...originalStudy, result: old, impression: "Left adnexal mass." };
  const current = { ...earlier, studies: [study] };
  const title = 'Your ultrasound report says: "Left adnexal mass."';
  const open = settleStored(earlierId, { current, later: [], typicalGap: null }, input);
  expect(open.findings).toMatchObject([
    { title, body: expect.stringContaining("Ask your doctor") },
  ]);
  expect(open.doctorQuestions).toEqual([
    'My ultrasound report says: "Left adnexal mass." What does this line mean for me?',
  ]);
  const studies = [{ ...study, id: "later", impression: "Normal study.", result: null }];
  const next = { ...later, studies, linked: true, reportId: laterId };
  const read = settleStored(earlierId, { current, later: [next], typicalGap: null }, input);
  expect(read.settled).toMatchObject([{ title, earlier: { text: "Left adnexal mass." } }]);
  expect(read.doctorQuestions).toEqual([]);
});

test("a quoted qualifier stays in the stored alert title", () => {
  const title = 'Your ultrasound report says: "The mass has resolved "partially"."';
  const study = { ...originalStudy, impression: "The mass has resolved." };
  const current = { ...earlier, studies: [study] };
  const result = settleStored(
    earlierId,
    { current, later: [], typicalGap: null },
    { findings: [{ ...storedAlert, title }], doctorQuestions: [], narrative: null },
  );
  expect(result.findings).toMatchObject([{ title }]);
});

test("retiring an ultrasound question keeps a CT question with the same opening words", () => {
  const ultrasound = { ...originalStudy, impression: "The mass has resolved" };
  const ct = {
    ...originalStudy,
    id: "ct",
    kind: "ct",
    impression: "The mass has resolved, new nodule.",
  };
  const current = { ...earlier, studies: [ultrasound, ct] };
  const retired =
    'My ultrasound report says: "The mass has resolved" What does this line mean for me?';
  const keep =
    'My CT scan report says: "The mass has resolved, new nodule." What does this line mean for me?';
  const findings = [
    { ...storedAlert, title: 'Your ultrasound report says: "The mass has resolved"' },
    {
      ...storedAlert,
      title: 'Your CT scan report says: "The mass has resolved, new nodule."',
      body: "Your CT scan report prints this line. Ask your doctor about this line of the report.",
      citedStudyIds: [ct.id],
    },
  ];
  const read = settleStored(
    earlierId,
    { current, later: [], typicalGap: null },
    { findings, doctorQuestions: [retired, keep], narrative: null },
  );
  expect(read.findings).toMatchObject([{ citedStudyIds: [ct.id] }]);
  expect(read.doctorQuestions).toEqual([keep]);
});

test.each(["restored", "replaced"] as const)(
  "a %s alert needs an adequate later study to settle",
  (source) => {
    const study = {
      ...originalStudy,
      result: "The mass has resolved.",
      impression: "Left adnexal mass.",
    };
    const current = { ...earlier, markers: [], studies: [study] };
    const old = { ...storedAlert, title: 'Your ultrasound report says: "The mass has resolved."' };
    const input = {
      findings: source === "restored" ? [] : [old],
      doctorQuestions: [],
      narrative: null,
    };
    const read = (adequacy: string | null) => {
      const scan = { ...study, id: "later", impression: "Normal study.", result: null, adequacy };
      const next = { ...later, studies: [scan], linked: true, reportId: laterId };
      return settleReport(earlierId, { current, later: [next], typicalGap: null }, input);
    };
    const title = 'Your ultrasound report says: "Left adnexal mass."';
    const open = read("Unsatisfactory");
    expect(open.settled).toEqual([]);
    expect(open.findings).toMatchObject([{ title }]);
    expect(open.doctorQuestions).toEqual([
      'My ultrasound report says: "Left adnexal mass." What does this line mean for me?',
    ]);
    const clear = read(null);
    expect(clear.settled).toMatchObject([{ title }]);
    expect(clear.doctorQuestions).toEqual([]);
  },
);
