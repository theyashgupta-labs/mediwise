import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { db } from "../../db/client.js";
import { denseHistoryReports, insertDenseHistory } from "../../db/dense-history.js";
import {
  profiles,
  reportFiles,
  reportMarkers,
  reports,
  studies,
  studyMeasurements,
} from "../../db/schema.js";
import { listDoneReports, listMarkerRows } from "./trends.repo.js";

test("only the profile owner can list done reports and marker rows", async () => {
  const owner = randomUUID();
  const stranger = randomUUID();
  const profileId = randomUUID();
  const reportId = randomUUID();
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId: owner,
    name: "Mira Sample",
    relation: "other",
    ancestry: "unknown",
  });
  await db.insert(reports).values({
    id: reportId,
    profileId,
    sourceKind: "pdf",
    status: "done",
    collectedAt: "2025-03-10",
  });
  await db.insert(reportMarkers).values({
    reportId,
    rawName: "Creatinine",
    markerKey: "creatinine",
    value: 1.1,
    unit: "mg/dL",
  });
  const reportFileId = randomUUID();
  const studyId = randomUUID();
  await db.insert(reportFiles).values({
    id: reportFileId,
    reportId,
    storagePath: `${owner}/${reportId}/ecg.pdf`,
    mime: "application/pdf",
    size: 200,
  });
  await db.insert(studies).values({
    id: studyId,
    reportId,
    reportFileId,
    kind: "ecg",
    pageIndex: 0,
  });
  await db.insert(studyMeasurements).values({ studyId, key: "heart_rate", value: 72, unit: "bpm" });

  expect(await listDoneReports(owner, profileId)).toMatchObject([{ id: reportId }]);
  const rows = await listMarkerRows(owner, profileId);
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ reportId, markerKey: "creatinine", value: 1.1 }),
      expect.objectContaining({ reportId, markerKey: "heart_rate", value: 72, unit: "bpm" }),
    ]),
  );
  const [foreignReports, foreignMarkers] = await Promise.all([
    listDoneReports(stranger, profileId),
    listMarkerRows(stranger, profileId),
  ]);
  expect.soft(foreignReports).toEqual([]);
  expect.soft(foreignMarkers).toEqual([]);
});

test("marker rows follow visit date and report id even when uploads arrive out of order", async () => {
  const owner = randomUUID();
  const base = denseHistoryReports("2026-01-01")[0]!;
  const marker = base.markers[0]!;
  const history = ["2026-01-02", "2026-01-01", "2026-01-01"].map((collectedAt) => ({
    ...base,
    collectedAt,
    markers: [marker],
  }));
  const { profileId, reportIds } = await insertDenseHistory(owner, history);
  const rows = await listMarkerRows(owner, profileId, marker.markerKey);

  const expected = [...reportIds.slice(1).sort(), reportIds[0]];
  expect(rows.map(({ reportId }) => reportId)).toEqual(expected);
});
