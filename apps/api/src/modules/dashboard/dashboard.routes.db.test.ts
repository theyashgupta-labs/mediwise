import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { testClient } from "hono/testing";
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { handleError } from "../../common/problem.js";
import { db } from "../../db/client.js";
import * as schema from "../../db/schema.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { trendsRoutes } from "../trends/index.js";
import { dashboardRoutes } from "./dashboard.routes.js";

const userId = randomUUID();
const app = new Hono<AuthEnv>()
  .use(async (c, next) => {
    c.set("userId", userId);
    await next();
  })
  .route("/dashboard", dashboardRoutes)
  .route("/trends", trendsRoutes);
app.onError(handleError);

const fullPanel = [
  "hba1c",
  "ldl",
  "hdl",
  "triglycerides",
  "tsh",
  "vitamin_d",
  "vitamin_b12",
  "hemoglobin",
  "creatinine",
  "alt",
];

async function doneReport(
  profileId: string,
  date: string,
  study: { bodyRegion: string; impressionText: string },
  markerKeys: string[] = [],
) {
  const [report] = await db
    .insert(schema.reports)
    .values({
      profileId,
      sourceKind: "pdf",
      status: "done",
      collectedAt: date,
      labName: "Lakeview Imaging Centre",
      score: markerKeys.length > 0 ? 80 : null,
      coverage: markerKeys.length > 0 ? 100 : null,
    })
    .returning({ id: schema.reports.id });
  const [file] = await db
    .insert(schema.reportFiles)
    .values({ reportId: report!.id, storagePath: "x.pdf", mime: "application/pdf", size: 1 })
    .returning({ id: schema.reportFiles.id });
  const [stored] = await db
    .insert(schema.studies)
    .values({
      reportId: report!.id,
      kind: "ultrasound",
      performedAt: date,
      reportFileId: file!.id,
      pageIndex: 0,
      ...study,
    })
    .returning({ id: schema.studies.id });
  if (markerKeys.length > 0)
    await db.insert(schema.reportMarkers).values(
      markerKeys.map((markerKey) => ({
        reportId: report!.id,
        markerKey,
        rawName: markerKey,
        value: 1,
        status: "optimal" as const,
      })),
    );
  return { reportId: report!.id, studyId: stored!.id };
}

async function savedReport(verdict: string | null) {
  const profileId = randomUUID();
  const reportId = randomUUID();
  await db.insert(schema.profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: "Mira Sample",
    relation: "self",
    ancestry: "unknown",
  });
  await db.insert(schema.reports).values({
    id: reportId,
    profileId,
    sourceKind: "pdf",
    status: "done",
    collectedAt: "2025-03-18",
    verdict,
  });
  const file = { reportId, storagePath: `${reportId}.pdf`, mime: "application/pdf", size: 1 };
  return { profileId, reportId, file };
}

