import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { db } from "../../db/client.js";
import { profiles, reportFiles, reportMarkers, reports } from "../../db/schema.js";
import { exportMe } from "./me.service.js";

test("the account download warns about a film even without file links", async () => {
  const ownerUserId = randomUUID();
  const profileId = randomUUID();
  const reportId = randomUUID();
  const reportFileId = randomUUID();
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId,
    name: "Mira Sample",
    relation: "self",
    ancestry: "unknown",
  });
  await db.insert(reports).values({
    id: reportId,
    profileId,
    status: "done",
    sourceKind: "pdf",
    verdict: "All 1 markers sit in your calibrated ranges. Nothing needs to move first.",
  });
  await db.insert(reportFiles).values({
    id: reportFileId,
    reportId,
    storagePath: `${reportId}.pdf`,
    mime: "application/pdf",
    size: 1,
    pageClasses: ["lab_panel", "raw_image"],
  });
  await db.insert(reportMarkers).values({
    reportId,
    reportFileId,
    markerKey: "ferritin",
    rawName: "Ferritin",
    value: 65,
    unit: "ng/mL",
    status: "optimal",
  });

  const download = await exportMe(ownerUserId);
  expect(download.reports).toMatchObject([
    {
      id: reportId,
      verdict: "1 of 1 markers sit in your calibrated ranges. We could not check 1 page.",
    },
  ]);
});
