import { eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  problemText,
  stoppedUploadMessage,
  uncheckedFilesMessage,
} from "../../common/problem-copy.js";
import { db } from "../../db/client.js";
import {
  creditsLedger,
  jobs,
  profiles,
  reportFiles,
  reportMarkers,
  reports,
  storageDeletions,
  studies,
} from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import { retryReport } from "../reports/index.js";
import {
  deleteExpiredStoppedUploads,
  dropUncheckedOriginals,
  listUncheckedReports,
} from "./retention.repo.js";
import { sweepIfDue } from "./retention.service.js";

const removed = vi.hoisted(() => new Set<string>());
vi.mock("../../lib/storage.js", () => ({
  remove: async (paths: string[]) => paths.forEach((path) => removed.add(path)),
}));

async function account() {
  const ownerUserId = randomUUID();
  const profileId = randomUUID();
  const cipher = await cipherFor(ownerUserId);
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId,
    name: cipher.encrypt("Test"),
    relation: "self",
    ancestry: "unknown",
  });
  return { ownerUserId, profileId, cipher };
}

test("the sweep fails and refunds paused reports and protects completed reports", async () => {
  const { ownerUserId, profileId, cipher } = await account();
  const paused = randomUUID();
  const done = randomUUID();
  const queued = randomUUID();
  const processing = randomUUID();
  const ids = [paused, done, queued, processing];
  const report = { profileId, sourceKind: "pdf" as const };
  await db.insert(reports).values([
    { ...report, id: paused, status: "paused" },
    { ...report, id: done, status: "done" },
    { ...report, id: queued, status: "queued" },
    { ...report, id: processing, status: "processing" },
  ]);
  await db.insert(creditsLedger).values({
    userId: ownerUserId,
    reportId: paused,
    delta: -1,
    reason: "upload",
  });
  const path = (id: string) => `${ownerUserId}/${id}/0.pdf`;
  await db.insert(reportFiles).values(
    ids.map((reportId) => ({
      reportId,
      storagePath: path(reportId),
      size: 1,
      mime: "application/pdf",
    })),
  );
  await db.insert(storageDeletions).values(
    ids.map((id) => ({
      storagePath: path(id),
      verifyAfter: sql`now() + interval '129 minutes'`,
    })),
  );

  await sweepIfDue();

  const rows = await db.select().from(reports).where(inArray(reports.id, ids));
  const failed = rows.find((row) => row.id === paused);
  expect(failed?.status).toBe("failed");
  expect(cipher.decrypt(failed?.error)).toBe(
    "We could not remove the ID page, so we deleted every file of this report. Upload the report again.",
  );
  const ledger = await db.select().from(creditsLedger).where(eq(creditsLedger.reportId, paused));
  expect(ledger.map((row) => row.delta).sort()).toEqual([-1, 1]);
  expect(rows.find((row) => row.id === queued)?.status).toBe("queued");
  expect(rows.find((row) => row.id === processing)?.status).toBe("processing");
  const files = await db.select().from(reportFiles).where(inArray(reportFiles.reportId, ids));
  expect(files).toHaveLength(4);
  for (const file of files) {
    expect(file.skipReason).toBe(file.reportId === done ? null : "identity");
    expect(removed.has(file.storagePath)).toBe(file.reportId !== done);
  }
});

const minute = 60_000;