test("Home quotes an X-ray finding when the report has no impression or result", async () => {
  const { profileId, reportId, file } = await savedReport(null);
  const reportFileId = randomUUID();
  const findingsText = "Right pleural effusion.";
  await db.insert(schema.reportFiles).values({
    ...file,
    id: reportFileId,
    pageClasses: ["imaging_report"],
  });
  await db.insert(schema.studies).values({
    reportId,
    reportFileId,
    pageIndex: 0,
    kind: "xray",
    bodyRegion: "Chest",
    findingsText,
    impressionText: null,
    resultText: null,
  });

  const response = await testClient(app).dashboard.$get({ query: { profileId } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const home = await response.json();
  expect(home.attention).toMatchObject([
    { kind: "alert", reportId, title: expect.stringContaining(findingsText) },
  ]);
});

describe.each([
  ["dashboard", "latestUnchecked"],
  ["trends", "unchecked"],
] as const)("%s page warnings", (route, flag) => {
  async function read(profileId: string) {
    const response = await testClient(app)[route].$get({ query: { profileId } });
    expect(response.status).toBe(200);
    return response.json();
  }

  test.each(["raw_image", "other"] as const)(
    "a saved lab report with a clear verdict still warns about a %s page",
    async (pageClass) => {
      const { profileId, reportId, file } = await savedReport(
        "All 1 markers sit in your calibrated ranges. Nothing needs to move first.",
      );
      const reportFileId = randomUUID();
      await db.insert(schema.reportFiles).values({
        ...file,
        id: reportFileId,
        pageClasses: ["lab_panel", pageClass],
      });
      await db.insert(schema.reportMarkers).values({
        reportId,
        reportFileId,
        markerKey: "ferritin",
        rawName: "Ferritin",
        value: 65,
        unit: "ng/mL",
        status: "optimal",
      });
      expect(await read(profileId)).toMatchObject({ [flag]: true });
    },
  );

  test("a fully read X-ray without a checkable marker keeps the warning", async () => {
    const { profileId, reportId, file } = await savedReport(
      "We could not check any marker on this report against a calibrated range.",
    );
    const reportFileId = randomUUID();
    await db.insert(schema.reportFiles).values({
      ...file,
      id: reportFileId,
      pageClasses: ["imaging_report"],
    });
    await db.insert(schema.studies).values({
      reportId,
      reportFileId,
      pageIndex: 0,
      kind: "xray",
      bodyRegion: "Chest",
      impressionText: "The lungs are clear.",
    });
    expect.soft(await read(profileId)).toMatchObject({ [flag]: true });
    await db.insert(schema.reportFiles).values({
      ...file,
      storagePath: `${reportId}/film.pdf`,
      pageIndex: 1,
      pageClasses: ["raw_image"],
    });
    expect(await read(profileId)).toMatchObject({ [flag]: true });
  });

  test.each(["raw_image", "imaging_report"] as const)(
    "a report without a verdict warns when it has a stored %s page",
    async (pageClass) => {
      const { profileId, file } = await savedReport(null);
      await db.insert(schema.reportFiles).values({ ...file, pageClasses: null });
      expect(await read(profileId)).toMatchObject({ [flag]: false });
      await db
        .update(schema.reportFiles)
        .set({ pageClasses: [pageClass] })
        .where(eq(schema.reportFiles.reportId, file.reportId));
      expect(await read(profileId)).toMatchObject({ [flag]: true });
    },
  );

  test("a dropped file warns while confirmed ID files and duplicates do not", async () => {
    const { profileId, reportId, file } = await savedReport(
      "All 1 markers sit in your calibrated ranges. Nothing needs to move first.",
    );
    await db.insert(schema.reportFiles).values([
      { ...file, pageClasses: ["lab_panel"] },
      {
        ...file,
        storagePath: `${reportId}/copy.pdf`,
        pageIndex: 1,
        pageClasses: ["raw_image"],
        skipReason: "duplicate",
      },
      {
        ...file,
        storagePath: `${reportId}/identity.pdf`,
        pageIndex: 2,
        pageClasses: ["identity_document"],
        skipReason: "identity",
      },
    ]);
    expect.soft(await read(profileId)).toMatchObject({ [flag]: false });
    await db.insert(schema.reportFiles).values({
      ...file,
      storagePath: `${reportId}/dropped.pdf`,
      pageIndex: 3,
      pageClasses: null,
      skipReason: "identity",
    });
    expect(await read(profileId)).toMatchObject({ [flag]: true });
  });
});

test.each([
  ["dashboard", "latestUnchecked"],
  ["trends", "unchecked"],
] as const)("%s checks all 61 done reports of this profile only", async (route, flag) => {
  const profileId = randomUUID();
  const otherId = randomUUID();
  await db.insert(schema.profiles).values(
    [profileId, otherId].map((id) => ({
      id,
      ownerUserId: userId,
      name: "Mira Sample",
      relation: "self" as const,
      ancestry: "unknown" as const,
    })),
  );
  const verdict = "We could not check 2 study pages.";
  const report = { profileId, sourceKind: "pdf", status: "done" } as const;
  await db
    .insert(schema.reports)
    .values([
      { ...report, profileId: otherId, verdict },
      { ...report, status: "processing", verdict },
      ...Array.from({ length: 59 }, () => ({ ...report, collectedAt: "2025-01-01" })),
    ]);
  const lead = await doneReport(
    profileId,
    "2025-03-18",
    { bodyRegion: "Abdomen", impressionText: "Normal." },
    fullPanel,
  );
  const read = async () => {
    const res = await testClient(app)[route].$get({ query: { profileId } });
    expect(res.status).toBe(200);
    const page = await res.json();
    if (route === "dashboard") expect(page).toMatchObject({ latest: { id: lead.reportId } });
    expect(JSON.stringify(page)).not.toContain('"verdict"');
    expect(JSON.stringify(page)).not.toContain(verdict);
    return page;
  };
  expect.soft(await read()).toMatchObject({ [flag]: false });
  await db.insert(schema.reports).values({ ...report, collectedAt: "2024-12-31", verdict });
  expect(await read()).toMatchObject({ [flag]: true });
});

test.each([
  "We could not check 1 page.",
  "We could not check any marker on this report against a calibrated range.",
])("Trends flags a report without marker rows when its verdict says %s", async (verdict) => {
  const profileId = randomUUID();
  await db.insert(schema.profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: "Mira Sample",
    relation: "self",
    ancestry: "unknown",
  });
  await db.insert(schema.reports).values({ profileId, sourceKind: "pdf", status: "done", verdict });
  const res = await testClient(app).trends.$get({ query: { profileId } });
  expect(res.status).toBe(200);
  const page = await res.json();
  expect(page).toMatchObject({ unchecked: true });
  expect(JSON.stringify(page)).not.toContain(verdict);
});

test("Home returns the unchecked flag without exposing the stored verdict", async () => {
  const profileId = randomUUID();
  await db.insert(schema.profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: "Mira Sample",
    relation: "self",
    ancestry: "unknown",
  });
  const verdict = "We could not check 2 study pages.";
  await db.insert(schema.reports).values({ profileId, sourceKind: "pdf", status: "done", verdict });
  const res = await testClient(app).dashboard.$get({ query: { profileId } });
  const page = await res.json();
  expect(page).toMatchObject({ latestUnchecked: true });
  expect(JSON.stringify(page)).not.toContain(verdict);
});

