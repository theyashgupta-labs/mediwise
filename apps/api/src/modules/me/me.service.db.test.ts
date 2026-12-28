import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { db } from "../../db/client.js";
import {
  findings,
  profiles,
  reportFiles,
  reportLinks,
  reportMarkers,
  reports,
  studies,
} from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import { getReportDetail } from "../reports/index.js";
import { exportMe } from "./me.service.js";

async function savedReport() {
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

  return { ownerUserId, profileId, reportId, reportFileId };
}

test("the account download warns about a film even without file links", async () => {
  const { ownerUserId, reportId } = await savedReport();
  const download = await exportMe(ownerUserId);
  expect(download.reports).toMatchObject([
    {
      id: reportId,
      verdict: "1 of 1 markers sit in your calibrated ranges. We could not check 1 page.",
    },
  ]);
});

test("a repeat note keeps only the film warning in the account download", async () => {
  const { ownerUserId, reportId } = await savedReport();
  await db.insert(reportFiles).values({
    reportId,
    storagePath: `${reportId}/second.pdf`,
    mime: "application/pdf",
    pageIndex: 1,
    size: 1,
    pageClasses: ["lab_panel"],
  });
  const before = await exportMe(ownerUserId);
  expect(before.reports[0]?.verdict).toContain("We could not check 2 pages.");
  await db
    .update(reportMarkers)
    .set({ note: "65 ng/mL" })
    .where(eq(reportMarkers.reportId, reportId));
  const after = await exportMe(ownerUserId);
  expect(after.reports[0]?.verdict).toContain("We could not check 1 page.");
});

async function savedRisk() {
  const report = await savedReport();
  const { ownerUserId, reportId } = report;
  await db.update(reports).set({ collectedAt: "2025-03-01" }).where(eq(reports.id, reportId));
  await db
    .update(reportMarkers)
    .set({ value: 5, status: "risk" })
    .where(eq(reportMarkers.reportId, reportId));
  const cipher = await cipherFor(ownerUserId);
  const finding = {
    id: randomUUID(),
    reportId,
    kind: "risk" as const,
    severity: "risk" as const,
    title: "Ferritin 5 ng/mL has risk status",
    body: "A later report settles this finding.",
    citedKeys: ["ferritin"],
    citedStudyIds: [],
    rank: 4,
  };
  await db.insert(findings).values({
    ...finding,
    title: cipher.encrypt(finding.title),
    body: cipher.encrypt(finding.body),
  });
  return { ...report, finding };
}

test("the download reopens a risk when no later report settles it", async () => {
  const { ownerUserId, reportId, finding } = await savedRisk();
  const detail = await getReportDetail(ownerUserId, reportId);
  const { body } = detail.findings[0]!;
  expect(body).not.toBe(finding.body);
  const download = await exportMe(ownerUserId);
  expect(download.findings).toEqual([{ ...finding, body }]);
});

test("the download hedges an old scan link as the report page does", async () => {
  const { ownerUserId, reportId } = await savedReport();
  const cipher = await cipherFor(ownerUserId);
  const oldTitle = "Fatty liver on the scan";
  const oldBody = "The scan shows a fatty liver.";
  await db.insert(findings).values({
    reportId,
    kind: "link",
    severity: "watch",
    title: cipher.encrypt(oldTitle),
    body: cipher.encrypt(oldBody),
    citedKeys: [],
    citedStudyIds: [],
    rank: 2,
  });
  const detail = await getReportDetail(ownerUserId, reportId);
  const { title, body } = detail.findings[0]!;
  expect(title).not.toBe(oldTitle);
  expect(body).not.toBe(oldBody);
  const download = await exportMe(ownerUserId);
  expect(download.findings).toMatchObject([{ title, body, rank: 2 }]);
});

test("the download keeps a risk that a linked later report settles", async () => {
  const { ownerUserId, profileId, reportId, finding } = await savedRisk();
  const laterReportId = randomUUID();
  await db.insert(reports).values({
    id: laterReportId,
    profileId,
    status: "done",
    sourceKind: "pdf",
    collectedAt: "2025-03-08",
  });
  await db.insert(reportMarkers).values({
    reportId: laterReportId,
    markerKey: "ferritin",
    rawName: "Ferritin",
    value: 65,
    unit: "ng/mL",
    status: "optimal",
  });
  await db.insert(reportLinks).values({
    earlierReportId: reportId,
    laterReportId,
    kind: "repeat",
    createdBy: "user",
    state: "confirmed",
  });
  const detail = await getReportDetail(ownerUserId, reportId);
  expect(detail.settled).toMatchObject([
    { title: finding.title, later: { reportId: laterReportId } },
  ]);
  const download = await exportMe(ownerUserId);
  expect(download.findings).toEqual([finding]);
});

test("the download corrects an ultrasound alert even when a later scan settles it", async () => {
  const { ownerUserId, profileId, reportId, reportFileId } = await savedReport();
  const laterReportId = randomUUID();
  const laterFileId = randomUUID();
  const studyId = randomUUID();
  await db.update(reports).set({ collectedAt: "2025-03-01" }).where(eq(reports.id, reportId));
  await db.insert(reports).values({
    id: laterReportId,
    profileId,
    status: "done",
    sourceKind: "pdf",
    collectedAt: "2025-04-12",
  });
  await db.insert(reportFiles).values({
    id: laterFileId,
    reportId: laterReportId,
    storagePath: `${laterReportId}.pdf`,
    mime: "application/pdf",
    size: 1,
  });
  const scan = { kind: "ultrasound" as const, bodyRegion: "Pelvis", pageIndex: 0 };
  await db.insert(studies).values([
    {
      ...scan,
      id: studyId,
      reportId,
      reportFileId,
      impressionText: "Left adnexal mass.",
      resultText: "The mass has resolved.",
    },
    {
      ...scan,
      reportId: laterReportId,
      reportFileId: laterFileId,
      impressionText: "Normal study.",
    },
  ]);
  await db.insert(reportLinks).values({
    earlierReportId: reportId,
    laterReportId,
    kind: "repeat",
    createdBy: "user",
    state: "confirmed",
  });
  const cipher = await cipherFor(ownerUserId);
  const oldTitle = 'Your ultrasound report says: "The mass has resolved."';
  const oldBody = "The mass has resolved.";
  await db.insert(findings).values({
    reportId,
    kind: "study_alert",
    severity: "risk",
    title: cipher.encrypt(oldTitle),
    body: cipher.encrypt(oldBody),
    citedKeys: [],
    citedStudyIds: [studyId],
    rank: 0,
  });
  const detail = await getReportDetail(ownerUserId, reportId);
  const download = await exportMe(ownerUserId);
  const { title, body } = download.findings[0]!;
  expect(title).toBe(detail.settled[0]!.title);
  expect(title).not.toBe(oldTitle);
  expect(body).not.toContain(oldBody);
});
