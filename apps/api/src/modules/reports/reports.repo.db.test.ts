import { openFindingFallback } from "@mediwise/engine";
import { type PageClass, reportStatuses } from "@mediwise/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, onTestFinished, test, vi } from "vitest";
import { db } from "../../db/client.js";
import {
  creditsLedger,
  episodes,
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
import * as storage from "../../lib/storage.js";
import { stepUsage } from "../extraction/index.js";
import { listFindings } from "../findings/index.js";
import { removeDetectedLinks } from "../links/index.js";
import { sweepIfDue } from "../retention/index.js";
import { createShare, getSharedExport } from "../shares/index.js";
import { queueStorageDeletion, releaseReservation } from "../storage-deletions/index.js";
import { emptyResultFiles, studyClasses } from "./reports.pages.js";
import {
  dropReportFile,
  findDetailById,
  findReportById,
  findReportInsights,
  findTitleFacts,
  insertDraftReport,
  listProfileFileHashes,
  listReportFiles,
  listReportsByProfile,
  listReportSiblings,
  requeueFailedReport,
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

test("a retry cannot queue a report if retention dropped a file before the lock", async () => {
  const { userId, id } = await draft();
  await db.update(reports).set({ status: "failed" }).where(eq(reports.id, id));
  await db.update(reportFiles).set({ skipReason: "identity" }).where(eq(reportFiles.reportId, id));
  await requeueFailedReport(userId, id, () => {});
  expect((await rawReport(id)).status).toBe("failed");
});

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
  expect(await dropReportFile(file!.id, oldPath)).toBe(false);
  await releaseReservation(storagePath);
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

  expect(await deleteReportById(userId, id)).toEqual({ deletedCount: 1 });
  expect(await listProfileFileHashes(profileId, third)).toEqual([]);
  expect((await listReportFiles(second))[0]).toMatchObject({
    skipReason: "duplicate",
    hasStoredCopy: false,
  });
});

