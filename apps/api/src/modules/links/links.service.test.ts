import { settleFinding, type Visit } from "@mediwise/engine";
import { beforeEach, expect, test, vi } from "vitest";
import split from "../../../../../packages/engine/fixtures/repeat-study-split.json" with { type: "json" };
import markerRepeat from "../../../../../packages/engine/fixtures/repeat-study.json" with { type: "json" };
import { listReportLinks, loadLaterVisits, proposeLinks } from "./links.service.js";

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
