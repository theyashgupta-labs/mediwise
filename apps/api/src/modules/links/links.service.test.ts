import { settleFinding, type Visit } from "@mediwise/engine";
import { beforeEach, expect, test, vi } from "vitest";
import split from "../../../../../packages/engine/fixtures/repeat-study-split.json" with { type: "json" };
import markerRepeat from "../../../../../packages/engine/fixtures/repeat-study.json" with { type: "json" };
import { listReportLinks, loadLaterVisits, proposeLinks, settleStored } from "./links.service.js";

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
const optimal = { ...recheck, reportId: laterId, linked: false };
const newerRisk = { ...optimal, reportId: "newer", date: "2025-02-12", markers: risk.markers };

test.each([
  { later: [], state: undefined },
  { later: [optimal, newerRisk], state: "confirmed" },
])("an open risk restores its question when the repeat state is $state", ({ later, state }) => {
  const result = settleStored(earlierId, { current: risk, later, typicalGap: null }, storedRisk);
  expect(result.findings[0]?.sequence?.state).toBe(state);
  expect(result.findings[0]?.body).not.toContain("Settled");
  expect(result.doctorQuestions).toEqual([
    "My Thyroid stimulating hormone is 6.1 µIU/mL. Should we retest or investigate?",
  ]);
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

test("an open study alert stays ahead of a reopened risk and the remaining findings", () => {
  const alert = { ...storedAlert, body: "Ask your doctor about this line of the report." };
  const other = {
    ...storedRisk.findings[0]!,
    title: "LDL",
    body: "LDL is high.",
    citedKeys: ["ldl"],
  };
  const result = settleStored(
    earlierId,
    { current: { ...earlier, markers: risk.markers }, later: [], typicalGap: null },
    { ...storedRisk, findings: [alert, other, ...storedRisk.findings] },
  );
  expect(result.findings.map(({ title }) => title)).toEqual([alert.title, "TSH", "LDL"]);
});

test("live risk comes before reopened watch and optimal changes", () => {
  const marker = storedRisk.findings[0]!;
  const change = { ...marker, kind: "change" as const };
  const result = settleStored(
    earlierId,
    { current: risk, later: [], typicalGap: null },
    {
      ...storedRisk,
      findings: [
        { ...change, severity: "optimal", title: "HDL", citedKeys: ["hdl_cholesterol"] },
        { ...change, severity: "watch", title: "LDL", citedKeys: ["ldl_cholesterol"] },
        { ...marker, severity: "watch", body: "TSH is high." },
      ],
    },
  );
  expect(result.findings.map(({ severity }) => severity)).toEqual(["risk", "watch", "optimal"]);
});

test("a change uses the current marker status or its stored severity if missing", () => {
  const change = {
    ...storedRisk.findings[0]!,
    kind: "change" as const,
    severity: "watch" as const,
  };
  const stored = { ...storedRisk, findings: [change] };
  const sequence = { current: risk, later: [], typicalGap: null };
  expect(settleStored(earlierId, sequence, stored).findings[0]?.severity).toBe("risk");
  const current = { ...risk, markers: [{ ...risk.markers[0]!, status: null }] };
  const result = settleStored(earlierId, { ...sequence, current }, stored);
  expect(result.findings[0]?.severity).toBe("watch");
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

test("restored marker questions follow alert questions before the six-question limit", () => {
  const sequence = { current: { ...earlier, markers: risk.markers }, later: [], typicalGap: null };
  const markerQuestion =
    "My Thyroid stimulating hormone is 6.1 µIU/mL. Should we retest or investigate?";
  const findings = [...storedRisk.findings, storedAlert];
  const stored = { findings, doctorQuestions: ["Other?"], narrative: null };
  expect(settleStored(earlierId, sequence, stored).doctorQuestions).toEqual([
    question,
    markerQuestion,
    "Other?",
  ]);
  const doctorQuestions = [question, "One?", "Two?", "Three?", "Four?", "Five?"];
  const alert = { ...storedAlert, body: "Ask your doctor about this line of the report." };
  const full = { ...stored, findings: [...storedRisk.findings, alert], doctorQuestions };
  expect(settleStored(earlierId, sequence, full).doctorQuestions).toEqual([
    question,
    markerQuestion,
    ...doctorQuestions.slice(1, 5),
  ]);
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