async function processingUpload(
  userId: string,
  profileId: string,
  hashes: readonly (string | null)[],
  classes: (PageClass[] | null)[] = hashes.map<PageClass[] | null>((hash) => {
    if (hash === null) return null;
    if (hash === "bill") return ["other"];
    if (hash === "film") return ["raw_image"];
    if (hash === "blankStudy") return ["imaging_report"];
    if (hash === "blankMixed") return ["lab_panel", "imaging_report"];
    return ["lab_panel"];
  }),
  mode: "running" | "queued" | "operator" = "running",
) {
  const id = randomUUID();
  let jobId: string = randomUUID();
  onTestFinished(async () => {
    await db.delete(jobs).where(sql`${jobs.payload}->>'reportId' = ${id}`);
    await db.delete(creditsLedger).where(eq(creditsLedger.reportId, id));
  });
  const status = mode === "queued" ? "queued" : "processing";
  await db.insert(reports).values({ id, profileId, sourceKind: "pdf", status });
  const fileIds = hashes.map(() => randomUUID());
  await db.insert(reportFiles).values(
    hashes.map((sha256, pageIndex) => ({
      id: fileIds[pageIndex]!,
      reportId: id,
      storagePath: `${userId}/${id}/${pageIndex}.pdf`,
      mime: "application/pdf",
      size: 1,
      pageIndex,
      sha256,
      pageClasses: classes[pageIndex] ?? null,
    })),
  );
  const debit = async () => {
    await db.insert(creditsLedger).values({ userId, reportId: id, reason: "upload", delta: -1 });
  };
  if (mode === "running") await debit();
  if (mode !== "operator") {
    await db.insert(jobs).values({
      id: jobId,
      kind: "process_report",
      userId,
      payload: { reportId: id, userId },
      status: mode,
      attempts: mode === "queued" ? 0 : 1,
    });
  }
  const labFiles = fileIds.filter((_, i) => classes[i]?.includes("lab_panel"));
  const studyFiles = fileIds.flatMap((fileId, i) =>
    classes[i]?.some((page) => studyClasses.has(page)) ? [{ fileId }] : [],
  );
  const markerFiles = new Set<string | null>(
    fileIds.filter((_, i) => classes[i]?.includes("lab_panel") && !hashes[i]?.startsWith("blank")),
  );
  if (hashes.includes("blankInvalid")) markerFiles.add(null);
  const save = (charged = true, missingPage?: string) => {
    const citations = new Set(markerFiles);
    if (missingPage) {
      citations.delete(fileIds[hashes.indexOf(missingPage)]!);
      citations.add(null);
    }
    const emptyFiles = emptyResultFiles(labFiles, citations, studyFiles, []);
    const job = charged ? jobId : undefined;
    return saveReportResult(
      id,
      { score: 80 },
      [],
      [],
      [],
      [],
      [],
      [],
      undefined,
      job,
      removeDetectedLinks,
      [],
      emptyFiles,
    );
  };
  const reasons = async () => (await listReportFiles(id)).map((file) => file.skipReason);
  const fail = () => updateReportStatus(id, "failed", null, () => false, [id]);
  const balance = async () => {
    const rows = await db.select().from(creditsLedger).where(eq(creditsLedger.reportId, id));
    return rows.reduce((total, row) => total + row.delta, 0);
  };
  const reclaim = async () => {
    await db.update(jobs).set({ attempts: 2 }).where(eq(jobs.id, jobId));
    const claim = { id: jobId, attempts: 2 };
    expect(
      await updateReportStatus(id, "processing", null, undefined, [], undefined, claim, jobId),
    ).toBe("updated");
  };
  const start = async () => {
    const [next] = await db
      .update(jobs)
      .set({ status: "running", attempts: 1 })
      .where(and(eq(jobs.status, "queued"), sql`${jobs.payload}->>'reportId' = ${id}`))
      .returning({ id: jobs.id });
    jobId = next!.id;
    await debit();
    await updateReportStatus(id, "processing");
  };
  const retry = async (interrupted = false, beforeRetry?: () => Promise<void>) => {
    await fail();
    if (!interrupted) await db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, jobId));
    await beforeRetry?.();
    await requeueFailedReport(userId, id, () => {});
    await start();
  };
  const remove = async () => {
    const result = await deleteReportById(userId, id);
    expect(result.deletedCount).toBe(1);
  };
  return { id, save, reasons, fail, balance, reclaim, retry, remove, start };
}

const panel = ["s", "new"];
const partial = ["s", "blank", "bill"];
const twin = ["s"];