async function failedRead(now = Date.now()) {
  const { ownerUserId, profileId, cipher } = await account();
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.userId, ownerUserId));
  });
  const id = randomUUID();
  const before = new Date(now - 60 * minute);
  await db.insert(reports).values({
    id,
    profileId,
    sourceKind: "pdf",
    status: "failed",
    error: cipher.encrypt("Read stopped"),
  });
  const file = (pageIndex: number) => ({
    reportId: id,
    storagePath: `${ownerUserId}/${id}/${pageIndex}.pdf`,
    pageIndex,
    size: 1,
    mime: "application/pdf",
  });
  await db
    .insert(reportFiles)
    .values([
      { ...file(0), pageClasses: ["lab_panel"] },
      ...[1, 2, 3, 4, 5].map(file),
      { ...file(6), skipReason: "duplicate" },
    ]);
  const job = (status: typeof jobs.$inferSelect.status, minutes: number, kind = "process_report") =>
    db.insert(jobs).values({
      kind,
      userId: ownerUserId,
      payload: { reportId: id },
      status,
      createdAt: new Date(now - 90 * minute),
      updatedAt: new Date(now - minutes * minute),
    });
  const drop = () => dropUncheckedOriginals(ownerUserId, id, before, uncheckedFilesMessage);
  const files = () =>
    db
      .select()
      .from(reportFiles)
      .where(eq(reportFiles.reportId, id))
      .orderBy(reportFiles.pageIndex);
  const error = async () => {
    const [row] = await db.select().from(reports).where(eq(reports.id, id));
    return cipher.decrypt(row?.error);
  };
  const expectKept = async () => {
    await drop();
    const reasons = (await files()).map((row) => row.skipReason);
    expect(reasons).toEqual([null, null, null, null, null, null, "duplicate"]);
    expect(await error()).toBe("Read stopped");
  };
  return { id, ownerUserId, job, before, files, error, drop, expectKept };
}

test("the sweep drops only files 2 to 6 and retry returns the upload instruction", async () => {
  const now = Date.now() + 61 * minute;
  const { id, ownerUserId, job, files, error } = await failedRead(now);
  await job("failed", 61);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await sweepIfDue();
  } finally {
    clock.mockRestore();
  }
  const rows = await files();
  const reasons = rows.map((row) => row.skipReason);
  expect(reasons).toEqual([null, ...Array(5).fill("identity"), "duplicate"]);
  expect(rows.map((row) => removed.has(row.storagePath))).toEqual([
    false,
    true,
    true,
    true,
    true,
    true,
    false,
  ]);
  const message =
    "We could not check every file for an ID page, so we deleted the unchecked files. Upload the report again.";
  expect(await error()).toBe(message);
  expect(problemText(message, "hi")).toMatch(/पहचान पत्र/);
  await expect(retryReport(ownerUserId, id)).rejects.toMatchObject({ status: 409, message });
});

test("a second failure does not restart the hour", async () => {
  const { id, job, before, drop, error } = await failedRead();
  await job("failed", 61);
  await job("failed", 1);
  expect((await listUncheckedReports(before)).map((row) => row.id)).toContain(id);
  await drop();
  expect(await error()).toBe(uncheckedFilesMessage);
});

test("a failed report loses unchecked files when its only job finished as done", async () => {
  const { id, job, before, drop, files } = await failedRead();
  await job("done", 80);
  expect((await listUncheckedReports(before)).map((row) => row.id)).toContain(id);
  await drop();
  expect((await files())[1]?.skipReason).toBe("identity");
});

test("only a finished read older than an hour qualifies", async () => {
  const { id, job, before, expectKept } = await failedRead();
  const other = await failedRead();
  await other.job("failed", 80);
  await job("failed", 80, "translate");
  await expectKept();
  await job("failed", 59);
  await expectKept();
  await job("failed", 60);
  expect((await listUncheckedReports(before)).map((row) => row.id)).not.toContain(id);
  await expectKept();
});

test.each(["queued", "running", "paused_budget"] as const)(
  "a %s job protects files even while the report still says failed",
  async (status) => {
    const { job, expectKept } = await failedRead();
    await job("failed", 61);
    await job(status, 1);
    await expectKept();
  },
);

test.each(["queued", "processing", "paused", "done"] as const)(
  "the locked sweep keeps files when a failed report becomes %s",
  async (status) => {
    const { id, job, expectKept } = await failedRead();
    await job("failed", 61);
    await db.update(reports).set({ status }).where(eq(reports.id, id));
    await expectKept();
  },
);

