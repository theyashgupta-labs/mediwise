import { openFindingFallback } from "@mediwise/engine";
import { eq, inArray } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { db } from "../../db/client.js";
import {
  findings,
  jobs,
  profiles,
  reportFiles,
  reportLinks,
  reportMarkers,
  reports,
  storageDeletions,
} from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import { stepUsage } from "../extraction/index.js";
import { listFindings } from "../findings/index.js";
import { queueStorageDeletion } from "../storage-deletions/index.js";
import {
  findDetailById,
  findReportById,
  findReportInsights,
  findTitleFacts,
  insertDraftReport,
  listReportFiles,
  listReportsByProfile,
  listReportSiblings,
  saveReportResult,
  saveTranslation,
  swapReportFile,
  translationStamp,
  updateReportNote,
  updateReportStatus,
  updateReportTitle,
} from "./reports.repo.js";
import { deleteReportById } from "./reports.service.js";

const v1 = /^v1:/;

async function draft() {
  const userId = randomUUID();
  const [profile] = await db
    .insert(profiles)
    .values({
      ownerUserId: userId,
      name: (await cipherFor(userId)).encrypt("Asha"),
      relation: "self",
      ancestry: "unknown",
    })
    .returning({ id: profiles.id });
  const id = randomUUID();
  await insertDraftReport(
    userId,
    { id, profileId: profile!.id, sourceKind: "pdf" },
    [
      {
        storagePath: `${userId}/${id}/0.pdf`,
        mime: "application/pdf",
        size: 1,
        pageIndex: 0,
        name: "asha-cbc.pdf",
      },
    ],
    () => {},
  );
  return { userId, profileId: profile!.id, id };
}

const rawReport = async (id: string) =>
  (await db.select().from(reports).where(eq(reports.id, id)))[0]!;

test("report detail flags only queued paths for this owner and report", async () => {
  const { userId, id } = await draft();
  const pending = async () => (await findDetailById(userId, id))?.hasStorageDeletions;
  expect(await pending()).toBe(false);
  await queueStorageDeletion(`${userId}/${randomUUID()}/original.pdf`);
  await queueStorageDeletion(`${randomUUID()}/${id}/original.pdf`);
  expect(await pending()).toBe(false);
  await queueStorageDeletion(`${userId}/${id}/original.pdf`);
  expect(await pending()).toBe(true);
  expect((await findDetailById(userId, id.toUpperCase()))?.hasStorageDeletions).toBe(true);
});

test("siblings exclude drafts and other profiles and decrypt only the picker title", async () => {
  const { userId, profileId } = await draft();
  const other = await draft();
  const cipher = await cipherFor(userId);
  const [family] = await db
    .insert(profiles)
    .values({
      ownerUserId: userId,
      name: cipher.encrypt("Sam"),
      relation: "child",
      ancestry: "unknown",
    })
    .returning({ id: profiles.id });
  const item = {
    id: randomUUID(),
    status: "processing" as const,
    collectedAt: "2026-03-01",
    createdAt: new Date("2026-03-02T12:00:00Z"),
  };
  await db.insert(reports).values([
    { ...item, profileId, sourceKind: "pdf", title: cipher.encrypt("March panel") },
    { profileId: family!.id, sourceKind: "pdf", status: "done" },
  ]);

  expect(await listReportSiblings(userId, profileId, 100)).toEqual([
    { ...item, title: "March panel" },
  ]);
  expect(await listReportSiblings(other.userId, profileId, 100)).toEqual([]);
  expect(await listReportSiblings(userId, randomUUID(), 100)).toEqual([]);
});

test("a trim rolls back if the old path is too large for the deletion queue index", async () => {
  const { id, userId } = await draft();
  const oldPath = randomBytes(12_000).toString("hex");
  const [file] = await db
    .update(reportFiles)
    .set({ storagePath: oldPath })
    .where(eq(reportFiles.reportId, id))
    .returning();
  const storagePath = `${randomUUID()}.pdf`;
  await queueStorageDeletion(storagePath, { reserve: true });
  await expect(
    swapReportFile(
      userId,
      file!.id,
      oldPath,
      { storagePath, sha256: "original", pageClasses: ["identity_document", "lab_panel"] },
      queueStorageDeletion,
    ),
  ).rejects.toThrow();
  const [saved] = await db.select().from(reportFiles).where(eq(reportFiles.id, file!.id));
  expect(saved).toEqual(file);
  const reserved = await db
    .select()
    .from(storageDeletions)
    .where(eq(storageDeletions.storagePath, storagePath));
  expect(reserved).toHaveLength(1);
  await db
    .update(reportFiles)
    .set({ storagePath: `${userId}/${id}/0.pdf` })
    .where(eq(reportFiles.id, file!.id));
});