test.each([
  ["twin during re-read", ["a"], ["a"], -1],
  ["subset during re-read", ["a", "b"], ["a"], -1],
  ["free copy carries coverage", ["a"], ["a"], -1],
  ["free copy carries coverage after job retention", ["a"], ["a"], -1],
  ["free copy without coverage", ["a"], ["a", "blank"], -2],
  ["covered b and missing page for new c", ["b"], ["b", "c"], -1],
  ["junk file fails after twin saves", panel, twin, -1],
  ["interrupted pair", ["a", "b"], ["a", "blank1"], -2],
  ["empty mixed PDF", twin, ["s", "blankMixed"], -1],
  ["invalid page", twin, ["s", "blankInvalid"], -1],
  ["fail then delete then retry", twin, twin, -1],
  ["delete while waiting", twin, twin, -1],
  ["held twin", twin, twin, -1],
  ["empty study", ["blankStudy"], twin, 0],
  ["unattributed new markers", ["blankInvalid", "blank"], twin, -1],
  ["same files", ["a", "b"], ["a", "b"], -1],
  ["bill second", ["a"], ["a", "bill"], -1],
  ["bill first", ["a", "bill"], ["a"], -1],
  ["subset first", ["a"], ["a", "b"], -2],
  ["superset first", ["a", "b"], ["a"], -1],
  ["partial overlap", ["a", "b"], ["b", "c"], -2],
  ["unknown extra file", ["a"], ["a", null], -2],
  ["failed holder", ["a", "b"], ["a"], -1],
  ["operator save", ["a", "b"], ["a"], -1],
  ["unclassified holder", twin, ["s", null], -1],
  ["partly read holder", twin, ["s", null], -1],
  ["combined holders", ["a"], ["a", "b"], -3],
  ["first finishes first", panel, partial, -1],
  ["second finishes first", panel, partial, -2],
  ["concurrent workers", ["s", "blank2"], partial, -1],
  ["delete first", twin, twin, -1],
  ["delete second", twin, twin, -1],
  ["delete during save", twin, twin, -1],
  ["delete during re-read", twin, twin, -1],
  ["delete second before new result", panel, ["s", "blank"], -2],
  ["delete then retry", twin, twin, -1],
  ["retry while old job is running", twin, twin, -1],
  ["shared film", ["film", "new"], ["film", "blank"], -2],
  ["two subsets after pair", ["a", "b", "new"], ["a", "blank1"], -1],
  ["two subsets before pair", ["a", "b", "new"], ["a", "blank1"], -3],
  ["different blanks", ["s", "blankX"], ["s", "blankY"], -1],
  ["subset before blank", twin, ["s", "blank"], -1],
  ["bill after failure", twin, panel, -1],
  ["later failure", partial, panel, -1],
  ["failed before save", twin, partial, -1],
  ["deleted before read", twin, partial, -1],
  ["new result", twin, panel, -2],
  ["late match", twin, [null], -1],
  ["late mismatch", twin, [null], -2],
  ["two deletions and repeated saves", ["a"], ["b"], -2],
] as const)("the net charge is correct for %s", async (scenario, first, second, expected) => {
  const { userId, profileId } = await draft();
  const upload = (files: readonly (string | null)[]) => processingUpload(userId, profileId, files);
  const x = await upload(first);
  switch (scenario) {
    case "new result":
      expect(await x.save()).toBe(true);
      break;
    case "twin during re-read":
    case "subset during re-read":
    case "delete during re-read":
      expect(await x.save()).toBe(true);
      await db
        .update(jobs)
        .set({ status: "done" })
        .where(sql`${jobs.payload}->>'reportId' = ${x.id}`);
      await db
        .update(reports)
        .set({ status: "processing", patterns: [] })
        .where(eq(reports.id, x.id));
      break;
  }
  const waiting = [
    "held twin",
    "delete while waiting",
    "free copy carries coverage",
    "free copy carries coverage after job retention",
  ];
  const y = await processingUpload(
    userId,
    profileId,
    second,
    scenario === "unclassified holder" ? [null, null] : undefined,
    scenario === "operator save" ? "operator" : waiting.includes(scenario) ? "queued" : "running",
  );
  const save = async (read: typeof x) => expect(await read.save()).toBe(true);

  switch (scenario) {
    case "twin during re-read":
    case "subset during re-read":
      expect(await listProfileFileHashes(profileId, y.id)).toContain("a");
      expect(await y.save()).toBe("duplicate");
      expect(await listReportFiles(y.id)).toMatchObject([
        { skipReason: "duplicate", hasStoredCopy: true },
      ]);
      await y.fail();
      break;
    case "free copy carries coverage":
    case "free copy carries coverage after job retention":
    case "free copy without coverage": {
      await save(x);
      if (waiting.includes(scenario)) {
        await x.remove();
        await y.start();
        await save(y);
      } else {
        await save(y);
        await x.remove();
      }
      expect(await y.balance()).toBe(0);
      const expire = scenario === "free copy carries coverage after job retention";
      const savedJob = sql`${jobs.payload}->>'reportId' = ${y.id}`;
      await db
        .update(jobs)
        .set({
          status: "done",
          ...(expire && { updatedAt: sql`now() - interval '45 days'` }),
        })
        .where(savedJob);
      if (expire) {
        const remove = vi.spyOn(storage, "remove").mockResolvedValue([]);
        onTestFinished(() => remove.mockRestore());
        expect(await db.$count(jobs, savedJob)).toBe(1);
        await sweepIfDue();
        expect(await db.$count(jobs, savedJob)).toBe(1);
      }
      const z = await processingUpload(userId, profileId, ["a"], undefined, "queued");
      await y.remove();
      await z.start();
      await save(z);
      expect(await z.balance()).toBe(scenario === "free copy without coverage" ? -1 : 0);
      break;
    }
    case "covered b and missing page for new c":
      await save(x);
      await x.remove();
      expect(await y.save(true, "c")).toBe(true);
      expect(await y.balance()).toBe(0);
      break;
    case "junk file fails after twin saves":
      await save(y);
      expect(await y.balance()).toBe(-1);
      await x.fail();
      break;
    case "interrupted pair":
      await save(y);
      await save(await upload(["b", "blank2"]));
      await x.fail();
      break;
    case "empty mixed PDF":
    case "invalid page":
      await save(x);
      await save(y);
      break;
    case "empty study":
    case "unattributed new markers":
      await save(x);
      await y.fail();
      break;
    case "fail then delete then retry":
      await save(x);
      await y.retry(false, x.remove);
      await save(y);
      break;
    case "delete while waiting":
      await save(x);
      await x.remove();
      await y.start();
      await save(y);
      break;
    case "held twin":
      await save(x);
      await y.start();
      expect(await y.save()).toBe("duplicate");
      await y.fail();
      break;
    case "unclassified holder":
    case "partly read holder":
      if (scenario === "unclassified holder") {
        await db.update(reports).set({ status: "queued" }).where(eq(reports.id, y.id));
      }
      await save(x);
      expect(await x.balance()).toBe(-1);
      await y.fail();
      break;
    case "combined holders": {
      await save(x);
      const larger = await upload(["b", "c", "d"]);
      await save(y);
      expect(await y.balance()).toBe(-1);
      await save(larger);
      break;
    }
    case "first finishes first":
    case "second finishes first":
    case "concurrent workers":
      await Promise.all([x.reclaim(), y.reclaim()]);
      if (scenario === "concurrent workers") await Promise.all([save(x), save(y)]);
      else {
        const order = scenario === "first finishes first" ? [x, y] : [y, x];
        for (const read of order) await save(read);
      }
      if (scenario !== "concurrent workers") expect(await x.balance()).toBe(-1);
      break;
    case "delete second":
    case "delete second before new result":
      await save(y);
      await y.remove();
      await x.reclaim();
      await save(x);
      break;
    case "delete during save": {
      await save(x);
      const [result] = await Promise.all([y.save(), x.remove()]);
      if (result === "duplicate") await y.fail();
      else expect(result).toBe(true);
      break;
    }
    case "delete during re-read":
      await x.remove();
      await save(y);
      break;
    case "delete first":
    case "delete then retry":
    case "retry while old job is running":
    case "late match":
    case "late mismatch":
      await save(x);
      await x.remove();
      if (scenario === "retry while old job is running") await y.retry(true);
      else if (scenario === "delete then retry") await y.retry();
      else await y.reclaim();
      if (second[0] === null) {
        const sha256 = scenario === "late match" ? "s" : "different";
        await db
          .update(reportFiles)
          .set({ sha256, pageClasses: ["lab_panel"] })
          .where(eq(reportFiles.reportId, y.id));
      }
      await save(y);
      break;
    case "two subsets after pair":
      await save(x);
      await save(y);
      await save(await upload(["b", "blank2"]));
      break;
    case "shared film":
    case "two subsets before pair":
      await save(y);
      if (scenario === "two subsets before pair") await save(await upload(["b", "blank2"]));
      await save(x);
      break;
    case "different blanks":
    case "subset before blank":
      await save(x);
      await save(y);
      break;
    case "bill after failure":
    case "later failure":
      await save(x);
      await y.fail();
      if (scenario === "bill after failure") await save(await upload(["s", "bill"]));
      break;
    case "failed before save":
      await x.fail();
      await save(y);
      break;
    case "deleted before read":
    case "new result":
      if (scenario === "deleted before read") {
        await db.update(reports).set({ status: "queued" }).where(eq(reports.id, x.id));
      }
      await x.remove();
      await save(y);
      break;
    case "two deletions and repeated saves": {
      await save(x);
      await save(y);
      const both = await upload(["a", "b"]);
      await Promise.all([x.remove(), y.remove()]);
      const results = await Promise.all([both.save(), both.save()]);
      expect(results).toEqual(expect.arrayContaining(["skipped", true]));
      expect(await both.balance()).toBe(0);
      break;
    }
    case "operator save":
      await save(x);
      expect(await y.save(false)).toBe(true);
      expect(await y.reasons()).toEqual([null]);
      expect(await y.balance()).toBe(0);
      break;
    default: {
      const firstBalance = scenario === "failed holder" ? 0 : -1;
      const secondOutcome = ["same files", "bill first", "superset first"].includes(scenario)
        ? "duplicate"
        : scenario === "bill second"
          ? 0
          : -1;
      if (scenario === "failed holder") await x.fail();
      else expect(await x.save()).toBe(true);
      expect(await x.balance()).toBe(firstBalance);
      if (scenario !== "failed holder") expect((await rawReport(x.id)).status).toBe("done");
      expect(await x.reasons()).toEqual(first.map(() => null));

      const result = await y.save();
      if (secondOutcome === "duplicate") {
        expect(result).toBe("duplicate");
        expect(await y.balance()).toBe(-1);
        expect(await y.save()).toBe("duplicate");
        expect(await y.reasons()).toEqual(second.map(() => "duplicate"));
        expect(await rawReport(y.id)).toMatchObject({ status: "processing", score: null });
        await y.fail();
      } else {
        expect(result).toBe(true);
        expect(await y.reasons()).toEqual(second.map(() => null));
        expect(await rawReport(y.id)).toMatchObject({ status: "done", score: 80 });
      }
      expect(await x.balance()).toBe(firstBalance);
      expect(await y.balance()).toBe(secondOutcome === "duplicate" ? 0 : secondOutcome);
    }
  }
  const rows = await db.select().from(creditsLedger).where(eq(creditsLedger.userId, userId));
  expect(rows.reduce((total, row) => total + row.delta, 0)).toBe(expected);
});

