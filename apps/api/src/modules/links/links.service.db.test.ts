import { settleFinding } from "@mediwise/engine";
import { randomUUID } from "node:crypto";
import { beforeAll, expect, test } from "vitest";
import { denseHistoryReports, insertDenseHistory } from "../../db/dense-history.js";
import { loadLaterVisits, loadSequences } from "./links.service.js";

const dense = denseHistoryReports("2026-10-13");
const moonLabs = dense.findIndex((report) => report.labName === "Moon Labs");
let profileId: string;
let ids: string[];

beforeAll(async () => {
  ({ profileId, reportIds: ids } = await insertDenseHistory(randomUUID(), dense));
});

test("the MEDI-71 repeat rule reads a typical gap of 7 days and the reports of the next 30 days, same-day twin included", async () => {
  const { later, typicalGap } = await loadLaterVisits(profileId, ids[moonLabs]!, "2026-09-15");

  expect(typicalGap).toBe(7);
  expect(later.map(({ reportId, date }) => `${ids.indexOf(reportId)} ${date}`)).toEqual([
    `${moonLabs + 1} 2026-09-15`,
    `${moonLabs + 2} 2026-09-22`,
    `${moonLabs + 3} 2026-09-29`,
    `${moonLabs + 4} 2026-10-06`,
    `${moonLabs + 5} 2026-10-13`,
  ]);
  expect(later.every(({ linked }) => !linked)).toBe(true);
});

test("the MEDI-71 repeat rule stops at 30 days after the report", async () => {
  const { later } = await loadLaterVisits(profileId, ids[1]!, "2026-08-11");

  expect(later.map(({ date }) => date)).toEqual([
    "2026-08-18",
    "2026-08-25",
    "2026-09-01",
    "2026-09-08",
  ]);
});

test("only held counts beyond day 30 reach single and batch settlement", async () => {
  const low = {
    ...dense[0]!.markers[0]!,
    markerKey: "neutrophils_abs",
    value: 0.6,
    unit: "10^3/µL",
    status: "risk" as const,
    calibratedLow: 2,
    calibratedHigh: 7,
  };
  const normal = { ...low, value: 4, status: "optimal" as const };
  const held = {
    ...normal,
    markerKey: "neutrophils_pct",
    unit: "/cu.mm",
    value: 4000,
    status: null,
    calibratedLow: null,
    calibratedHigh: null,
    labRangeLow: null,
    labRangeHigh: null,
  };
  const other = { ...held, markerKey: "hemoglobin", unit: "g/dL" };
  const start = "2026-01-01";
  const seeded = await insertDenseHistory(randomUUID(), [
    { ...dense[0]!, collectedAt: start, markers: [low] },
    { ...dense[1]!, collectedAt: "2026-01-10", markers: [normal] },
    { ...dense[2]!, collectedAt: "2026-03-01", markers: [held, other, normal] },
    { ...dense[3]!, collectedAt: "2026-04-01", markers: [other] },
  ]);
  const id = seeded.reportIds[0]!;
  const single = await loadLaterVisits(seeded.profileId, id, start);
  const batch = (await loadSequences(seeded.profileId, [id])).get(id)!;
  const finding = { kind: "risk" as const, citedKeys: [low.markerKey], citedStudyIds: [] };
  for (const { later } of [single, batch]) {
    expect(later).toMatchObject([
      { reportId: seeded.reportIds[1] },
      { reportId: seeded.reportIds[2], markers: [{ markerKey: held.markerKey }], studies: [] },
    ]);
    expect(settleFinding(finding, batch.current, later)).toBeUndefined();
  }
});
