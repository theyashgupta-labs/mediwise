import { type ReportStatus, reportStatuses } from "@mediwise/shared";
import { eq, inArray } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, onTestFinished, test } from "vitest";
import { db } from "../../db/client.js";
import {
  creditsLedger,
  findings,
  jobs,
  profiles,
  reportFiles,
  reportMarkers,
  reports,
  storageDeletions,
} from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import { stepUsage } from "../extraction/index.js";
import { listFindings } from "../findings/index.js";
import { queueStorageDeletion } from "../storage-deletions/index.js";
import {
  deleteReport,
  findDetailById,
  findReportById,
  findReportInsights,
  findTitleFacts,
  insertDraftReport,
  listPendingFileHashes,
  listProfileFileHashes,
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

test("deleting the last stored copy leaves a duplicate row that permits another upload", async () => {
  const { userId, profileId, id } = await draft();
  const second = randomUUID();
  const third = randomUUID();
  const sha256 = "a".repeat(64);
  await db.update(reports).set({ status: "done" }).where(eq(reports.id, id));
  await db.update(reportFiles).set({ sha256 }).where(eq(reportFiles.reportId, id));
  await db.insert(reports).values([
    { id: second, profileId, sourceKind: "pdf", status: "done" },
    { id: third, profileId, sourceKind: "pdf", status: "processing" },
  ]);
  const file = { reportId: second, mime: "application/pdf", size: 1 };
  await db.insert(reportFiles).values([
    { ...file, storagePath: `${userId}/${second}/0.pdf`, sha256, skipReason: "duplicate" },
    {
      ...file,
      storagePath: `${userId}/${second}/1.pdf`,
      pageIndex: 1,
      sha256: "b".repeat(64),
      skipReason: "identity",
    },
  ]);

  expect(await listProfileFileHashes(profileId, third)).toEqual([sha256]);
  expect((await listReportFiles(second))[0]).toMatchObject({
    skipReason: "duplicate",
    hasStoredCopy: true,
  });

  expect(await deleteReport(userId, id, () => false)).toEqual({ deletedCount: 1 });
  expect(await listProfileFileHashes(profileId, third)).toEqual([]);
  expect((await listReportFiles(second))[0]).toMatchObject({
    skipReason: "duplicate",
    hasStoredCopy: false,
  });
});

async function processingUpload(
  userId: string,
  profileId: string,
  hashes: (string | null)[],
  createdAt = new Date(),
) {
  const id = randomUUID();
  const jobId = randomUUID();
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.id, jobId));
    await db.delete(creditsLedger).where(eq(creditsLedger.reportId, id));
  });
  await db
    .insert(reports)
    .values({ id, profileId, createdAt, sourceKind: "pdf", status: "processing" });
  await db.insert(reportFiles).values(
    hashes.map((sha256, pageIndex) => ({
      reportId: id,
      storagePath: `${userId}/${id}/${pageIndex}.pdf`,
      mime: "application/pdf",
      size: 1,
      pageIndex,
      sha256,
    })),
  );
  await db.insert(creditsLedger).values({ userId, reportId: id, reason: "upload", delta: -1 });
  await db.insert(jobs).values({
    id: jobId,
    kind: "process_report",
    userId,
    payload: { reportId: id, userId },
    status: "running",
    attempts: 1,
  });
  const save = (charged = true) => {
    const claim = charged ? jobId : undefined;
    return saveReportResult(id, { score: 80 }, [], [], [], [], [], [], undefined, claim);
  };
  const reasons = async () => (await listReportFiles(id)).map((file) => file.skipReason);
  return { id, save, reasons };
}

test.each(["older", "newer"])("the %s upload keeps both files if it saves first", async (order) => {
  const { userId, profileId } = await draft();
  const hashes = ["1".repeat(64), "2".repeat(64)];
  const older = await processingUpload(userId, profileId, hashes, new Date("2026-01-01"));
  const newer = await processingUpload(userId, profileId, hashes, new Date("2026-01-02"));
  const first = order === "older" ? older : newer;
  const second = order === "older" ? newer : older;

  expect(await first.save()).toBe(true);
  expect(await second.save()).toBe("duplicate");
  expect(await first.reasons()).toEqual([null, null]);
  expect(await second.reasons()).toEqual(["duplicate", "duplicate"]);
  expect(await rawReport(first.id)).toMatchObject({ status: "done", score: 80 });
  expect(await rawReport(second.id)).toMatchObject({ status: "processing", score: null });
});

test.each(["new file", "unknown hash", "failed", "processing", "operator", "other profile"])(
  "a save with %s succeeds and only a subsequent fully covered upload is discarded",
  async (scenario) => {
    const { userId, profileId, id } = await draft();
    const hash = "3".repeat(64);
    const status = scenario === "failed" || scenario === "processing" ? scenario : "done";
    await db.update(reports).set({ status }).where(eq(reports.id, id));
    await db.update(reportFiles).set({ sha256: hash }).where(eq(reportFiles.reportId, id));
    const target = scenario === "other profile" ? randomUUID() : profileId;
    if (target !== profileId) {
      await db.insert(profiles).values({
        id: target,
        ownerUserId: userId,
        name: (await cipherFor(userId)).encrypt("Sam"),
        relation: "child",
        ancestry: "unknown",
      });
    }
    const hashes: (string | null)[] = [hash];
    if (scenario === "new file") hashes.push("4".repeat(64));
    if (scenario === "unknown hash") hashes.push(null);
    const upload = await processingUpload(userId, target, hashes);
    expect(await upload.save(scenario !== "operator")).toBe(true);
    expect(await upload.reasons()).toEqual(hashes.map(() => null));

    const repeat = await processingUpload(userId, target, [hash]);
    expect(await repeat.save()).toBe("duplicate");
  },
);

