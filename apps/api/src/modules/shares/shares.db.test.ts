import { buildFindings, derived, markers } from "@mediwise/engine";
import { createHash, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { db } from "../../db/client.js";
import {
  findings,
  profiles,
  reportFiles,
  reportLinks,
  reportMarkers,
  reports,
  reportShareOpens,
  reportShares,
  studies,
} from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { findVisit } from "../findings/index.js";
import { ensureSelfProfile, getOwnedProfile } from "../profiles/index.js";
import { getReportDetail } from "../reports/index.js";
import { listEarlierValues } from "../trends/index.js";
import { sharedExportRoutes, sharesRoutes } from "./shares.routes.js";
import { createShare, endShare, type getSharedExport, listShares } from "./shares.service.js";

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

async function sharePanel(rows: ReturnType<typeof panel>, impressionText?: string) {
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
  await db.insert(reportMarkers).values(rows.map((row) => ({ ...row, reportId, reportFileId })));
  if (impressionText) {
    await db.insert(studies).values({
      id: studyId,
      reportId,
      reportFileId,
      pageIndex: 0,
      kind: "ultrasound",
      bodyRegion: "Abdomen",
      impressionText,
    });
  }
  const { token } = await createShare(owner, reportId, 7);
  const response = await open(token);
  expect(response.status).toBe(200);
  const { report } = (await response.json()) as Awaited<ReturnType<typeof getSharedExport>>;
  return { report, reportId, studyId };
}

const optimal = panel({ hemoglobin: 14, creatinine: 0.8, tsh: 1.6 }, "optimal");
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