test("a trim swaps the file and its deletion entry together and rejects stale or skipped rows", async () => {
  const { userId, id } = await draft();
  const [file] = await db.select().from(reportFiles).where(eq(reportFiles.reportId, id));
  const oldPath = file!.storagePath;
  const storagePath = `${userId}/${id}/${randomUUID()}.pdf`;
  await queueStorageDeletion(storagePath, { reserve: true });
  const update: Parameters<typeof swapReportFile>[3] = {
    storagePath,
    sha256: "original",
    pageClasses: ["identity_document", "lab_panel"],
  };
  expect(await swapReportFile(userId, file!.id, oldPath, update, queueStorageDeletion)).toBe(true);
  const queued = await db
    .select()
    .from(storageDeletions)
    .where(inArray(storageDeletions.storagePath, [oldPath, storagePath]));
  expect(queued.map((row) => row.storagePath)).toEqual([oldPath]);
  expect(Math.round((queued[0]!.verifyAfter.getTime() - Date.now()) / 60000)).toBe(130);

  const stale = { ...update, storagePath: "other.pdf", sha256: "stale" };
  expect(await swapReportFile(userId, file!.id, oldPath, stale, queueStorageDeletion)).toBe(false);
  await db.update(reportFiles).set({ skipReason: "identity" }).where(eq(reportFiles.id, file!.id));
  expect(await swapReportFile(userId, file!.id, storagePath, stale, queueStorageDeletion)).toBe(
    false,
  );
  const [saved] = await db.select().from(reportFiles).where(eq(reportFiles.id, file!.id));
  expect(saved).toMatchObject({ ...update, skipReason: "identity" });
});

test("a draft stores its file names as v1: strings and lists them as uploaded", async () => {
  const { id } = await draft();

  const [raw] = await db
    .select({ name: reportFiles.name })
    .from(reportFiles)
    .where(eq(reportFiles.reportId, id));
  expect(raw!.name).toMatch(v1);
  expect((await listReportFiles(id)).map(({ name }) => name)).toEqual(["asha-cbc.pdf"]);
});

test("a note and a title the user writes are stored encrypted and read back typed", async () => {
  const { userId, profileId, id } = await draft();

  expect(await updateReportNote(userId, id, "Fasted 12 hours")).toEqual({
    note: "Fasted 12 hours",
  });
  expect(await updateReportTitle(userId, id, "March blood test", true)).toEqual({
    title: "March blood test",
    titleEdited: true,
  });

  const raw = await rawReport(id);
  expect(raw.note).toMatch(v1);
  expect(raw.title).toMatch(v1);
  expect(await findReportById(userId, id)).toMatchObject({
    title: "March blood test",
    note: "Fasted 12 hours",
  });
  await db.update(reports).set({ status: "queued" }).where(eq(reports.id, id));
  const [listed] = await listReportsByProfile(userId, profileId, 10);
  expect(listed).toMatchObject({ title: "March blood test", fileNames: ["asha-cbc.pdf"] });
});

test("a worker result stores title, narrative, doctor questions and findings encrypted and keeps a user title", async () => {
  const { userId, id, profileId } = await draft();
  await updateReportTitle(userId, id, "My own title", true);

  const birth = { dateOfBirth: "1999-04-22", approximate: true };
  const skipped = await saveReportResult(id, { birth }, [], [], [], [], [], [], () => true);
  expect(skipped).toBe("skipped");
  const [before] = await db.select().from(profiles).where(eq(profiles.id, profileId));
  expect(before?.dateOfBirth).toBeNull();

  const saved = await saveReportResult(
    id,
    {
      title: "Blood panel, 1 March 2025",
      birth,
      doctorQuestions: ["Should I retest my HbA1c?"],
      narrative: { summary: "Most values sit in range." } as never,
      narrativeStatus: "done",
    },
    [],
    [],
    [],
    [],
    [
      {
        reportId: id,
        kind: "risk",
        severity: "watch",
        title: "HbA1c is near the line",
        body: "Your HbA1c is 5.9 %.",
        citedKeys: ["hba1c"],
        citedStudyIds: [],
        rank: 1,
      },
    ],
  );
  expect(saved).toBe(true);

  const [profile] = await db.select().from(profiles).where(eq(profiles.id, profileId));
  expect(profile?.dateOfBirth).toMatch(v1);
  expect((await cipherFor(userId)).decrypt(profile?.dateOfBirth)).toBe("1999-04-22");
  expect(profile?.dateOfBirthApproximate).toBe(true);
  const raw = await rawReport(id);
  for (const column of [raw.title, raw.narrative, raw.doctorQuestions]) expect(column).toMatch(v1);
  const [finding] = await db.select().from(findings).where(eq(findings.reportId, id));
  expect(finding!.title).toMatch(v1);
  expect(finding!.body).toMatch(v1);

  expect((await findReportById(userId, id))?.title).toBe("My own title");
  expect(await findReportInsights(id)).toMatchObject({
    doctorQuestions: ["Should I retest my HbA1c?"],
    narrative: { summary: "Most values sit in range." },
    translations: null,
  });
  expect(await listFindings(id)).toMatchObject([
    { title: "HbA1c is near the line", body: "Your HbA1c is 5.9 %." },
  ]);
});