async function pendingCopy(status: ReportStatus) {
  const { userId, profileId, id } = await draft();
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.userId, userId));
  });
  const second = randomUUID();
  const sha256 = "e".repeat(64);
  await db
    .update(reports)
    .set({ status, createdAt: new Date("2026-01-01") })
    .where(eq(reports.id, id));
  await db.update(reportFiles).set({ sha256 }).where(eq(reportFiles.reportId, id));
  await db.insert(reports).values({
    id: second,
    profileId,
    sourceKind: "pdf",
    status: "queued",
    createdAt: new Date("2026-01-02"),
  });
  const job = { userId, kind: "process_report", createdAt: new Date("2026-01-02") };
  const holder = { ...job, id: randomUUID(), payload: { reportId: id } };
  const current = { ...job, id: randomUUID(), payload: { reportId: second } };
  await db.insert(jobs).values(current);
  const hashes = () => listPendingFileHashes(profileId, second);
  return { holder, current, hashes, sha256, profileId, id };
}

test.each([
  ["queued", "queued", true],
  ["processing", "running", true],
  ["paused", "paused_budget", true],
  ["processing", "done", false],
  ["processing", "failed", false],
  ["done", "running", false],
  ["failed", "running", false],
  ["draft", "queued", false],
] as const)(
  "an older %s report with a %s job has pending copy = %s",
  async (status, jobStatus, pending) => {
    const { holder, hashes, sha256 } = await pendingCopy(status);
    expect(await hashes()).toEqual([]);
    await db.insert(jobs).values({ ...holder, status: jobStatus });
    expect(await hashes()).toEqual(pending ? [sha256] : []);
  },
);

test("an older report with a newer job delays the newer report only for a known hash", async () => {
  const { holder, current, hashes, sha256, profileId, id } = await pendingCopy("processing");
  await db.insert(jobs).values({ ...holder, createdAt: new Date("2026-01-03") });
  const holderJob = eq(jobs.id, holder.id);
  expect(await hashes()).toEqual([sha256]);
  await db.insert(reportFiles).values({
    reportId: current.payload.reportId,
    storagePath: `${current.userId}/${current.payload.reportId}/0.pdf`,
    mime: "application/pdf",
    size: 1,
    sha256,
  });
  expect(await listPendingFileHashes(profileId, id)).toEqual([]);
  expect(await listPendingFileHashes(randomUUID(), current.payload.reportId)).toEqual([]);
  const second = current.payload.reportId;
  await db
    .update(reports)
    .set({ createdAt: new Date("2026-01-02") })
    .where(eq(reports.id, id));
  const [firstId, lastId] = [id, second].sort();
  expect(await listPendingFileHashes(profileId, firstId!)).toEqual([]);
  expect(await listPendingFileHashes(profileId, lastId!)).toEqual([sha256]);
  await db
    .update(reports)
    .set({ createdAt: new Date("2026-01-01") })
    .where(eq(reports.id, id));
  await db.update(reportFiles).set({ sha256: null }).where(eq(reportFiles.reportId, id));
  expect(await hashes()).toEqual([]);
  await db.update(reportFiles).set({ sha256 }).where(eq(reportFiles.reportId, id));
  await db.update(jobs).set({ kind: "lost_usage" }).where(holderJob);
  expect(await hashes()).toEqual([]);
  await db.update(jobs).set({ kind: holder.kind }).where(holderJob);
  await db.update(reportFiles).set({ skipReason: "duplicate" }).where(eq(reportFiles.reportId, id));
  expect(await hashes()).toEqual([]);
});

test.each(reportStatuses.filter((status) => status !== "done"))(
  "a %s report cannot supply a stored copy for another report",
  async (status) => {
    const { userId, profileId, id } = await draft();
    const second = randomUUID();
    const sha256 = "d".repeat(64);
    await db.update(reports).set({ status }).where(eq(reports.id, id));
    await db.update(reportFiles).set({ sha256 }).where(eq(reportFiles.reportId, id));
    await db.insert(reports).values({ id: second, profileId, sourceKind: "pdf", status: "done" });
    await db.insert(reportFiles).values({
      reportId: second,
      storagePath: `${userId}/${second}/0.pdf`,
      mime: "application/pdf",
      size: 1,
      sha256,
      skipReason: "duplicate",
    });

    expect(await listProfileFileHashes(profileId, second)).toEqual([]);
    expect((await listReportFiles(second))[0]).toMatchObject({
      skipReason: "duplicate",
      hasStoredCopy: false,
    });
  },
);

test("a duplicate has a stored copy in its own upload even while it is a draft", async () => {
  const { userId, id } = await draft();
  const sha256 = "c".repeat(64);
  await db.update(reportFiles).set({ sha256 }).where(eq(reportFiles.reportId, id));
  await db.insert(reportFiles).values({
    reportId: id,
    storagePath: `${userId}/${id}/1.pdf`,
    mime: "application/pdf",
    size: 1,
    pageIndex: 1,
    sha256,
    skipReason: "duplicate",
  });

  expect((await listReportFiles(id))[1]).toMatchObject({
    skipReason: "duplicate",
    hasStoredCopy: true,
  });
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