test("a duplicate loses automatic links but keeps user and dismissed links", async () => {
  const { userId, profileId } = await draft();
  const first = await processingUpload(userId, profileId, ["a"]);
  const second = await processingUpload(userId, profileId, ["a"]);
  expect(await first.save()).toBe(true);
  const other = randomUUID();
  await db.insert(reports).values({ id: other, profileId, sourceKind: "pdf", status: "done" });
  const pair = { earlierReportId: first.id, laterReportId: second.id, kind: "repeat" as const };
  const detected = { ...pair, createdBy: "detector" as const, state: "confirmed" as const };
  await db
    .insert(reportLinks)
    .values([
      detected,
      { ...detected, earlierReportId: second.id, laterReportId: other },
      { ...detected, earlierReportId: other, state: "dismissed" },
      { ...detected, earlierReportId: second.id, laterReportId: first.id, createdBy: "user" },
    ]);

  expect(await second.save()).toBe("duplicate");
  const links = await db
    .select()
    .from(reportLinks)
    .where(inArray(reportLinks.earlierReportId, [first.id, second.id, other]));
  expect(links.map((link) => link.state).sort()).toEqual(["confirmed", "dismissed"]);
  expect(links.find((link) => link.state === "confirmed")?.createdBy).toBe("user");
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

test("page classes commit with the result and preserve a lab omitted from the update", async () => {
  const { id } = await draft();
  const [file] = await db
    .update(reportFiles)
    .set({ labName: "Sample Lab", sha256: "old", pageClasses: ["other"] })
    .where(eq(reportFiles.reportId, id))
    .returning();
  const read = () => db.select().from(reportFiles).where(eq(reportFiles.reportId, id));
  const updates: Parameters<typeof saveReportResult>[7] = [
    { id: file!.id, sha256: "new", pageClasses: ["raw_image"] },
  ];
  const row = { id: randomUUID(), reportId: id, rawName: "Sample" };
  await expect(saveReportResult(id, {}, [row, row], [], [], [], [], updates)).rejects.toThrow();
  expect(await read()).toEqual([file]);
  expect(await saveReportResult(id, {}, [], [], [], [], [], updates)).toBe(true);
  expect(await read()).toEqual([{ ...file, ...updates[0] }]);
});

test.each([true, false])(
  "a share keeps age empty when a second report supplies a birth date (approximate %s)",
  async (approximate) => {
    const { userId, profileId, id } = await draft();
    expect(await saveReportResult(id, { collectedAt: "2025-02-01" }, [], [], [])).toBe(true);
    const { token } = await createShare(userId, id, 7);
    expect((await getSharedExport(token)).person.age).toBeNull();

    const otherId = randomUUID();
    await db.insert(reports).values({ id: otherId, profileId, sourceKind: "pdf" });
    const birth = { dateOfBirth: "1999-04-22", approximate };
    const result = { collectedAt: "2025-04-22", birth };
    expect(await saveReportResult(otherId, result, [], [], [])).toBe(true);
    expect((await getSharedExport(token)).person.age).toBeNull();
  },
);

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
  return { userId, profileId, id, addComparison };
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

test.each([
  { choice: "the newer upload within a millisecond", tied: false },
  { choice: "the larger report id when upload times match", tied: true },
])("deletion compares against $choice", async ({ tied }) => {
  const { userId, profileId, id } = await draft();
  const cipher = await cipherFor(userId);
  const current = randomUUID();
  const ids = [randomUUID(), randomUUID()].sort();
  const selected = ids[tied ? 1 : 0]!;
  const other = ids[tied ? 0 : 1]!;
  const report = { profileId, sourceKind: "pdf" as const, status: "done" as const };
  const earlier = { ...report, collectedAt: "2024-03-10" };
  const first = sql`timestamptz '2024-03-10 10:00:00.123100+00'`;
  const second = sql`timestamptz '2024-03-10 10:00:00.123900+00'`;
  await db
    .update(reports)
    .set({ status: "done", collectedAt: "2024-09-10" })
    .where(eq(reports.id, id));
  await db.insert(reports).values([
    { ...earlier, id: other, createdAt: first },
    { ...earlier, id: selected, createdAt: tied ? first : second },
    {
      ...report,
      id: current,
      collectedAt: "2025-02-10",
      doctorQuestions: cipher.encryptJson(["Why did my blood pressure rise from 130 mmHg?"]),
    },
  ]);
  const marker = {
    markerKey: "systolic_bp",
    rawName: "Systolic blood pressure",
    unit: "mmHg",
    status: "watch" as const,
    calibratedHigh: 119,
  };
  await db.insert(reportMarkers).values([
    { ...marker, reportId: other, value: 138 },
    { ...marker, reportId: selected, value: 132 },
    { ...marker, reportId: id, value: 130 },
    { ...marker, reportId: current, value: 138 },
  ]);
  await db.insert(findings).values({
    reportId: current,
    kind: "change",
    severity: "watch",
    title: cipher.encrypt("Systolic blood pressure rose from 130 mmHg"),
    body: cipher.encrypt("It increased to 138 mmHg."),
    citedKeys: ["systolic_bp"],
    citedStudyIds: [],
    rank: 0,
  });

  await deleteReportById(userId, id);

  expect(await listFindings(current)).toMatchObject([
    {
      kind: "change",
      severity: "watch",
      title: expect.stringMatching(/worsening: 132 mmHg.*138 mmHg/),
    },
  ]);
  const row = await rawReport(current);
  expect(cipher.decryptJson<string[]>(row.doctorQuestions)).toEqual([
    expect.stringContaining("went from 132 mmHg to 138 mmHg"),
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

test("deleting a stopped re-read clears the year review intro and rewrites comparisons", async () => {
  const { userId, profileId, id, addComparison } = await comparisonReports();
  const other = await addComparison("2025-02-10", 10.23);
  const text = (await cipherFor(userId)).encryptJson({ hash: "h", sentences: ["One visit."] });
  await db.update(profiles).set({ yearReviewIntro: text }).where(eq(profiles.id, profileId));
  await db.update(reports).set({ status: "processing", patterns: [] }).where(eq(reports.id, id));
  const jobId = randomUUID();
  await db.insert(jobs).values({
    id: jobId,
    userId,
    kind: "process_report",
    payload: { reportId: id, userId },
    status: "done",
  });
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.id, jobId));
  });

  expect(await deleteReportById(userId, id)).toEqual({ deletedCount: 1 });
  expect(await listFindings(other)).toMatchObject([{ kind: "risk", citedKeys: ["tsh"] }]);
  expect((await findReportInsights(other))?.doctorQuestions).toEqual([
    expect.stringContaining("is 10.23"),
  ]);
  const [profile] = await db.select().from(profiles).where(eq(profiles.id, profileId));
  expect(profile!.yearReviewIntro).toBeNull();
});

async function reportWithText() {
  const { userId, profileId, id } = await draft();
  const other = await draft();
  const text = (await cipherFor(userId)).encryptJson({ hash: "h", sentences: ["One visit."] });
  const row = { profileId, name: "May", startedOn: "2025-05-01", summary: text };
  const [source, kept] = await db.insert(episodes).values([row, row]).returning();
  await db
    .update(profiles)
    .set({ yearReviewIntro: text })
    .where(inArray(profiles.id, [profileId, other.profileId]));
  const intro = async (key: string) =>
    (await db.select().from(profiles).where(eq(profiles.id, key)))[0]!.yearReviewIntro;
  const summary = async (key: string) =>
    (await db.select().from(episodes).where(eq(episodes.id, key)))[0]!.summary;
  const [read] = await db
    .insert(reports)
    .values({ profileId, episodeId: source!.id, status: "done", sourceKind: "pdf" })
    .returning();

  return { userId, profileId, id, other, text, source, kept, intro, summary, read };
}

test("a failed re-read rolls back marker replacement and summary clearing", async () => {
  const { profileId, text, source, intro, summary, read } = await reportWithText();
  const reportId = read!.id;
  const original = await db.insert(reportMarkers).values({ reportId, rawName: "Old" }).returning();
  const row = { id: randomUUID(), reportId, rawName: "New" };

  await expect(saveReportResult(reportId, {}, [row, row], [], [])).rejects.toThrow();

  const markers = await db.select().from(reportMarkers).where(eq(reportMarkers.reportId, reportId));
  expect(markers).toEqual(original);
  expect(await intro(profileId)).toBe(text);
  expect(await summary(source!.id)).toBe(text);
});

test("a skipped read keeps text and a saved read clears only its episode and profile", async () => {
  const { profileId, other, text, source, kept, intro, summary, read } = await reportWithText();
  const save = (skip: boolean) =>
    saveReportResult(read!.id, { score: 80 }, [], [], [], [], [], [], () => skip);

  expect(await save(true)).toBe("skipped");
  expect(await intro(profileId)).toBe(text);
  expect(await summary(source!.id)).toBe(text);
  expect(await save(false)).toBe(true);
  expect(await intro(profileId)).toBeNull();
  expect(await summary(source!.id)).toBeNull();
  expect(await summary(kept!.id)).toBe(text);
  expect(await intro(other.profileId)).toBe(text);
});

test("deleting a draft keeps text and deleting a read report clears only its episode and profile", async () => {
  const { userId, profileId, id, other, text, source, kept, intro, summary, read } =
    await reportWithText();
  await deleteReportById(userId, id);
  expect(await intro(profileId)).toBe(text);
  expect(await summary(source!.id)).toBe(text);
  await deleteReportById(userId, read!.id);
  expect(await intro(profileId)).toBeNull();
  expect(await summary(source!.id)).toBeNull();
  expect(await summary(kept!.id)).toBe(text);
  expect(await intro(other.profileId)).toBe(text);
});