test("a failed status error and a translation are stored encrypted", async () => {
  const { userId, id } = await draft();

  await updateReportStatus(id, "failed", "We could not read this report.");
  const hi = { status: "done" as const, text: { a: "नमस्ते" } };
  const stamp = await translationStamp(id);
  await saveTranslation(id, { hi }, stepUsage("test-model"), (current) => current !== stamp);

  const raw = await rawReport(id);
  expect(raw.error).toMatch(v1);
  expect(raw.translations).toMatch(v1);
  expect((await findReportById(userId, id))?.error).toBe("We could not read this report.");
  expect((await findReportInsights(id))?.translations).toEqual({
    hi: { status: "done", text: { a: "नमस्ते" } },
  });
});

test("the marker count lists a repeat print once and counts calculated rows and unread names", async () => {
  const { userId, id } = await draft();
  const row = (markerKey: string | null, derived = false) => ({
    reportId: id,
    markerKey,
    rawName: markerKey ?? "Unread test",
    value: 1,
    derived,
  });
  await db
    .insert(reportMarkers)
    .values([
      row("hba1c"),
      row("hba1c"),
      row("hba1c"),
      row("ldl"),
      row(null),
      row("ldl_hdl_ratio", true),
    ]);

  expect((await findReportById(userId, id))?.markerCount).toBe(4);
  expect((await findTitleFacts(id))?.markerKeys).toHaveLength(6);
});

async function comparisonReports() {
  const { userId, profileId, id } = await draft();
  const marker = { markerKey: "tsh", rawName: "TSH", unit: "µIU/mL" };
  await saveReportResult(
    id,
    { collectedAt: "2024-03-10" },
    [{ ...marker, reportId: id, value: 5.41, status: "watch" }],
    [],
    [],
  );
  async function addComparison(collectedAt: string, value: number) {
    const reportId = randomUUID();
    await db.insert(reports).values({ id: reportId, profileId, sourceKind: "pdf" });
    await saveReportResult(
      reportId,
      { collectedAt, doctorQuestions: ["Why was TSH 5.41?"] },
      [{ ...marker, reportId, value, status: "risk" }],
      [],
      [],
      [],
      [
        {
          reportId,
          kind: "change",
          severity: "risk",
          title: "TSH rose from 5.41",
          body: "TSH was 5.41.",
          citedKeys: ["tsh"],
          citedStudyIds: [],
          rank: 0,
        },
      ],
    );
    return reportId;
  }
  return { userId, id, addComparison };
}

test("deleting a visit replaces encrypted comparisons and clears translations and job errors", async () => {
  const { userId, id, addComparison } = await comparisonReports();
  const other = await addComparison("2025-02-10", 10.23);
  const cipher = await cipherFor(userId);
  await db
    .update(reports)
    .set({ translations: cipher.encryptJson({ hi: {} }) })
    .where(eq(reports.id, other));
  await db.insert(jobs).values(
    (["failed", "done"] as const).map((status) => ({
      userId,
      kind: "process_report",
      payload: { reportId: id },
      status,
      error: "TSH 5.41",
      inputTokens: 91,
    })),
  );
  await deleteReportById(userId, id);
  const row = await rawReport(other);
  expect(row.translations).toBeNull();
  expect(row.doctorQuestions).toMatch(v1);
  expect(cipher.decrypt(row.doctorQuestions)).not.toContain("5.41");
  const [risk] = await db.select().from(findings).where(eq(findings.reportId, other));
  expect(risk).toMatchObject({
    kind: "risk",
    title: expect.stringMatching(v1),
    body: expect.stringMatching(v1),
  });
  expect(cipher.decrypt(risk!.title)).toContain("10.23");
  expect(await db.select().from(jobs).where(eq(jobs.userId, userId))).toMatchObject([
    { error: null, inputTokens: 91 },
    { error: null, inputTokens: 91 },
  ]);
});

