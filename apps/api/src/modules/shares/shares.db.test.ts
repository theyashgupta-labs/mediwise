import {
  assessReport,
  buildFindings,
  derived,
  markers,
  openFindingFallback,
  restoreReportFindings,
} from "@mediwise/engine";
import { createHash, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { db } from "../../db/client.js";
import {
  findings,
  followUps,
  profiles,
  reportFiles,
  reportLinks,
  reportMarkers,
  reports,
  reportShareOpens,
  reportShares,
  studies,
  studyMeasurements,
} from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { buildContext, type Snapshot } from "../assistant/index.js";
import { dashboardRoutes, loadAttentionInput } from "../dashboard/index.js";
import { findVisit, listFindings } from "../findings/index.js";
import { ensureSelfProfile, getOwnedProfile, profilesRoutes } from "../profiles/index.js";
import { getReportDetail, reportsRoutes } from "../reports/index.js";
import { listEarlierValues } from "../trends/index.js";
import { sharedExportRoutes, sharesRoutes } from "./shares.routes.js";
import { createShare, endShare, getSharedExport, listShares } from "./shares.service.js";

vi.mock("../../lib/supabase.js", () => ({
  supabase: {
    auth: {
      admin: {
        getUserById: async () => ({ data: { user: { email: "owner@example.com" } }, error: null }),
      },
    },
  },
}));

const appWithoutSession = new Hono().route("/share", sharedExportRoutes);
appWithoutSession.onError(handleError);

async function insertProfile(userId: string, name: string, isSelf = false) {
  const cipher = await cipherFor(userId);
  const [profile] = await db
    .insert(profiles)
    .values({
      ownerUserId: userId,
      name: cipher.encrypt(name),
      relation: "self",
      isSelf,
      ancestry: "unknown",
    })
    .returning({ id: profiles.id });
  return profile!.id;
}

async function doneReport(userId: string, name: string, markerName: string, isSelf = false) {
  const profileId = await insertProfile(userId, name, isSelf);
  const cipher = await cipherFor(userId);
  const [report] = await db
    .insert(reports)
    .values({
      profileId,
      sourceKind: "pdf",
      status: "done",
      collectedAt: "2025-03-01",
      title: cipher.encrypt(`${markerName} title`),
      note: cipher.encrypt(`${markerName} note`),
      doctorQuestions: cipher.encryptJson([`${markerName} question?`]),
    })
    .returning({ id: reports.id });
  await db
    .insert(reportMarkers)
    .values({ reportId: report!.id, rawName: markerName, value: 12.5, unit: "mg/L" });
  return { profileId, reportId: report!.id };
}

test("an anonymous request with an open token reads the shared report only", async () => {
  const owner = randomUUID();
  const shared = await doneReport(owner, "Asha Testcase", "Shared marker", true);
  const otherProfile = await doneReport(owner, "Ravi Testcase", "Other profile marker");
  const stranger = randomUUID();
  const strangerReport = await doneReport(stranger, "Mira Testcase", "Stranger marker");
  const { token } = await createShare(owner, shared.reportId, 7);

  const response = await appWithoutSession.request(`/share/${token}`);

  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain("Shared marker");
  expect(JSON.parse(body).person).toEqual({ firstName: "Asha", age: null });
  expect(JSON.parse(body).report).toMatchObject({
    header: { title: "Shared marker title" },
    note: "Shared marker note",
    doctorQuestions: [],
  });
  expect(body).not.toContain("Shared marker question?");
  expect(body).not.toContain("v1:");
  for (const hidden of [
    "Testcase",
    owner,
    shared.profileId,
    shared.reportId,
    otherProfile.reportId,
    "Other profile marker",
    stranger,
    strangerReport.reportId,
    "Stranger marker",
    token,
    createHash("sha256").update(token).digest("hex"),
  ]) {
    expect(body).not.toContain(hidden);
  }
});

test("a wrong or ended token reads nothing", async () => {
  const owner = randomUUID();
  const { reportId } = await doneReport(owner, "Asha Testcase", "Shared marker");
  const share = await createShare(owner, reportId, 7);
  await endShare(owner, reportId, share.id);

  for (const token of [share.token, randomUUID()]) {
    const response = await appWithoutSession.request(`/share/${token}`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("Shared marker");
  }
});

function signedIn(userId: string) {
  return new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", userId);
      await next();
    })
    .route("/reports", sharesRoutes)
    .route("/profiles", profilesRoutes)
    .route("/dashboard", dashboardRoutes)
    .onError(handleError);
}

async function activeLink() {
  const owner = randomUUID();
  const { reportId } = await doneReport(owner, "Mira Sample", "Iron");
  const share = await createShare(owner, reportId, 7);
  return { owner, reportId, ...share };
}

const open = (token: string) => appWithoutSession.request(`/share/${token}`);
const opens = (id: string) => db.$count(reportShareOpens, eq(reportShareOpens.shareId, id));
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

