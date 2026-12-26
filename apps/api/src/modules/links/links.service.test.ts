import { settleFinding, type Visit } from "@mediwise/engine";
import { beforeEach, expect, test, vi } from "vitest";
import split from "../../../../../packages/engine/fixtures/repeat-study-split.json" with { type: "json" };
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

test.each([
  { first: originalStudy.impression, last: repeat.impression, state: "settled" },
  { first: repeat.impression, last: originalStudy.impression, state: "confirmed" },
])("the later same-day upload leaves the alert $state", async ({ first, last, state }) => {
  store.near = [];
  const followUp = (impression: typeof repeat.impression) => ({
    ...later,
    studies: [{ ...repeat, impression }],
  });
  store.visits.set("b", { visit: followUp(first), createdAt: new Date("2026-10-13T09:00:00Z") });
  store.visits.set("a", { visit: followUp(last), createdAt: new Date("2026-10-13T10:00:00Z") });
  await store.insertDetectedLinks(
    "owner",
    ["a", "b"].map((laterReportId) => ({
      earlierReportId: earlierId,
      laterReportId,
      kind: "repeat",
    })),
  );

  const visits = await loadLaterVisits("p1", earlierId, earlier.date);
  const settlement = settleFinding(
    { kind: "study_alert", citedKeys: [], citedStudyIds: [originalStudy.id] },
    earlier,
    visits.later,
  );
  expect(settlement).toMatchObject({ state, reportId: "a" });
});