test("the sweep preserves the error if every file was checked before the lock", async () => {
  const { id, job, drop, error } = await failedRead();
  await job("failed", 61);
  await db
    .update(reportFiles)
    .set({ pageClasses: ["lab_panel"] })
    .where(eq(reportFiles.reportId, id));
  await drop();
  expect(await error()).toBe("Read stopped");
});

test("a failed report with saved patterns keeps its files", async () => {
  const { id, job, expectKept } = await failedRead();
  await job("failed", 61);
  await db.update(reports).set({ patterns: [] }).where(eq(reports.id, id));
  await expectKept();
});

test("an original already queued for ID removal keeps its own deadline", async () => {
  const { id, job, drop, files } = await failedRead();
  await job("failed", 61);
  const storagePath = (await files())[1]!.storagePath;
  await db.insert(storageDeletions).values({
    storagePath,
    verifyAfter: sql`now() + interval '180 minutes'`,
  });
  await drop();
  expect((await files())[1]).toMatchObject({ reportId: id, skipReason: null });
});

const stopped = {
  payload: {},
  age: 61,
  file: "identity",
  error: stoppedUploadMessage,
  result: "none",
};
const covered = { covered: ["a".repeat(64)] };

test.each([
  { ...stopped, name: "a checked file", file: "checked", kept: true },
  { ...stopped, name: "a covered checked file", payload: covered, file: "checked", kept: true },
  { ...stopped, name: "no file left", kept: false },
  { ...stopped, name: "no covered file left", payload: covered, kept: false },
  { ...stopped, name: "a recent stop", age: 59, kept: true },
  { ...stopped, name: "a retry", payload: { retried: true }, kept: true },
  { ...stopped, name: "a failure without a stop", error: "Read failed", kept: true },
  { ...stopped, name: "a marker", result: "marker", kept: true },
  { ...stopped, name: "a study with no file left", result: "study", kept: true },
])("the sweep handles $name after $age minutes (kept: $kept)", async (scenario) => {
  const { payload, age, file, error, result, kept } = scenario;
  const { ownerUserId, profileId } = await account();
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.userId, ownerUserId));
  });
  const now = Date.now();
  const reportId = randomUUID();
  await db.insert(reports).values({ id: reportId, profileId, sourceKind: "pdf", status: "failed" });
  const job = {
    kind: "process_report",
    userId: ownerUserId,
    status: "failed" as const,
    updatedAt: new Date(now - age * minute),
  };
  const retried = "retried" in payload;
  if (retried) {
    await db.insert(jobs).values({ ...job, payload: { reportId }, error });
  }
  await db.insert(jobs).values({
    ...job,
    payload: { reportId, ...payload },
    error: retried ? "Read failed" : error,
  });
  const storagePath = `${ownerUserId}/${reportId}/0.pdf`;
  const [row] = await db
    .insert(reportFiles)
    .values({
      reportId,
      storagePath,
      mime: "application/pdf",
      size: 1,
      pageClasses: file === "checked" ? ["lab_panel"] : null,
      skipReason: file === "identity" ? "identity" : null,
    })
    .returning({ id: reportFiles.id });
  if (result === "marker") {
    await db.insert(reportMarkers).values({ reportId, rawName: "Test" });
  }
  if (result === "study") {
    await db
      .insert(studies)
      .values({ reportId, reportFileId: row!.id, kind: "other", pageIndex: 0 });
  }

  await deleteExpiredStoppedUploads(stoppedUploadMessage, new Date(now - 60 * minute));

  expect(await db.$count(reports, eq(reports.id, reportId))).toBe(kept ? 1 : 0);
  if (!kept) {
    expect(await db.$count(storageDeletions, eq(storageDeletions.storagePath, storagePath))).toBe(
      1,
    );
  }
});