test("a share shows age once the owner enters the birth date", async () => {
  const owner = randomUUID();
  const { profileId, reportId } = await doneReport(owner, "Mira Sample", "Iron");
  const cipher = await cipherFor(owner);
  const dateOfBirth = "1990-01-01";
  await db
    .update(profiles)
    .set({ dateOfBirth: cipher.encrypt(dateOfBirth), dateOfBirthApproximate: true })
    .where(eq(profiles.id, profileId));
  const { token } = await createShare(owner, reportId, 7);
  expect(await (await open(token)).json()).toMatchObject({ person: { age: null } });

  const update = await signedIn(owner).request(`/profiles/${profileId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dateOfBirth }),
  });
  expect(update.status).toBe(200);
  const age = new Date().getUTCFullYear() - 1990;
  expect(await (await open(token)).json()).toMatchObject({ person: { age } });
});

test("an anonymous link hides earlier and later visits on the same profile", async () => {
  const owner = randomUUID();
  const profileId = await insertProfile(owner, "Mira Sample");
  const cipher = await cipherFor(owner);
  const markerKey = "ldl_cholesterol";

  async function visit(date: string, labName: string, value: number, impression: string) {
    const reportId = randomUUID();
    const reportFileId = randomUUID();
    const studyId = randomUUID();
    await db.insert(reports).values({
      id: reportId,
      profileId,
      sourceKind: "pdf",
      status: "done",
      collectedAt: date,
      labName,
    });
    await db.insert(reportFiles).values({
      id: reportFileId,
      reportId,
      storagePath: `${owner}/${reportId}/scan.pdf`,
      mime: "application/pdf",
      size: 1024,
      labName,
    });
    await db.insert(reportMarkers).values({
      reportId,
      reportFileId,
      markerKey,
      rawName: "LDL cholesterol",
      value,
      unit: "mg/dL",
      status: "risk",
    });
    await db.insert(studies).values({
      id: studyId,
      reportId,
      reportFileId,
      pageIndex: 0,
      kind: "ultrasound",
      bodyRegion: "Pelvis",
      impressionText: impression,
    });
    return { reportId, studyId, date, labName, value, impression };
  }

  const older = await visit("2024-11-17", "Amberfin Lab", 193.47, "Bladder partly filled.");
  const shared = await visit(
    "2025-03-04",
    "Bluefern Lab",
    237.69,
    "A 4.2 x 3.1 cm complex mass in the right adnexa.",
  );
  const prior = `${older.value} mg/dL at ${older.labName} on ${older.date}`;
  const title = "LDL rose since the previous visit";
  const comparison = `Your LDL rose from ${prior} to ${shared.value} mg/dL.`;
  const question = `Why did my LDL rise from ${prior}?`;
  await db
    .update(reports)
    .set({ doctorQuestions: cipher.encryptJson([question]) })
    .where(eq(reports.id, shared.reportId));
  await db.insert(findings).values([
    {
      reportId: shared.reportId,
      kind: "change",
      severity: "risk",
      title: cipher.encrypt(title),
      body: cipher.encrypt(comparison),
      citedKeys: [markerKey],
      citedStudyIds: [],
      rank: 0,
    },
    {
      reportId: shared.reportId,
      kind: "study_alert",
      severity: "risk",
      title: cipher.encrypt(`Your ultrasound report says: "${shared.impression}"`),
      body: cipher.encrypt("Ask your doctor about this line of the report."),
      citedKeys: [],
      citedStudyIds: [shared.studyId],
      rank: 1,
    },
  ]);
  const { token } = await createShare(owner, shared.reportId, 7);
  const newer = await visit("2025-03-21", "Quartzwing Lab", 219.83, "No adnexal mass is seen.");
  await db.insert(reportLinks).values({
    earlierReportId: shared.reportId,
    laterReportId: newer.reportId,
    kind: "repeat",
    createdBy: "user",
    state: "confirmed",
  });

  expect(await listEarlierValues(owner, shared.reportId)).toMatchObject([
    { reportId: older.reportId, markerKey, value: older.value, labName: older.labName },
  ]);
  const detail = await getReportDetail(owner, shared.reportId);
  expect(detail.doctorQuestions).toContain(question);
  expect(detail.findings).toMatchObject([
    {
      body: comparison,
      sequence: { state: "confirmed", later: { reportId: newer.reportId, date: newer.date } },
    },
  ]);
  expect(detail.settled).toMatchObject([
    { later: { reportId: newer.reportId, labName: newer.labName, text: newer.impression } },
  ]);

  const response = await open(token);
  expect(response.status).toBe(200);
  const body = await response.text();
  const data = JSON.parse(body);
  expect.soft(data).not.toHaveProperty("earlier");
  expect.soft(data.report.settled).toEqual([]);
  for (const finding of data.report.findings) {
    expect.soft(finding.sequence).toBeNull();
  }
  const hindi = await appWithoutSession.request(`/share/${token}`, {
    headers: { "Accept-Language": "hi" },
  });
  expect(hindi.status).toBe(200);
  const hindiBody = await hindi.text();
  expect(hindiBody).toContain(String(shared.value));
  for (const hidden of [
    ...Object.values(older),
    ...Object.values(newer),
    "17 Nov 2024",
    "Nov 2024",
    "21 Mar 2025",
    title,
    comparison,
    question,
  ]) {
    expect.soft(body).not.toContain(String(hidden));
    expect.soft(hindiBody).not.toContain(String(hidden));
  }
  expect(body).toContain(String(shared.value));
  expect(body).toContain(shared.impression);
  expect
    .soft(data.report.doctorQuestions)
    .toContainEqual(expect.stringContaining(String(shared.value)));
  expect(data.report.findings).toContainEqual(
    expect.objectContaining({ kind: "risk", citedKeys: [markerKey] }),
  );
  expect(data.report.findings).toContainEqual(
    expect.objectContaining({ kind: "study_alert", citedStudyIds: [shared.studyId] }),
  );
});

function panel(values: Record<string, number>, status: "risk" | "optimal") {
  return Object.entries(values).map(([markerKey, value]) => {
    const { name, unit } = [...markers, ...derived].find((entry) => entry.key === markerKey)!;
    return { markerKey, rawName: name, value, unit, status };
  });
}

const reactive = {
  markerKey: "hbsag",
  rawName: "Hepatitis B surface antigen",
  valueText: "Reactive",
  status: "risk" as const,
};

async function sharePanel(
  rows: Omit<typeof reportMarkers.$inferInsert, "reportId">[],
  impressionText?: string,
  ecg = false,
) {
  const owner = randomUUID();
  const profileId = await insertProfile(owner, "Mira Sample");
  const reportId = randomUUID();
  const reportFileId = randomUUID();
  const studyId = randomUUID();
  await db.insert(reports).values({
    id: reportId,
    profileId,
    sourceKind: "pdf",
    status: "done",
    collectedAt: "2025-03-04",
  });
  await db.insert(reportFiles).values({
    id: reportFileId,
    reportId,
    storagePath: `${owner}/${reportId}/panel.pdf`,
    mime: "application/pdf",
    size: 1024,
  });
  if (rows.length) {
    await db.insert(reportMarkers).values(rows.map((row) => ({ ...row, reportId, reportFileId })));
  }
  if (impressionText || ecg) {
    await db.insert(studies).values({
      id: studyId,
      reportId,
      reportFileId,
      pageIndex: 0,
      kind: ecg ? "ecg" : "ultrasound",
      bodyRegion: ecg ? null : "Abdomen",
      impressionText,
    });
    if (ecg) {
      await db.insert(studyMeasurements).values({
        studyId,
        key: "heart_rate",
        value: 125,
        unit: "bpm",
        status: "risk",
      });
    }
  }
  const { token } = await createShare(owner, reportId, 7);
  const response = await open(token);
  expect(response.status).toBe(200);
  const { report } = (await response.json()) as Awaited<ReturnType<typeof getSharedExport>>;
  return { report, reportId, studyId, owner, token, profileId, reportFileId };
}

test("a share keeps the reactive finding and omits private follow-ups", async () => {
  const { reportId, token } = await sharePanel([reactive]);
  const row = {
    reportId,
    kind: "retest" as const,
    markerKey: "hbsag",
    title: "Previous private title",
    nextAction: "Previous private step",
  };
  await db.insert(followUps).values([
    {
      ...row,
      rank: 1,
      why: "HBsAg is reactive. This result can mean that the hepatitis B virus is in your blood now.",
    },
    { ...row, rank: 2, why: "Previous private reason" },
  ]);
  for (const language of ["fr", "hi-IN"]) {
    const response = await appWithoutSession.request(`/share/${token}`, {
      headers: { "Accept-Language": language },
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toContain("Previous private");
    const { report } = JSON.parse(body) as Awaited<ReturnType<typeof getSharedExport>>;
    expect(report).not.toHaveProperty("followUps");
    const risk = report.findings.find((finding) => finding.kind === "risk");
    expect(risk?.title).toContain("Hepatitis B surface antigen Reactive");
    expect(risk?.title).toContain(language === "hi-IN" ? "जोखिम" : "risk");
  }
});

test("a Hindi share describes a risk in Hindi when the owner has a detailed translation", async () => {
  const rows = panel({ ldl_cholesterol: 201 }, "risk");
  const { owner, token, reportId, report } = await sharePanel(rows);
  const title = "LDL cholesterol 201 mg/dL has risk status";
  const body = "Your LDL cholesterol is 201 mg/dL.";
  const cipher = await cipherFor(owner);
  await db.insert(findings).values({
    reportId,
    kind: "risk",
    severity: "risk",
    title: cipher.encrypt(title),
    body: cipher.encrypt(body),
    citedKeys: ["ldl_cholesterol"],
    citedStudyIds: [],
    rank: 0,
  });
  const translations = {
    hi: {
      status: "done",
      text: {
        [title]: "LDL cholesterol 201 mg/dL जोखिम स्थिति में है",
        [body]: "आपका LDL cholesterol 201 mg/dL है।",
      },
    },
  };
  await db
    .update(reports)
    .set({ translations: cipher.encryptJson(translations) })
    .where(eq(reports.id, reportId));
  expect(report.findings).toMatchObject([{ kind: "risk", title, body: openFindingFallback }]);
  const response = await appWithoutSession.request(`/share/${token}`, {
    headers: { "Accept-Language": "hi" },
  });
  expect(response.status).toBe(200);
  const data = (await response.json()) as Awaited<ReturnType<typeof getSharedExport>>;
  expect(data.report.findings).toMatchObject([
    {
      kind: "risk",
      citedKeys: ["ldl_cholesterol"],
      title: expect.stringMatching(/201 mg\/dL.*जोखिम/),
      body: expect.stringMatching(/\p{Script=Devanagari}/u),
    },
  ]);
  expect(data.report.findings[0]?.body).not.toContain(openFindingFallback);
  expect(data.report.findings[0]?.body).not.toContain(translations.hi.text[body]);
});

test("the owner and the share both flag a systolic blood pressure risk on a first report", async () => {
  const { owner, reportId, report } = await sharePanel(panel({ systolic_bp: 164 }, "risk"));
  const { visit, patterns } = (await findVisit(reportId))!;
  const cipher = await cipherFor(owner);
  for (const draft of buildFindings(visit, [], patterns).findings) {
    await db.insert(findings).values({
      reportId,
      kind: draft.kind,
      severity: draft.severity,
      title: cipher.encrypt(draft.title),
      body: cipher.encrypt(draft.fallback ?? openFindingFallback),
      citedKeys: draft.citedKeys,
      citedStudyIds: draft.citedStudyIds,
      rank: draft.rank,
    });
  }
  const detail = await getReportDetail(owner, reportId);
  expect(detail.categories.flatMap(({ markers }) => markers)).toContainEqual(
    expect.objectContaining({ markerKey: "systolic_bp", value: 164, status: "risk" }),
  );
  const risk = expect.objectContaining({
    kind: "risk",
    severity: "risk",
    citedKeys: ["systolic_bp"],
  });
  expect(report.findings).toContainEqual(risk);
  expect(detail.findings).toContainEqual(risk);
});

test("the owner keeps a stored lab risk and sees the vital risk exactly once", async () => {
  const rows = panel({ systolic_bp: 164, ldl_cholesterol: 201 }, "risk");
  const { owner, reportId } = await sharePanel(rows);
  const cipher = await cipherFor(owner);
  const body = "Your LDL cholesterol is 201 mg/dL.";
  await db.insert(findings).values({
    reportId,
    kind: "risk",
    severity: "risk",
    title: cipher.encrypt("LDL cholesterol 201 mg/dL has risk status"),
    body: cipher.encrypt(body),
    citedKeys: ["ldl_cholesterol"],
    citedStudyIds: [],
    rank: 0,
  });
  const detail = await getReportDetail(owner, reportId);
  expect(detail.findings).toMatchObject([
    { kind: "risk", citedKeys: ["ldl_cholesterol"], body },
    { kind: "risk", severity: "risk", citedKeys: ["systolic_bp"] },
  ]);
  expect(await db.$count(findings, eq(findings.reportId, reportId))).toBe(1);

  const repeatId = randomUUID();
  await db.insert(reports).values({
    id: repeatId,
    profileId: detail.profileId,
    sourceKind: "pdf",
    status: "done",
    collectedAt: "2025-03-05",
  });
  await db.insert(reportMarkers).values({
    reportId: repeatId,
    markerKey: "systolic_bp",
    rawName: "Systolic blood pressure",
    value: 115,
    unit: "mmHg",
    status: "optimal",
  });
  const repeated = await getReportDetail(owner, reportId);
  expect(repeated.settled).toMatchObject([{ kind: "risk", later: { reportId: repeatId } }]);
  expect(repeated.findings).toMatchObject([{ citedKeys: ["ldl_cholesterol"], body }]);
});

test("the owner and share show the printed result for a stored text risk", async () => {
  const { owner, reportId, token } = await sharePanel([reactive]);
  const cipher = await cipherFor(owner);
  const name = reactive.rawName;
  const title = `${name} null has risk status`;
  await db.insert(findings).values({
    reportId,
    kind: "risk",
    severity: "risk",
    title: cipher.encrypt(title),
    body: cipher.encrypt(openFindingFallback),
    citedKeys: [reactive.markerKey],
    citedStudyIds: [],
    rank: 0,
  });
  await db
    .update(reports)
    .set({
      doctorQuestions: cipher.encryptJson([
        `My ${name} is  text. Should we retest or investigate?`,
      ]),
    })
    .where(eq(reports.id, reportId));
  const detail = await getReportDetail(owner, reportId);
  const response = await open(token);
  expect(response.status).toBe(200);
  const data = (await response.json()) as Awaited<ReturnType<typeof getSharedExport>>;
  for (const view of [detail, data.report]) {
    expect(view.findings).toMatchObject([
      { kind: "risk", severity: "risk", title: `${name} Reactive has risk status` },
    ]);
    const question = `My ${name} is Reactive. Should we retest or investigate?`;
    expect(view.doctorQuestions).toContain(question);
  }
});

const optimal = panel({ hemoglobin: 14, creatinine: 0.8, tsh: 1.6 }, "optimal");
const scanLine = "A 3.2 cm mass in the right kidney.";

const labRisks = panel(
  {
    hemoglobin: 8.1,
    hs_crp: 12.3,
    ferritin: 6,
    creatinine: 2.4,
    hdl_cholesterol: 25,
    ldl_cholesterol: 201,
    apolipoprotein_b: 165,
    lipoprotein_a: 82,
    insulin_fasting: 38,
    tsh: 14.6,
    vitamin_d: 9,
    vitamin_b12: 115,
  },
  "risk",
);
const pressure = panel({ systolic_bp: 164 }, "risk");

test.each([
  { name: "twelve lab risks and an ECG risk", rows: labRisks, study: "ecg" },
  { name: "a vital risk", rows: pressure, study: undefined },
  { name: "a text risk", rows: [reactive], study: undefined },
  { name: "a study risk alone", rows: [], study: "ecg" },
  { name: "a study alert and a vital risk", rows: pressure, study: "alert" },
])("the share and the owner page flag the same risks for $name", async ({ rows, study }) => {
  const { report, reportId, studyId, owner } = await sharePanel(
    rows,
    study === "alert" ? scanLine : undefined,
    study === "ecg",
  );
  expect(await db.$count(findings, eq(findings.reportId, reportId))).toBe(0);
  const detail = await getReportDetail(owner, reportId);
  const expected = rows.map(({ markerKey }) => markerKey);
  if (study === "ecg") expected.push(`${studyId}:Heart rate on the ECG 125 bpm has risk status`);
  if (study === "alert") expected.push(`${studyId}:alert`);
  const risksOf = (view: typeof report | typeof detail) =>
    view.findings
      .filter(({ severity }) => severity === "risk")
      .flatMap(({ kind, citedKeys, citedStudyIds, title }) =>
        kind === "study" || kind === "study_alert"
          ? [`${citedStudyIds[0]}:${kind === "study" ? title : "alert"}`]
          : citedKeys,
      )
      .sort();
  expect(risksOf(report)).toEqual(risksOf(detail));
  expect(risksOf(report)).toEqual(expected.sort());
  for (const view of [report, detail]) {
    if (study === "alert") expect(view.findings[0]?.kind).toBe("study_alert");
    if (!rows.length) expect(view.doctorQuestions).toEqual([]);
  }
});

test.each([
  { kind: "risk", rows: panel({ systolic_bp: 164 }, "risk"), printed: "164 mmHg" },
  { kind: "risk", rows: [reactive], printed: "Hepatitis B surface antigen Reactive" },
  { kind: "good_news", rows: optimal, printed: "3" },
  { kind: "study_alert", rows: optimal, impression: scanLine, printed: scanLine },
  { kind: "study", rows: optimal, impression: "Normal.", printed: "Liver length 18 cm" },
  { kind: "link", rows: optimal, impression: "Kidney stone.", printed: "पथरी" },
  {
    kind: "link",
    rows: panel({ hba1c: 8.7 }, "risk"),
    impression: "Grade 1 fatty liver.",
    printed: "फ़ैटी लिवर",
  },
])("a Hindi share localizes $kind with $printed before translation", async (item) => {
  const impression = "impression" in item ? item.impression : undefined;
  const { token, studyId } = await sharePanel(item.rows, impression);
  if (item.kind === "study") {
    await db.insert(studyMeasurements).values([
      { studyId, key: "liver_length", value: 18, unit: "cm", status: "watch" },
      { studyId, key: "right_kidney_length", valueText: "42 x 21", unit: "mm", status: "risk" },
    ]);
  }
  const response = await appWithoutSession.request(`/share/${token}`, {
    headers: { "Accept-Language": "hi" },
  });
  expect(response.status).toBe(200);
  const { report } = (await response.json()) as Awaited<ReturnType<typeof getSharedExport>>;
  expect(report.findings).toContainEqual(
    expect.objectContaining({ kind: item.kind, title: expect.stringContaining(item.printed) }),
  );
  if (item.kind === "study") {
    expect(report.findings).toContainEqual(
      expect.objectContaining({ title: expect.stringContaining("42 x 21 mm जोखिम") }),
    );
  }
  for (const { kind, title, body } of report.findings) {
    expect(title).toMatch(/\p{Script=Devanagari}/u);
    if (kind === "good_news") expect(body).toBe("");
    else expect(body).toMatch(/\p{Script=Devanagari}/u);
    expect(body).not.toMatch(/This report|Ask your doctor|scan report/);
  }
  if (item.kind === "risk") {
    const value = item.rows[0]?.markerKey === "hbsag" ? "Reactive" : "164 mmHg";
    expect(report.doctorQuestions).toContainEqual(expect.stringContaining(value));
  }
  if (item.kind === "study_alert") {
    expect(report.doctorQuestions).toContainEqual(expect.stringContaining(scanLine));
  }
  if (["risk", "study_alert", "link"].includes(item.kind)) {
    expect(report.doctorQuestions.length).toBeGreaterThan(0);
  }
  for (const question of report.doctorQuestions) {
    expect(question).toMatch(/\p{Script=Devanagari}/u);
    expect(question).not.toMatch(/Should we|What does|My scan/);
  }
});

const risks = panel(
  { systolic_bp: 164, diastolic_bp: 102, pulse: 121, bmi: 34.2, hba1c: 8.7, ldl_cholesterol: 201 },
  "risk",
);

const cappedQuestionRows = risks.filter(({ markerKey }) =>
  ["systolic_bp", "diastolic_bp", "pulse", "bmi", "hba1c"].includes(markerKey),
);

test.each([
  {
    name: "alongside good news",
    riskRows: risks,
    questionRows: cappedQuestionRows,
    optimalRows: optimal,
  },
  {
    name: "beyond twelve findings",
    riskRows: [
      ...risks,
      ...panel(
        {
          hemoglobin: 8.1,
          hs_crp: 12.3,
          ferritin: 6,
          creatinine: 2.4,
          hdl_cholesterol: 25,
          apolipoprotein_b: 165,
          lipoprotein_a: 82,
          insulin_fasting: 38,
          tsh: 14.6,
          vitamin_d: 9,
          vitamin_b12: 115,
        },
        "risk",
      ),
    ],
    questionRows: cappedQuestionRows,
    optimalRows: [],
  },
])(
  "a share keeps every risk and study question $name",
  async ({ riskRows, questionRows, optimalRows }) => {
    const alert = "A 3.2 cm mass in the right kidney.";
    const { report, reportId, studyId } = await sharePanel(
      [...riskRows, ...optimalRows],
      `Grade 1 fatty liver. ${alert}`,
    );
    const { findings, doctorQuestions } = report;
    const { visit, patterns } = (await findVisit(reportId))!;
    const firstUploadQuestions = buildFindings(visit, [], patterns).doctorQuestions;
    expect
      .soft(doctorQuestions.slice(0, firstUploadQuestions.length))
      .toEqual(firstUploadQuestions);
    expect.soft(new Set(doctorQuestions).size).toBe(doctorQuestions.length);
    expect
      .soft(findings)
      .toContainEqual(expect.objectContaining({ kind: "study_alert", citedStudyIds: [studyId] }));
    expect
      .soft(doctorQuestions)
      .toContain(`My ultrasound report says: "${alert}" What does this line mean for me?`);
    for (const { markerKey } of riskRows) {
      expect
        .soft(findings)
        .toContainEqual(
          expect.objectContaining({ kind: "risk", severity: "risk", citedKeys: [markerKey] }),
        );
    }
    for (const { rawName, value, unit } of questionRows) {
      expect
        .soft(doctorQuestions)
        .toContain(`My ${rawName} is ${value} ${unit}. Should we retest or investigate?`);
    }
    if (optimalRows.length) {
      expect
        .soft(findings)
        .toContainEqual(
          expect.objectContaining({ kind: "link", citedKeys: ["hba1c"], citedStudyIds: [studyId] }),
        );
      expect.soft(findings).toContainEqual(expect.objectContaining({ kind: "good_news" }));
    }
    const riskFindings = findings.filter((finding) => finding.severity === "risk");
    expect(findings.slice(0, riskFindings.length)).toEqual(riskFindings);
  },
);

const clearVerdict = "All 3 markers sit in your calibrated ranges. Nothing needs to move first.";

test.each([
  { name: "one unread page", pages: ["lab_panel", "other"], verdict: clearVerdict },
  {
    name: "several unread pages",
    pages: ["lab_panel", "other", "raw_image"],
    verdict: clearVerdict,
  },
  {
    name: "an uncited lab page",
    pages: ["lab_panel", "lab_panel"],
    verdict: "We could not check 1 page.",
  },
] as const)("the doctor and share exports flag $name", async ({ pages, verdict }) => {
  const { owner, reportId, reportFileId, token } = await sharePanel(optimal);
  await db.update(reports).set({ verdict }).where(eq(reports.id, reportId));
  await db
    .update(reportFiles)
    .set({ pageClasses: [...pages] })
    .where(eq(reportFiles.id, reportFileId));

  const detail = await getReportDetail(owner, reportId);
  const shared = await getSharedExport(token);
  expect.soft(detail).toMatchObject({ unchecked: true });
  expect.soft(shared.report).toMatchObject({ unchecked: true });

  await db.update(reports).set({ verdict: clearVerdict }).where(eq(reports.id, reportId));
  await db
    .update(reportFiles)
    .set({ pageClasses: ["lab_panel"] })
    .where(eq(reportFiles.id, reportFileId));
  expect(await getReportDetail(owner, reportId)).not.toHaveProperty("unchecked");
  expect((await getSharedExport(token)).report).not.toHaveProperty("unchecked");
});

test("both exports flag a saved study with page classes and no verdict", async () => {
  const { owner, reportId, reportFileId, token } = await sharePanel([], "Normal.");
  await db
    .update(reportFiles)
    .set({ pageClasses: ["imaging_report"] })
    .where(eq(reportFiles.id, reportFileId));

  const detail = await getReportDetail(owner, reportId);
  expect(detail.verdict).toBeNull();
  expect.soft(detail).toMatchObject({ unchecked: true });
  expect((await getSharedExport(token)).report).toMatchObject({ unchecked: true });
});

test("good news on a healthy shared report has an empty body", async () => {
  const { report } = await sharePanel(optimal);
  expect(report.findings).toContainEqual(expect.objectContaining({ kind: "good_news", body: "" }));
});

test("each share stores only the hash of its distinct 32 byte token", async () => {
  const first = await activeLink();
  const second = await createShare(first.owner, first.reportId, 7);
  expect(first.token).not.toBe(second.token);
  const rows = await db
    .select()
    .from(reportShares)
    .where(eq(reportShares.reportId, first.reportId));
  expect(rows).toHaveLength(2);
  for (const { id, token } of [first, second]) {
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(rows.find((row) => row.id === id)?.tokenHash).toBe(digest(token));
    expect(JSON.stringify(rows)).not.toContain(token);
  }
});

test("anonymous shares hide the stored email prefix and preserve a chosen self name", async () => {
  for (const [name, firstName] of [
    [undefined, ""],
    ["Mira Sample", "Mira"],
  ] as const) {
    const owner = randomUUID();
    await ensureSelfProfile(owner, "owner@example.com", name);
    await ensureSelfProfile(owner, "owner@example.com", "Replacement");
    const rows = await db.select().from(profiles).where(eq(profiles.ownerUserId, owner));
    expect(rows).toHaveLength(1);
    const profileId = rows[0]!.id;
    expect((await getOwnedProfile(owner, profileId)).name).toBe(name ?? "owner");
    const reportId = randomUUID();
    await db.insert(reports).values({ id: reportId, profileId, sourceKind: "pdf", status: "done" });
    const { token } = await createShare(owner, reportId, 7);
    const response = await open(token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ person: { firstName } });
  }
});

test("anonymous opens count only against the link used", async () => {
  const link = await activeLink();
  const other = await createShare(link.owner, link.reportId, 7);
  for (const token of [link.token, other.token, link.token]) {
    const response = await open(token);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ report: { note: "Iron note" } });
  }
  expect(await opens(link.id)).toBe(2);
  expect(await opens(other.id)).toBe(1);
  const links = await listShares(link.owner, link.reportId);
  expect(links).toHaveLength(2);
  expect(links).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: link.id, openCount: 2 }),
      expect.objectContaining({ id: other.id, openCount: 1 }),
    ]),
  );
});

test("expired links return 404 and leave the open list", async () => {
  const link = await activeLink();
  expect((await open(link.token)).status).toBe(200);
  await db
    .update(reportShares)
    .set({ expiresAt: sql`now() - interval '1 minute'` })
    .where(eq(reportShares.id, link.id));
  expect((await open(link.token)).status).toBe(404);
  expect(await listShares(link.owner, link.reportId)).toEqual([]);
  expect(await opens(link.id)).toBe(1);
});

test("revoked links return 404 and leave the open list", async () => {
  const link = await activeLink();
  const revoke = () =>
    signedIn(link.owner).request(`/reports/${link.reportId}/share/${link.id}`, {
      method: "DELETE",
    });
  expect((await open(link.token)).status).toBe(200);
  expect((await revoke()).status).toBe(204);
  const [row] = await db.select().from(reportShares).where(eq(reportShares.id, link.id));
  expect(row?.endedAt).toBeInstanceOf(Date);
  expect((await open(link.token)).status).toBe(404);
  expect(await listShares(link.owner, link.reportId)).toEqual([]);
  expect((await revoke()).status).toBe(404);
  expect(await opens(link.id)).toBe(1);
});

async function expectMissing(token: string) {
  const response = await open(token);
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({
    type: "about:blank",
    title: "This link has ended",
    status: 404,
  });
}

test("encoded punctuation cannot open a link even with a matching stored hash", async () => {
  const link = await activeLink();
  const malformed = `a+${link.token.slice(0, 8)}`;
  const id = randomUUID();
  await db.insert(reportShares).values({
    id,
    reportId: link.reportId,
    ownerUserId: link.owner,
    tokenHash: digest(malformed),
    expiresAt: link.expiresAt,
  });
  await expectMissing(encodeURIComponent(malformed));
  expect(await opens(id)).toBe(0);
  expect(await opens(link.id)).toBe(0);
  expect((await open(link.token)).status).toBe(200);
});

test("an unknown well formed token cannot open an active share", async () => {
  const link = await activeLink();
  await expectMissing((link.token.startsWith("a") ? "b" : "a") + link.token.slice(1));
  expect(await opens(link.id)).toBe(0);
  expect((await open(link.token)).status).toBe(200);
});

test("a stranger cannot list create or revoke report links", async () => {
  const link = await activeLink();
  await db
    .update(reports)
    .set({ title: null, note: null, doctorQuestions: null })
    .where(eq(reports.id, link.reportId));
  const app = signedIn(randomUUID());
  const path = `/reports/${link.reportId}/share`;
  expect.soft((await app.request(path)).status).toBe(404);
  const created = await app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  expect.soft(created.status).toBe(404);
  expect((await app.request(`${path}/${link.id}`, { method: "DELETE" })).status).toBe(404);
  const rows = await db.select().from(reportShares).where(eq(reportShares.reportId, link.reportId));
  expect(rows).toMatchObject([{ id: link.id, ownerUserId: link.owner, endedAt: null }]);
  expect((await open(link.token)).status).toBe(200);
});

async function addVisit(snapshot: Snapshot, reportId: string) {
  const { visit, createdAt } = (await findVisit(reportId))!;
  snapshot.reports.push({
    id: reportId,
    date: visit.date,
    createdAt,
    labName: visit.labName,
    score: null,
    tier: null,
    coverage: null,
    verdict: null,
    patterns: null,
    episodeId: null,
  });
  for (const marker of visit.markers) {
    snapshot.markers.push({
      ...marker,
      reportId,
      rawName: marker.markerKey,
      labRangeLow: null,
      labRangeHigh: null,
    });
  }
  for (const study of visit.studies) {
    snapshot.studies.push({
      ...study,
      reportId,
      pageIndex: 0,
      performedAt: study.performedAt ?? null,
      labName: study.labName ?? null,
      findingsText: study.findings ?? null,
      result: study.result ?? null,
      measurements: study.measurements.map((row) => ({
        ...row,
        valueText: row.valueText ?? null,
        printedRange: null,
      })),
    });
  }
}

const resolvedLine = "The mass has resolved.";
const qualifiedLine = "The mass has resolved only partially.";
const scanTitle = (line: string) => `Your ultrasound report says: "${line}"`;
const printedTitle = `${reactive.rawName} Reactive has risk status`;
const pressureTitle = "Systolic blood pressure 164 mmHg has risk status";

type RiskCase = {
  name: string;
  rows: Parameters<typeof sharePanel>[0];
  impression?: string;
  saved?: "marker" | "measurement" | "resolved" | "partial" | "settled";
  expected: string[];
};

const riskCases: RiskCase[] = [
  {
    name: "no saved findings",
    rows: pressure,
    impression: scanLine,
    expected: [scanTitle(scanLine), pressureTitle],
  },
  {
    name: "an old null marker title",
    rows: [reactive],
    saved: "marker",
    expected: [printedTitle],
  },
  {
    name: "an old null measurement title",
    rows: [],
    impression: "Normal.",
    saved: "measurement",
    expected: ["Liver length 17 x 11 cm has risk status"],
  },
  {
    name: "a resolved alert with a second finding",
    rows: [],
    impression: `${resolvedLine}\n${scanLine}`,
    saved: "resolved",
    expected: [scanTitle(scanLine)],
  },
  {
    name: "a resolved alert alone",
    rows: [],
    impression: resolvedLine,
    saved: "resolved",
    expected: [],
  },
  {
    name: "a partial resolution and a missing risk",
    rows: [reactive],
    impression: qualifiedLine,
    saved: "partial",
    expected: [scanTitle(qualifiedLine), printedTitle],
  },
  {
    name: "a settled risk and a new risk on a linked report",
    rows: [reactive],
    saved: "settled",
    expected: [printedTitle],
  },
];

function emptySnapshot(): Snapshot {
  return {
    person: { ageYears: null, sex: null, ancestry: "unknown" },
    reports: [],
    markers: [],
    studies: [],
    findings: [],
    links: [],
    followUps: [],
    episodes: [],
  };
}

test.each(riskCases)("owner, share, Home and assistant agree on $name", async (item) => {
  const { rows, impression, saved, expected } = item;
  const linked = saved === "settled";
  const measurement = saved === "measurement";
  const resolved = saved === "resolved";
  const { owner, profileId, reportId, token, studyId } = await sharePanel(rows, impression);
  const cipher = await cipherFor(owner);
  const snapshot = emptySnapshot();
  if (measurement) {
    await db.insert(studyMeasurements).values({
      studyId,
      key: "liver_length",
      valueText: "17 x 11",
      unit: "cm",
      status: "risk",
    });
  }
  if (linked) {
    const earlierReportId = randomUUID();
    await db.insert(reports).values({
      id: earlierReportId,
      profileId,
      sourceKind: "pdf",
      status: "done",
      collectedAt: "2025-03-03",
    });
    await db.insert(reportMarkers).values([
      { ...pressure[0]!, reportId: earlierReportId },
      { ...panel({ systolic_bp: 115 }, "optimal")[0]!, reportId },
    ]);
    const link = {
      id: randomUUID(),
      earlierReportId,
      laterReportId: reportId,
      kind: "repeat" as const,
      state: "confirmed" as const,
    };
    await db.insert(reportLinks).values({ ...link, createdBy: "user" });
    snapshot.links.push(link);
    await addVisit(snapshot, earlierReportId);
  }
  await addVisit(snapshot, reportId);
  if (saved) {
    const line = saved === "partial" ? qualifiedLine : resolvedLine;
    const titles = {
      settled: pressureTitle,
      measurement: "Liver length null cm has risk status",
      marker: `${reactive.rawName} null has risk status`,
      partial: scanTitle(line),
      resolved: scanTitle(line),
    };
    const row: Snapshot["findings"][number] = {
      id: randomUUID(),
      reportId: snapshot.reports[0]!.id,
      kind: measurement ? "study" : impression ? "study_alert" : "risk",
      severity: "risk",
      title: titles[saved],
      body: openFindingFallback,
      citedKeys: impression ? [] : [linked ? "systolic_bp" : reactive.markerKey],
      citedStudyIds: impression ? [studyId] : [],
      rank: 0,
    };
    snapshot.findings.push(row);
    await db.insert(findings).values({
      ...row,
      title: cipher.encrypt(row.title),
      body: cipher.encrypt(row.body),
    });
    if (resolved) {
      const question = `My ultrasound report says: "${line}" What does this line mean for me?`;
      await db
        .update(reports)
        .set({
          doctorQuestions: cipher.encryptJson([question]),
          translations: cipher.encryptJson({ hi: { status: "done", text: {} } }),
        })
        .where(eq(reports.id, reportId));
    }
  }
  const detail = await getReportDetail(owner, reportId);
  const shared = await getSharedExport(token);
  const response = await signedIn(owner).request(`/dashboard?profileId=${profileId}`);
  expect(response.status).toBe(200);
  const home = (await response.json()) as {
    newestFinding: { reportId: string; title: string } | null;
    attention: { kind: string; title?: string }[];
  };
  const context = buildContext(snapshot);
  const facts = [...context.refs].flatMap(([id, ref]) => (/^F\d+$/.test(id) ? [ref] : []));
  for (const view of [detail, shared.report]) {
    const risks = expected.map((title) => ({ title, severity: "risk" }));
    expect.soft(view.findings).toMatchObject(risks);
    expect.soft(view.doctorQuestions.join(" ")).not.toContain(resolvedLine);
    if (expected.includes(scanTitle(scanLine))) {
      expect.soft(view.doctorQuestions.join(" ")).toContain(scanLine);
    }
  }
  const first = expected[0];
  expect.soft(home.newestFinding).toEqual(first ? { reportId, title: first } : null);
  const alerts = home.attention.filter(({ kind }) => kind === "alert");
  const input = await loadAttentionInput(owner, profileId);
  expect.soft(input.alerts.map(({ title }) => title)).toEqual(alerts.map(({ title }) => title));
  expect
    .soft(alerts.map(({ title }) => title))
    .toEqual(expected.filter((title) => title.startsWith("Your ultrasound")));
  expect
    .soft(facts.map(({ fact }) => fact))
    .toEqual(expected.map((title) => expect.stringContaining(`, risk): ${title}.`)));
  for (const { cite } of facts) {
    expect.soft(cite.reportId).toBe(reportId);
    const targets = [
      { kind: "report", target: null },
      ...snapshot.markers
        .filter((row) => row.reportId === reportId)
        .map(({ markerKey }) => ({ kind: "value", target: markerKey })),
      ...snapshot.studies.map(({ id }) => ({ kind: "study", target: id })),
      ...snapshot.findings
        .filter((row) => row.reportId === reportId)
        .map(({ id }) => ({ kind: "finding", target: id })),
    ];
    expect.soft(targets).toContainEqual({ kind: cite.kind, target: cite.target });
  }
  if (linked) {
    const earlierId = snapshot.reports[0]!.id;
    const earlier = await getReportDetail(owner, earlierId);
    expect(earlier.findings).toEqual([]);
    expect(earlier.settled).toMatchObject([{ later: { reportId } }]);
    expect(context.settled).toMatchObject([{ state: "settled", reportId }]);
    const earlierShare = await createShare(owner, earlierId, 7);
    expect((await getSharedExport(earlierShare.token)).report.findings).toMatchObject([
      { title: pressureTitle },
    ]);
  }
  if (resolved && expected.length) {
    const hindi = await getReportDetail(owner, reportId, "hi");
    const share = await getSharedExport(token, "hi");
    for (const view of [hindi, share.report]) {
      expect.soft(view.findings[0]?.title).toMatch(/रिपोर्ट/);
      expect.soft(view.findings[0]?.title).toContain(scanLine);
      expect.soft(view.doctorQuestions[0]).toMatch(/रिपोर्ट/);
      expect.soft(view.doctorQuestions[0]).toContain(scanLine);
    }
  }
});

const ecgReadings = [
  { key: "qtc_interval", name: "QTc interval", value: 520, unit: "ms" },
  { key: "heart_rate", name: "Heart rate on the ECG", value: 125, unit: "bpm" },
].flatMap((reading) => (["risk", "watch"] as const).map((status) => ({ ...reading, status })));

test.each(ecgReadings)("all four views flag $name once with a $status lab copy", async (item) => {
  const { key, name, value, unit, status } = item;
  const lab = { markerKey: key, rawName: name, value, unit, status };
  const { owner, profileId, reportId, reportFileId, studyId, token } = await sharePanel([lab]);
  await db
    .insert(studies)
    .values({ id: studyId, reportId, reportFileId, kind: "ecg", pageIndex: 1 });
  await db.insert(studyMeasurements).values({ studyId, key, value, unit, status: "risk" });
  const title = `${name} ${value} ${unit} has risk status`;
  const question = `My ${name} is ${value} ${unit}. Should we retest or investigate?`;
  const cipher = await cipherFor(owner);
  const snapshot = emptySnapshot();
  await addVisit(snapshot, reportId);
  for (const kind of ["risk", "study"] as const) {
    if (kind === "risk" && status === "watch") continue;
    const row = {
      id: randomUUID(),
      reportId,
      kind,
      severity: "risk" as const,
      title,
      body: openFindingFallback,
      citedKeys: kind === "risk" ? [key] : [],
      citedStudyIds: kind === "study" ? [studyId] : [],
      rank: snapshot.findings.length,
    };
    snapshot.findings.push(row);
    await db.insert(findings).values({
      ...row,
      title: cipher.encrypt(title),
      body: cipher.encrypt(row.body),
    });
  }
  const questions = status === "risk" ? [question] : [];
  await db
    .update(reports)
    .set({ doctorQuestions: cipher.encryptJson(questions) })
    .where(eq(reports.id, reportId));

  const detail = await getReportDetail(owner, reportId);
  const shared = await getSharedExport(token);
  for (const view of [detail, shared.report]) {
    expect.soft(view.findings).toMatchObject([{ title, severity: "risk" }]);
    expect.soft(view.doctorQuestions).toEqual([question]);
    expect.soft(view.studies[0]?.measurements).toMatchObject([{ key, value, status: "risk" }]);
    expect.soft(view.moveFirst).toEqual([]);
  }
  const home = await signedIn(owner).request(`/dashboard?profileId=${profileId}`);
  expect.soft(await home.json()).toMatchObject({
    newestFinding: { reportId, title },
    latest: { counts: { risk: 1, watch: 0 } },
    moveFirst: [{ markerKey: key, value, status: "risk" }],
  });
  const { refs } = buildContext(snapshot);
  const study = [...refs.values()].find(({ cite }) => cite.kind === "study");
  expect.soft(study?.fact).toContain(`${value} ${unit} risk`);
  const facts = [...refs.values()].filter(({ fact }) => fact.includes(title));
  expect.soft(facts).toHaveLength(1);
});

const verdictCases = (["whole verdict", "one sentence at a time"] as const).flatMap((shape) =>
  (["en", "hi"] as const).flatMap((locale) =>
    [false, true].flatMap((finding) =>
      [false, true].map((unchecked) => ({ shape, locale, finding, unchecked })),
    ),
  ),
);

test.each(verdictCases)(
  "$shape in $locale with finding $finding and unchecked markers $unchecked",
  async ({ shape, locale, finding, unchecked }) => {
    const rows = panel({ systolic_bp: 115 }, "optimal");
    const { reportId, owner } = await sharePanel(finding ? [...rows, reactive] : rows);
    const first = unchecked
      ? "We could not check any marker on this report against a calibrated range."
      : "1 of 1 markers sit in your calibrated ranges.";
    const advice = "Ask your doctor about each other value outside its calibrated range.";
    const sentences = [first, advice, "We could not check 1 study page."];
    const verdict = sentences.join(" ");
    const cipher = await cipherFor(owner);
    const narrative = {
      sections: [
        { heading: "The headline", sentences: sentences.map((text) => ({ text, markerKeys: [] })) },
      ],
    };
    await db
      .update(reports)
      .set({
        verdict,
        narrative: cipher.encryptJson(narrative),
        translations: cipher.encryptJson({ hi: { status: "done", text: {} } }),
      })
      .where(eq(reports.id, reportId));

    const detail = await getReportDetail(owner, reportId, locale);
    const headline = detail.narrative?.sections[0]?.sentences.map(({ text }) => text);
    const actual = shape === "whole verdict" ? detail.verdict : headline?.join(" ");
    const other = unchecked ? "other " : "";
    const hindiOther = unchecked ? "अन्य " : "";
    const expected =
      locale === "en"
        ? [
            first,
            finding &&
              `Ask your doctor about the ${other}values in the findings that are outside their calibrated ranges.`,
            `At least one ${other}value is outside its calibrated range. Ask your doctor to read the full report.`,
            "We could not check 1 study page.",
          ]
        : [
            unchecked
              ? "हम इस रिपोर्ट का कोई मार्कर कैलिब्रेटेड रेंज से नहीं जाँच सके।"
              : "1 में से 1 मार्कर आपकी कैलिब्रेटेड रेंज में हैं।",
            finding &&
              `नतीजों में दी गई जो ${hindiOther}वैल्यू अपनी कैलिब्रेटेड रेंज से बाहर हैं, उनके बारे में अपने डॉक्टर से पूछें।`,
            `कम से कम एक ${hindiOther}वैल्यू अपनी कैलिब्रेटेड रेंज से बाहर है। अपने डॉक्टर से पूरी रिपोर्ट पढ़ने को कहें।`,
            "हम रिपोर्ट का 1 पेज नहीं जाँच सके।",
          ];
    const text = expected.filter(Boolean).join(" ");
    expect(actual).toBe(text);
    if (shape === "whole verdict" && locale === "en") {
      const snapshot = emptySnapshot();
      await addVisit(snapshot, reportId);
      snapshot.reports[0]!.score = 85;
      snapshot.reports[0]!.verdict = verdict;
      expect(buildContext(snapshot).text).toContain(text);
    }
  },
);

test.each([
  { key: "qtc_interval", unit: "ms", lab: 480, ecg: 520 },
  { key: "heart_rate", unit: "bpm", lab: 105, ecg: 125 },
])("a different $key risk on the ECG stays ahead of the lab watch", async (item) => {
  const { key, unit, lab, ecg } = item;
  const row = { markerKey: key, rawName: key, unit, value: lab, status: "watch" as const };
  const { owner, reportId, profileId, reportFileId, studyId, token } = await sharePanel([row]);
  await db
    .insert(studies)
    .values({ id: studyId, reportId, reportFileId, kind: "ecg", pageIndex: 1 });
  await db.insert(studyMeasurements).values({ studyId, key, value: ecg, unit, status: "risk" });

  const detail = await getReportDetail(owner, reportId);
  const shared = await getSharedExport(token);
  for (const view of [detail, shared.report]) {
    expect(view.findings).toMatchObject([
      { title: expect.stringContaining(`${ecg} ${unit}`), severity: "risk" },
      { title: expect.stringContaining(`${lab} ${unit}`), severity: "watch" },
    ]);
  }
  const home = await signedIn(owner).request(`/dashboard?profileId=${profileId}`);
  expect(await home.json()).toMatchObject({
    newestFinding: { reportId, title: detail.findings[0]!.title },
    latest: { counts: { risk: 1, watch: 1 } },
    moveFirst: [
      { value: ecg, status: "risk" },
      { value: lab, status: "watch" },
    ],
  });
  const snapshot = emptySnapshot();
  await addVisit(snapshot, reportId);
  const { refs } = buildContext(snapshot);
  expect(refs.get("F1")?.fact).toContain(detail.findings[0]!.title);
  expect(refs.get("F2")?.fact).toContain(detail.findings[1]!.title);
});

const watchPressure = "Systolic blood pressure 132 mmHg has watch status";

test.each([
  { name: "single watch vital", key: "systolic_bp", values: [132], title: watchPressure },
  { name: "single risk vital", key: "systolic_bp", values: [164], title: pressureTitle },
  { name: "repeat watch", key: "systolic_bp", values: [115, 132], title: watchPressure },
  { name: "repeat risk", key: "systolic_bp", values: [115, 164], title: pressureTitle },
  { name: "derived BMI watch", key: "bmi", values: [26.5], title: null },
  { name: "lab watch marker", key: "ldl_cholesterol", values: [140], title: null },
])(
  "owner, share, Home, assistant and history rewrite show the same findings for a reading outside range ($name)",
  async ({ key, values, title }) => {
    const inputs =
      key === "bmi"
        ? panel({ height: 166, weight: 73 }, "optimal")
        : values.flatMap((value) => panel({ [key]: value }, "optimal"));
    const { output, readings } = assessReport({
      profile: { ageYears: 34, sex: "male", ancestry: "unknown" },
      values: [...panel({ tsh: 1.6 }, "optimal"), ...inputs],
    });
    const rows = [...output.markers, ...output.derived].map((result) => ({
      markerKey: result.markerKey,
      rawName: result.markerKey,
      value: Number(result.value),
      unit: result.unit,
      status: result.status === "unknown" ? null : result.status,
      derived: "inputs" in result,
    }));
    const severity = title === pressureTitle ? "risk" : "watch";
    expect([...rows, ...readings]).toContainEqual(
      expect.objectContaining({ markerKey: key, value: values.at(-1), status: severity }),
    );
    const { owner, profileId, reportId, token } = await sharePanel(rows);
    const { visit } = (await findVisit(reportId))!;
    const saved = restoreReportFindings(visit, [], [], [], null, readings);
    const expected = title ? [{ title, severity }] : [];
    expect(saved.findings).toMatchObject(expected);

    const snapshot = emptySnapshot();
    await addVisit(snapshot, reportId);
    const cipher = await cipherFor(owner);
    const body = "The earlier report showed 178 mmHg.";
    for (const [rank, finding] of saved.findings.entries()) {
      const row = { ...finding, id: randomUUID(), reportId, rank, body };
      snapshot.findings.push(row);
      await db.insert(findings).values({
        ...row,
        title: cipher.encrypt(row.title),
        body: cipher.encrypt(body),
      });
    }
    const detail = await getReportDetail(owner, reportId);
    const shared = await getSharedExport(token);
    expect.soft(detail.findings).toMatchObject(expected);
    expect.soft(shared.report.findings).toMatchObject(expected);
    expect.soft(JSON.stringify(shared.report)).not.toContain("178 mmHg");
    const app = signedIn(owner).route("/reports", reportsRoutes);
    const home = await app.request(`/dashboard?profileId=${profileId}`);
    expect.soft(await home.json()).toMatchObject({
      newestFinding: title ? { reportId, title } : null,
    });
    const facts = [...buildContext(snapshot).refs].flatMap(([id, ref]) =>
      /^F\d+$/.test(id) ? [ref.fact] : [],
    );
    expect
      .soft(facts)
      .toEqual(expected.map((item) => expect.stringContaining(`, ${severity}): ${item.title}.`)));

    const later = randomUUID();
    await db.insert(reports).values({
      id: later,
      profileId,
      sourceKind: "pdf",
      status: "done",
      collectedAt: "2025-03-05",
    });
    const marker = rows.find(({ markerKey }) => markerKey === key)!;
    await db.insert(reportMarkers).values({ ...marker, reportId: later });
    const deleted = await app.request(`/reports/${later}`, { method: "DELETE" });
    expect(deleted.status).toBe(204);
    expect(await listFindings(reportId, owner)).toMatchObject(expected);
  },
);

test("an inadequate sample keeps the saved resolution open on all four views", async () => {
  const { owner, profileId, reportId, studyId, token } = await sharePanel([], resolvedLine);
  await db.update(studies).set({ adequacy: "Inadequate" }).where(eq(studies.id, studyId));
  const cipher = await cipherFor(owner);
  const title = scanTitle(resolvedLine);
  const row = {
    id: randomUUID(),
    reportId,
    kind: "study_alert" as const,
    severity: "risk" as const,
    title,
    body: "Private comparison with an earlier report.",
    citedKeys: [],
    citedStudyIds: [studyId],
    rank: 0,
  };
  await db.insert(findings).values({
    ...row,
    title: cipher.encrypt(title),
    body: cipher.encrypt(row.body),
  });
  const detail = await getReportDetail(owner, reportId);
  const shared = await getSharedExport(token);
  for (const view of [detail, shared.report]) {
    expect(view.findings).toMatchObject([
      { title, body: expect.stringContaining("Ask your doctor") },
    ]);
    expect(view.doctorQuestions).toEqual([expect.stringContaining(resolvedLine)]);
  }
  expect(JSON.stringify(shared.report)).not.toContain(row.body);
  const home = await signedIn(owner).request(`/dashboard?profileId=${profileId}`);
  expect(await home.json()).toMatchObject({
    newestFinding: { reportId, title },
    attention: [{ kind: "alert", title }],
  });
  const snapshot = emptySnapshot();
  await addVisit(snapshot, reportId);
  snapshot.findings.push(row);
  const fact = buildContext(snapshot).refs.get("F1");
  expect(fact?.fact).toContain(title);
  expect(fact?.fact).not.toContain(row.body);
});

test("a shared report keeps the range warning from the report detail", async () => {
  const { owner, reportId, token } = await sharePanel([
    {
      markerKey: "ferritin",
      rawName: "Ferritin",
      value: 5,
      printedValue: 5,
      printedUnit: "ng/mL",
      unit: "ng/mL",
      status: "risk",
      labRangeLow: 30,
      labRangeHigh: 13,
    },
  ]);
  await db
    .update(reports)
    .set({ verdict: "Lab ranges that we could not read: 1." })
    .where(eq(reports.id, reportId));
  const marker = {
    status: "risk",
    labRange: null,
    unreadLabRange: { printed: { low: 30, high: 13, unit: "ng/mL" } },
  };
  const warning = {
    unchecked: true,
    uncheckedCause: "range",
    categories: [{ markers: [marker] }],
  };
  expect(await getReportDetail(owner, reportId)).toMatchObject(warning);
  expect((await getSharedExport(token)).report).toMatchObject(warning);
});

test("a shared report keeps the unchecked value cause", async () => {
  const { reportId, token } = await sharePanel([], "Normal.");
  await db
    .update(reports)
    .set({ verdict: "We could not check every value on this report." })
    .where(eq(reports.id, reportId));
  expect((await getSharedExport(token)).report).toMatchObject({
    unchecked: true,
    uncheckedCause: "value",
  });
});