test("Home names the newest restored or stored finding with its printed result", async () => {
  const profileId = randomUUID();
  await db.insert(schema.profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: "Mira Sample",
    relation: "self",
    ancestry: "unknown",
  });
  const { reportId } = await doneReport(
    profileId,
    "2025-03-18",
    { bodyRegion: "Abdomen", impressionText: "Normal." },
    fullPanel,
  );
  const name = "Hepatitis B surface antigen";
  await db.insert(schema.reportMarkers).values({
    reportId,
    markerKey: "hbsag",
    rawName: name,
    valueText: "Reactive",
    status: "risk",
  });
  const home = async () => {
    const res = await testClient(app).dashboard.$get({ query: { profileId } });
    return res.json();
  };
  expect.soft(await home()).toMatchObject({
    newestFinding: { reportId, title: `${name} Reactive has risk status` },
  });
  await db.insert(schema.findings).values({
    reportId,
    kind: "risk",
    severity: "risk",
    title: `${name} null has risk status`,
    body: "Review this result.",
    citedKeys: ["hbsag"],
    citedStudyIds: [],
    rank: 0,
  });
  expect(await home()).toMatchObject({
    newestFinding: { reportId, title: `${name} Reactive has risk status` },
  });
});

test("the newest finding and the attention list drop a study alert that a confirmed link to a later report settled", async () => {
  const [profile] = await db
    .insert(schema.profiles)
    .values({ ownerUserId: userId, name: "Asha Testcase", relation: "self", ancestry: "unknown" })
    .returning({ id: schema.profiles.id });
  const earlier = await doneReport(
    profile!.id,
    "2025-03-18",
    { bodyRegion: "Pelvis", impressionText: "A 4.2 x 3.1 cm complex mass in the right adnexa." },
    fullPanel,
  );
  const later = await doneReport(profile!.id, "2025-03-22", {
    bodyRegion: "Abdomen and pelvis",
    impressionText: "No adnexal mass.",
  });
  await db.insert(schema.findings).values({
    reportId: earlier.reportId,
    kind: "study_alert",
    severity: "risk",
    title: "The ultrasound shows a mass in the right adnexa",
    body: "Body.",
    citedKeys: [],
    citedStudyIds: [earlier.studyId],
    rank: 1,
  });
  const home = async () => {
    const res = await testClient(app).dashboard.$get({ query: { profileId: profile!.id } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  const newestFinding = async () => (await home()).newestFinding;
  const alerts = async () =>
    (await home()).attention.flatMap((item) => (item.kind === "alert" ? [item.title] : []));

  expect(await newestFinding()).toEqual({
    reportId: earlier.reportId,
    title: "The ultrasound shows a mass in the right adnexa",
  });
  expect(await alerts()).toEqual(["The ultrasound shows a mass in the right adnexa"]);

  await db.insert(schema.reportLinks).values({
    earlierReportId: earlier.reportId,
    laterReportId: later.reportId,
    kind: "repeat",
    createdBy: "user",
    state: "confirmed",
  });
  expect(await newestFinding()).toBeNull();
  expect(await alerts()).toEqual([]);
});

test("a resolved quote drops out of Home attention, suggestions and the newest finding", async () => {
  const [profile] = await db
    .insert(schema.profiles)
    .values({ ownerUserId: userId, name: "Test Profile", relation: "child", ancestry: "unknown" })
    .returning({ id: schema.profiles.id });
  const profileId = profile!.id;
  const { reportId, studyId } = await doneReport(profileId, "2025-04-12", {
    bodyRegion: "Pelvis",
    impressionText: "The mass has resolved.",
  });
  await db.insert(schema.findings).values({
    reportId,
    kind: "study_alert",
    severity: "risk",
    title: 'Your ultrasound report says: "The mass has resolved."',
    body: "Old body.",
    citedKeys: [],
    citedStudyIds: [studyId],
    rank: 1,
  });
  const res = await testClient(app).dashboard.$get({ query: { profileId } });
  expect(await res.json()).toMatchObject({ newestFinding: null, attention: [], suggestions: [] });
});
