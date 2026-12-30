import { randomUUID } from "node:crypto";
import { beforeAll, expect, test } from "vitest";
import { db } from "../../db/client.js";
import { denseHistoryReports, insertDenseHistory } from "../../db/dense-history.js";
import {
  reportFiles,
  reportMarkers,
  reports,
  studies,
  studyMeasurements,
} from "../../db/schema.js";
import { findEarlierVisits, findVisits } from "./findings.repo.js";

const dense = denseHistoryReports("2026-10-13");
const moonLabs = dense.findIndex((report) => report.labName === "Moon Labs");
let profileId: string;
let ids: string[];

beforeAll(async () => {
  ({ profileId, reportIds: ids } = await insertDenseHistory(randomUUID(), dense));
});

test("audit row 3: the second full panel loads the first full panel as an earlier visit, six reports back", async () => {
  const earlier = await findEarlierVisits(profileId, ids[moonLabs]!, "2026-09-15");

  expect(earlier.map(({ date }) => date)).toEqual([
    "2026-09-08",
    "2026-09-01",
    "2026-08-25",
    "2026-08-18",
    "2026-08-11",
    "2026-08-04",
  ]);
  expect(earlier.at(-1)?.markers.map(({ markerKey }) => markerKey)).toContain("ldl_cholesterol");
});

test("audit row 3: earlier visits put the newest upload of a date first", async () => {
  const earlier = await findEarlierVisits(profileId, ids.at(-1)!, "2026-10-13");

  expect(earlier).toHaveLength(11);
  expect(earlier.slice(3, 5).map(({ date, labName }) => `${date} ${labName}`)).toEqual([
    "2026-09-15 Lakeview Lab",
    "2026-09-15 Moon Labs",
  ]);
});

test("a visit batch returns the earlier visit first when the later visit was inserted first", async () => {
  const { reportIds } = await insertDenseHistory(randomUUID(), [dense.at(-1)!, dense[0]!]);

  expect([...(await findVisits(reportIds)).keys()]).toEqual(reportIds.toReversed());
});

test("a visit batch orders reports from the same day by id", async () => {
  const ordered = [randomUUID(), randomUUID()].sort();
  await db.insert(reports).values(
    ordered.toReversed().map((id) => ({
      id,
      profileId,
      sourceKind: "pdf" as const,
      collectedAt: "2026-11-01",
    })),
  );

  expect([...(await findVisits(ordered.toReversed())).keys()]).toEqual(ordered);
});

test("a visit keeps markers and study measurements in insert order", async () => {
  const reportId = randomUUID();
  const fileId = randomUUID();
  const studyId = randomUUID();
  const ordered = [randomUUID(), randomUUID()].sort();
  const rows = ordered.map((id, value) => ({ id, value })).reverse();
  await db.insert(reports).values({ id: reportId, profileId, sourceKind: "pdf" });
  await db.insert(reportMarkers).values(
    rows.map((row) => ({
      ...row,
      reportId,
      rawName: "Creatinine",
      markerKey: "creatinine",
    })),
  );
  await db.insert(reportFiles).values({
    id: fileId,
    reportId,
    storagePath: `${fileId}.pdf`,
    mime: "application/pdf",
    size: 1000,
  });
  await db.insert(studies).values({
    id: studyId,
    reportId,
    reportFileId: fileId,
    kind: "ecg",
    pageIndex: 0,
  });
  const readings = rows.map((row) => ({ ...row, studyId, key: "heart_rate" }));
  await db.insert(studyMeasurements).values(readings);

  const { visit } = (await findVisits([reportId])).get(reportId)!;
  expect(visit.markers.map(({ value }) => value)).toEqual([1, 0]);
  expect(visit.studies[0]!.measurements.map(({ value }) => value)).toEqual([1, 0]);
});

test("a visit batch keeps each report's markers, studies and measurements together", async () => {
  const rows = [0, ids.length - 1].map((index) => ({
    index,
    reportId: ids[index]!,
    fileId: randomUUID(),
    studyId: randomUUID(),
    value: 70 + index,
  }));
  await db.insert(reportFiles).values(
    rows.map(({ fileId, reportId }) => ({
      id: fileId,
      reportId,
      storagePath: `${fileId}.pdf`,
      mime: "application/pdf",
      size: 1000,
    })),
  );
  await db.insert(studies).values(
    rows.map(({ studyId, reportId, fileId }) => ({
      id: studyId,
      reportId,
      reportFileId: fileId,
      kind: "ecg" as const,
      pageIndex: 0,
      adequacy: "Inadequate",
      findingsText: "Limited study.",
    })),
  );
  await db
    .insert(studyMeasurements)
    .values(rows.map(({ studyId, value }) => ({ studyId, key: "heart_rate", value, unit: "bpm" })));

  const visits = await findVisits([ids.at(-1)!, randomUUID(), ids[0]!]);

  expect(visits.size).toBe(2);
  for (const { index, reportId, studyId, value } of rows) {
    const { visit } = visits.get(reportId)!;
    const keys = dense[index]!.markers.map(({ markerKey }) => markerKey);
    expect(visit.markers.map(({ markerKey }) => markerKey).sort()).toEqual(keys.sort());
    for (const { markerKey, derived } of dense[index]!.markers) {
      expect(visit.markers).toContainEqual(expect.objectContaining({ markerKey, derived }));
    }
    expect(visit.studies).toMatchObject([
      {
        id: studyId,
        adequacy: "Inadequate",
        findings: "Limited study.",
        measurements: [{ key: "heart_rate", value, unit: "bpm" }],
      },
    ]);
  }
});
