import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { db } from "../../db/client.js";
import { profiles, reportMarkers, reports } from "../../db/schema.js";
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

  expect(await listDoneReports(owner, profileId)).toMatchObject([{ id: reportId }]);
  expect(await listMarkerRows(owner, profileId)).toMatchObject([
    { reportId, markerKey: "creatinine", value: 1.1 },
  ]);
  const [foreignReports, foreignMarkers] = await Promise.all([
    listDoneReports(stranger, profileId),
    listMarkerRows(stranger, profileId),
  ]);
  expect(foreignReports).toEqual([]);
  expect(foreignMarkers).toEqual([]);
});