test("a save that used a deleted visit leaves the report untouched", async () => {
  const { id } = await draft();
  const before = await rawReport(id);
  const saved = await saveReportResult(
    id,
    { doctorQuestions: ["Why was TSH 5.41?"] },
    [],
    [],
    [],
    [],
    [],
    [],
    undefined,
    undefined,
    [randomUUID()],
  );
  expect(saved).toBe("stale");
  expect(await rawReport(id)).toEqual(before);
});

test("a question-only rewrite clears translations and preserves the encrypted finding row", async () => {
  const { userId, profileId, id } = await draft();
  const other = randomUUID();
  const cipher = await cipherFor(userId);
  await db
    .update(reports)
    .set({ status: "done", collectedAt: "2024-03-10" })
    .where(eq(reports.id, id));
  await db.insert(reports).values({
    id: other,
    profileId,
    sourceKind: "pdf",
    status: "done",
    collectedAt: "2025-02-10",
    doctorQuestions: cipher.encryptJson(["Why was TSH 5.41?"]),
    translations: cipher.encryptJson({ hi: {} }),
  });
  const marker = { markerKey: "tsh", rawName: "TSH", unit: "µIU/mL" };
  await db.insert(reportMarkers).values([
    { ...marker, reportId: id, value: 5.41, status: "watch" },
    { ...marker, reportId: other, value: 10.23, status: "risk" },
  ]);
  const [original] = await db
    .insert(findings)
    .values({
      reportId: other,
      kind: "risk",
      severity: "risk",
      title: cipher.encrypt("TSH has risk status"),
      body: cipher.encrypt("Ask your doctor about TSH."),
      citedKeys: ["tsh"],
      citedStudyIds: [],
      rank: 0,
    })
    .returning();
  await deleteReportById(userId, id);
  const row = await rawReport(other);
  expect(row.translations).toBeNull();
  expect(row.doctorQuestions).toMatch(v1);
  expect(cipher.decrypt(row.doctorQuestions)).not.toContain("5.41");
  expect(await db.select().from(findings).where(eq(findings.reportId, other))).toEqual([original]);
});

test("deletion cleans an interrupted reread without using it as another report's history", async () => {
  const { userId, id, addComparison } = await comparisonReports();
  const reading = await addComparison("2024-10-01", 10.23);
  const done = await addComparison("2025-02-10", 12.87);
  await db.update(reports).set({ status: "processing" }).where(eq(reports.id, reading));
  await deleteReportById(userId, id);
  expect((await rawReport(reading)).status).toBe("processing");
  await db.update(reports).set({ status: "done" }).where(eq(reports.id, reading));
  for (const reportId of [reading, done]) {
    expect(await listFindings(reportId)).toMatchObject([{ kind: "risk" }]);
    const row = await rawReport(reportId);
    expect((await cipherFor(userId)).decrypt(row.doctorQuestions)).not.toContain("5.41");
  }
});

test("unreadable sibling text does not block deletion or a dismissed link cleanup", async () => {
  const { userId, profileId, id } = await draft();
  const other = randomUUID();
  const broken = randomUUID();
  const foreign = await cipherFor(randomUUID());
  await db.insert(reports).values([
    {
      id: broken,
      profileId,
      sourceKind: "pdf",
      status: "done",
      doctorQuestions: foreign.encryptJson(["Unreadable"]),
    },
    { id: other, profileId, sourceKind: "pdf", status: "done", collectedAt: "2025-02-10" },
  ]);
  await db
    .update(reports)
    .set({ status: "done", collectedAt: "2024-03-10" })
    .where(eq(reports.id, id));
  const marker = { markerKey: "tsh", rawName: "TSH", unit: "µIU/mL" };
  await db.insert(reportMarkers).values([
    { ...marker, reportId: id, value: 12.87, status: "risk" },
    { ...marker, reportId: other, value: 10.23, status: "risk" },
  ]);
  const cipher = await cipherFor(userId);
  await db.insert(findings).values({
    reportId: other,
    kind: "risk",
    severity: "risk",
    title: cipher.encrypt("Thyroid stimulating hormone 10.23 µIU/mL has risk status"),
    body: cipher.encrypt("The repeat was 12.87."),
    citedKeys: ["tsh"],
    citedStudyIds: [],
    rank: 0,
  });
  await db.insert(reportLinks).values({
    earlierReportId: other,
    laterReportId: id,
    kind: "repeat",
    createdBy: "user",
    state: "dismissed",
  });
  const before = await rawReport(broken);
  expect(await deleteReportById(userId, id)).toEqual({ deletedCount: 1 });
  expect(await rawReport(broken)).toEqual(before);
  expect(await listFindings(other)).toMatchObject([{ body: openFindingFallback }]);
});
