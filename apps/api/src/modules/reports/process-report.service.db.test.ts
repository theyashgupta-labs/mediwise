import { and, eq, inArray, like, lte, or, sql } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { afterAll, expect, inject, onTestFinished, test, vi } from "vitest";
import { AppError } from "../../common/errors.js";
import { pdfTrimFailureMessage } from "../../common/problem-copy.js";
import { db } from "../../db/client.js";
import { storageDeadline, visitDate } from "../../db/fragments.js";
import {
  deletionLog,
  episodes,
  jobs,
  profiles,
  reportFiles,
  reportMarkers,
  reports,
  storageDeletions,
  studies,
  userKeys,
} from "../../db/schema.js";
import { cipherFor, forgetUserKey } from "../../db/user-keys.js";
import * as pdfPages from "../../lib/pdf-pages.js";
import { pdfPageTexts } from "../../lib/poppler.js";
import * as storage from "../../lib/storage.js";
import * as classification from "../classification/index.js";
import { reportUsage } from "../extraction/index.js";
import { queueStorageDeletion } from "../storage-deletions/index.js";
import { failReport, processReport, readFailureMessage } from "./process-report.service.js";
import {
  findReportById,
  findReportSections,
  listReportFiles,
  swapReportFile,
} from "./reports.repo.js";
import { getReportDetail, retryReport } from "./reports.service.js";

vi.hoisted(() => {
  const local = inject("supabase");
  vi.stubEnv("SUPABASE_URL", local.url);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", local.serviceRoleKey);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

async function queuedReport(sourceKind: "pdf" | "photos") {
  const userId = randomUUID();
  const profileId = randomUUID();
  const reportId = randomUUID();
  const paths: string[] = [reportId];
  const userIdHash = createHash("sha256").update(userId).digest("hex");
  onTestFinished(async () => {
    await db.delete(profiles).where(eq(profiles.id, profileId));
    await db
      .delete(storageDeletions)
      .where(
        or(
          inArray(storageDeletions.storagePath, paths),
          like(storageDeletions.storagePath, `${userId}/${reportId}/%`),
        ),
      );
    await db.delete(userKeys).where(eq(userKeys.userId, userId));
    await db.delete(deletionLog).where(eq(deletionLog.userIdHash, userIdHash));
    forgetUserKey(userId);
  });
  const cipher = await cipherFor(userId);
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: cipher.encrypt("Test"),
    relation: "self",
    ancestry: "unknown",
  });
  await db.insert(reports).values({ id: reportId, profileId, sourceKind });
  return { userId, profileId, reportId, userIdHash, paths };
}

/** A classified film reaches the result save without a network request or lab extraction. */
async function film() {
  const { userId, profileId, reportId, userIdHash, paths } = await queuedReport("photos");
  const image = await sharp({
    create: { width: 20, height: 20, channels: 3, background: "white" },
  })
    .jpeg()
    .toBuffer();
  await db.insert(reportFiles).values({
    reportId,
    mime: "image/jpeg",
    storagePath: reportId,
    size: image.length,
    pageClasses: ["raw_image"],
  });
  const markDeleted = () =>
    db.insert(deletionLog).values({
      userIdHash,
      scope: "account",
      counts: { profiles: 1, reports: 1, files: 1 },
    });
  const read = async () => {
    const [report] = await db.select().from(reports).where(eq(reports.id, reportId));
    return report;
  };
  const download = vi.spyOn(storage, "download").mockResolvedValue(image);
  onTestFinished(() => {
    download.mockRestore();
  });
  return { userId, profileId, reportId, image, markDeleted, read, paths };
}

const deletedMessage =
  "We could not remove the ID page, so we deleted every file of this report. Upload the report again.";

test.each(["trim", "upload", "untrimmable PDF"])(
  "the last failed %s removes the original PDF and explains why the report failed",
  async (step) => {
    const { userId, reportId } = await queuedReport("pdf");
    const storagePath = `${userId}/${reportId}/0.pdf`;
    const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
    await storage.ensureReportsBucket();
    await storage.upload(storagePath, pdf, "application/pdf");
    onTestFinished(async () => {
      await storage.remove([storagePath]);
    });
    await db.insert(reportFiles).values({
      reportId,
      storagePath,
      mime: "application/pdf",
      size: pdf.length,
    });
    const classify = vi
      .spyOn(classification, "classifyPages")
      .mockResolvedValue(["raw_image", "identity_document"]);
    const untrimmable = step === "untrimmable PDF";
    const failure = untrimmable ? new AppError(422, pdfTrimFailureMessage) : new Error(step);
    const failedStep =
      step === "upload"
        ? vi.spyOn(storage, "upload").mockRejectedValue(failure)
        : vi.spyOn(pdfPages, "keepPdfPages").mockRejectedValue(failure);
    onTestFinished(() => {
      classify.mockRestore();
      failedStep.mockRestore();
    });
    const attempts = untrimmable ? 1 : 3;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      await expect(processReport(reportId, reportUsage(), false, "job")).rejects.toBe(failure);
      if (attempt < attempts) expect(await storage.download(storagePath)).toEqual(pdf);
    }
    await failReport(reportId, failure);
    await expect(storage.download(storagePath)).rejects.toBeDefined();
    expect(await findReportById(userId, reportId)).toMatchObject({
      status: "failed",
      canRetry: false,
      error: untrimmable ? pdfTrimFailureMessage : deletedMessage,
    });
    expect(await listReportFiles(reportId)).toMatchObject([
      { skipReason: "identity", pageClasses: null },
    ]);
    await expect(retryReport(userId, reportId)).rejects.toMatchObject({
      status: 409,
      message: untrimmable ? pdfTrimFailureMessage : deletedMessage,
    });
    await expect(processReport(reportId, reportUsage())).rejects.toMatchObject({
      status: 422,
      message: deletedMessage,
    });
  },
  30_000,
);

test("a PDF without ID pages keeps its original file after extraction fails", async () => {
  const { userId, reportId } = await queuedReport("pdf");
  const storagePath = `${userId}/${reportId}/0.pdf`;
  const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
  await db.insert(reportFiles).values({
    reportId,
    storagePath,
    size: pdf.length,
    mime: "application/pdf",
  });
  const failure = new Error("Extraction interrupted");
  const download = vi.spyOn(storage, "download").mockResolvedValue(pdf);
  const classify = vi
    .spyOn(classification, "classifyPages")
    .mockResolvedValue(["lab_panel", "raw_image"]);
  const extraction = await import("../extraction/index.js");
  const extract = vi.spyOn(extraction, "extractReport").mockRejectedValue(failure);
  onTestFinished(() => {
    download.mockRestore();
    classify.mockRestore();
    extract.mockRestore();
  });
  await expect(processReport(reportId, reportUsage())).rejects.toBe(failure);
  await failReport(reportId, failure);
  const markers = await db
    .select()
    .from(storageDeletions)
    .where(eq(storageDeletions.storagePath, storagePath));
  expect(markers).toHaveLength(0);
  expect(await listReportFiles(reportId)).toMatchObject([{ storagePath, skipReason: null }]);
  expect((await findReportById(userId, reportId))?.error).not.toBe(deletedMessage);
  expect((await getReportDetail(userId, reportId)).canRetry).toBe(true);
});

test("a trim failure without a dropped original still permits retry", async () => {
  const { userId, reportId } = await queuedReport("pdf");
  await db.insert(reportFiles).values({
    reportId,
    storagePath: `${userId}/${reportId}/0.pdf`,
    mime: "application/pdf",
    size: 1,
  });
  await failReport(reportId, new AppError(422, pdfTrimFailureMessage));
  expect(await getReportDetail(userId, reportId)).toMatchObject({
    error: pdfTrimFailureMessage,
    canRetry: true,
  });
  expect(await listReportFiles(reportId)).toMatchObject([{ skipReason: null }]);
});

test("only a current claim can discard the original after a worker crash", async () => {
  const { userId, reportId } = await queuedReport("pdf");
  const storagePath = `${userId}/${reportId}/0.pdf`;
  const file = { reportId, size: 1, mime: "application/pdf" };
  const prefix = `${userId}/${reportId}/`;
  const classified = prefix + "1.pdf";
  const unread = prefix + "2.pdf";
  await db.insert(reportFiles).values([
    { ...file, storagePath },
    { ...file, storagePath: classified, pageClasses: ["lab_panel"], pageIndex: 1 },
    { ...file, storagePath: unread, pageIndex: 2 },
    { ...file, storagePath: prefix + "3.pdf", pageIndex: 3, skipReason: "duplicate" },
  ]);
  await queueStorageDeletion(storagePath, { untrimmed: true });

  const crash = new Error("Worker stopped");
  const id = randomUUID();
  await db.insert(jobs).values({
    id,
    userId,
    kind: "process_report",
    payload: { reportId },
    status: "running",
    attempts: 4,
  });
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.id, id));
  });
  await failReport(reportId, crash, { id, attempts: 3 });
  expect((await listReportFiles(reportId))[0]?.skipReason).toBeNull();
  await db.update(reports).set({ status: "done" }).where(eq(reports.id, reportId));
  await failReport(reportId, crash, { id, attempts: 4 });
  expect((await listReportFiles(reportId))[0]?.skipReason).toBeNull();
  await db.update(reports).set({ status: "processing" }).where(eq(reports.id, reportId));
  await failReport(reportId, crash, { id, attempts: 4 });
  expect(await listReportFiles(reportId)).toMatchObject([
    { skipReason: "identity" },
    { skipReason: "identity", pageClasses: ["lab_panel"] },
    { skipReason: "identity", pageClasses: null },
    { skipReason: "duplicate" },
  ]);
  const path = storageDeletions.storagePath;
  const due = await db
    .select({ path })
    .from(storageDeletions)
    .where(and(like(path, prefix + "%"), lte(storageDeletions.verifyAfter, storageDeadline)))
    .orderBy(path);
  expect(due.map((row) => row.path)).toEqual([storagePath, classified, unread]);
  expect((await getReportDetail(userId, reportId)).canRetry).toBe(false);
  expect((await findReportById(userId, reportId))?.error).toBe(deletedMessage);
});

test("a successful retry removes the original PDF and invalidates its signed URL", async () => {
  const { userId, reportId } = await queuedReport("pdf");
  const dir = `${userId}/${reportId}`;
  const oldPath = `${dir}/0.pdf`;
  const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
  expect(await pdfPageTexts(pdf)).toEqual([expect.any(String), null]);
  await storage.ensureReportsBucket();
  onTestFinished(async () => {
    const objects = await storage.list(dir);
    if (objects.length) await storage.remove(objects.map(({ name }) => `${dir}/${name}`));
  });
  await storage.upload(oldPath, pdf, "application/pdf");
  await db.insert(reportFiles).values({
    reportId,
    storagePath: oldPath,
    mime: "application/pdf",
    size: pdf.length,
  });
  const [signed] = await storage.createSignedDownloadUrls([{ path: oldPath, name: "0.pdf" }]);
  const before = await fetch(signed!.url);
  expect(before.status).toBe(200);
  expect(Buffer.from(await before.arrayBuffer())).toEqual(pdf);

  const classify = vi
    .spyOn(classification, "classifyPages")
    .mockResolvedValue(["identity_document", "lab_panel"]);
  const extraction = await import("../extraction/index.js");
  const extract = vi.spyOn(extraction, "extractReport").mockResolvedValue({
    patient: { ageYears: 37 },
    markers: [{ rawName: "Haemoglobin", value: 13.5, unit: "g/dL", pageIndex: 0 }],
  });
  onTestFinished(() => {
    classify.mockRestore();
    extract.mockRestore();
  });
  const failure = new Error("Trim interrupted");
  const trim = vi.spyOn(pdfPages, "keepPdfPages").mockRejectedValueOnce(failure);
  onTestFinished(() => trim.mockRestore());
  await expect(processReport(reportId, reportUsage(), false, "job")).rejects.toBe(failure);
  expect(await storage.download(oldPath)).toEqual(pdf);
  expect(await processReport(reportId, reportUsage(), false, "job")).toBe(true);
  expect((await findReportById(userId, reportId))?.status).toBe("done");

  const [file] = await db.select().from(reportFiles).where(eq(reportFiles.reportId, reportId));
  expect(file!.storagePath).not.toBe(oldPath);
  expect(file!.pageClasses).toEqual(["identity_document", "lab_panel"]);
  expect(await pdfPageTexts(await storage.download(file!.storagePath))).toEqual([null]);
  await expect(storage.download(oldPath)).rejects.toBeDefined();
  const after = await fetch(signed!.url);
  await after.body?.cancel();
  expect(after.status).not.toBe(200);
  const listed = await storage.list(dir);
  expect(listed.map(({ name }) => `${dir}/${name}`)).toEqual([file!.storagePath]);
}, 30_000);

test("a retry downloads the new path after a trim commits", async () => {
  const { userId, reportId, paths } = await film();
  const [file] = await db
    .update(reportFiles)
    .set({ mime: "application/pdf" })
    .where(eq(reportFiles.reportId, reportId))
    .returning();
  const storagePath = `${randomUUID()}.pdf`;
  paths.push(storagePath);
  expect(
    await swapReportFile(
      userId,
      file!.id,
      reportId,
      { storagePath, sha256: "original", pageClasses: ["lab_panel", "identity_document"] },
      queueStorageDeletion,
    ),
  ).toBe(true);
  const failure = new Error("Download interrupted");
  vi.mocked(storage.download).mockRejectedValueOnce(failure);
  await expect(processReport(reportId, reportUsage())).rejects.toBe(failure);
  expect(storage.download).toHaveBeenCalledExactlyOnceWith(storagePath);
});

test("The worker finishes the same film for a live account.", async () => {
  const { reportId, read } = await film();
  expect(await processReport(reportId, reportUsage())).toBe(true);
  expect((await read())?.status).toBe("done");
});

test("The worker quietly leaves an existing queued report untouched for a deleted owner.", async () => {
  const { reportId, markDeleted, read } = await film();
  await markDeleted();
  const before = await read();
  expect(before?.status).toBe("queued");
  expect(await processReport(reportId, reportUsage())).toBe(false);
  expect(await read()).toEqual(before);
  expect(storage.download).not.toHaveBeenCalled();
});

test("The worker quietly discards results when deletion commits during the read.", async () => {
  const { reportId, image, markDeleted, read } = await film();
  let snapshot: Awaited<ReturnType<typeof read>>;
  vi.mocked(storage.download).mockImplementationOnce(async () => {
    await markDeleted();
    snapshot = await read();
    return image;
  });
  expect(await processReport(reportId, reportUsage())).toBe(false);
  expect(snapshot?.status).toBe("processing");
  expect(await read()).toEqual(snapshot);
});

test.each(["empty study", "lab and study without markers", "missing studies", "failed narrative"])(
  "a reread preserves the saved rows and classes after %s",
  async (scenario) => {
    const { reportId, userId, read } = await film();
    const mixed = scenario === "lab and study without markers";
    const hadStudy = scenario === "missing studies";
    const hadNarrative = scenario === "failed narrative";
    const [file] = await db
      .update(reportFiles)
      .set({
        mime: mixed ? "application/pdf" : "image/jpeg",
        pageClasses: mixed ? ["other", "other"] : ["other"],
      })
      .where(eq(reportFiles.reportId, reportId))
      .returning();
    if (mixed) {
      const pdf = await readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url));
      vi.mocked(storage.download).mockResolvedValueOnce(pdf);
    }
    const narrative = hadNarrative ? (await cipherFor(userId)).encryptJson({ sections: [] }) : null;
    const score = hadNarrative ? 0 : null;
    await db
      .update(reports)
      .set({ status: "done", narrative, score })
      .where(eq(reports.id, reportId));
    const original = await db
      .insert(reportMarkers)
      .values({ reportId, rawName: "Sample marker", value: 7 })
      .returning();
    if (hadStudy) {
      await db.insert(studies).values({
        reportId,
        reportFileId: file!.id,
        pageIndex: 0,
        kind: "xray",
      });
    }
    expect(await findReportSections(reportId)).toEqual({
      markers: 1,
      studies: hadStudy ? 1 : 0,
      hasCollectionDate: false,
      hasNarrative: hadNarrative,
      hasScore: score !== null,
    });

    const extraction = await import("../extraction/index.js");
    const scans = await import("../studies/index.js");
    const prose = await import("../narrative/index.js");
    const classify = vi.spyOn(classification, "classifyPages");
    if (mixed) classify.mockResolvedValue(["lab_panel", "imaging_report"]);
    else classify.mockResolvedValue([scenario === "empty study" ? "imaging_report" : "lab_panel"]);
    const scan = vi.spyOn(scans, "readStudies").mockResolvedValue({
      ageYears: 37,
      labName: undefined,
      uncheckedStudyPages: 0,
      studies: mixed
        ? [
            {
              kind: "xray",
              pageIndex: 1,
              bodyRegion: null,
              findingsText: null,
              impressionText: null,
              familyHistory: null,
              specimen: null,
              adequacy: null,
              resultText: null,
              performedAt: null,
              signedBy: null,
              measurements: [],
            },
          ]
        : [],
    });
    const extract = vi.spyOn(extraction, "extractReport").mockResolvedValue({
      patient: { ageYears: 37 },
      markers: mixed ? [] : [{ rawName: "Haemoglobin", value: 13.5, unit: "g/dL", pageIndex: 0 }],
    });
    const write = vi.spyOn(prose, "writeNarrative").mockRejectedValue(new Error("Unavailable"));
    onTestFinished(() => {
      classify.mockRestore();
      scan.mockRestore();
      extract.mockRestore();
      write.mockRestore();
    });

    await expect(processReport(reportId, reportUsage(), true)).rejects.toMatchObject({
      status: 422,
      message: "We could not read this report. Try again in a few minutes.",
    });
    if (hadNarrative) expect(write).toHaveBeenCalledTimes(1);
    if (mixed) expect(extract).toHaveBeenCalledTimes(1);
    const markers = await db
      .select()
      .from(reportMarkers)
      .where(eq(reportMarkers.reportId, reportId));
    expect(markers).toEqual(original);
    expect(await db.$count(studies, eq(studies.reportId, reportId))).toBe(hadStudy ? 1 : 0);
    expect((await read())?.narrative).toBe(narrative);
    expect(await db.select().from(reportFiles).where(eq(reportFiles.reportId, reportId))).toEqual([
      file,
    ]);
  },
);

const collectionDate = "2025-05-01";
const uploadDate = "2026-06-01";

test.each([
  {
    rule: "a reread that loses its collection date preserves the saved result and episode start",
    previousDate: collectionDate,
    extractedDate: undefined,
    rejected: true,
  },
  {
    rule: "control: a reread accepts a different collection date",
    previousDate: collectionDate,
    extractedDate: "2025-05-05",
    rejected: false,
  },
  {
    rule: "control: a reread of a report that never had a date uses the upload date",
    previousDate: null,
    extractedDate: undefined,
    rejected: false,
  },
])("$rule", async ({ previousDate, extractedDate, rejected }) => {
  const { userId, profileId, reportId, read } = await film();
  const cipher = await cipherFor(userId);
  const episodeId = randomUUID();
  await db.insert(episodes).values({
    id: episodeId,
    profileId,
    name: cipher.encrypt("May tests"),
    startedOn: previousDate ?? uploadDate,
  });
  await db
    .update(reportFiles)
    .set({ pageClasses: ["lab_panel"] })
    .where(eq(reportFiles.reportId, reportId));
  await db
    .update(reports)
    .set({
      episodeId,
      status: "done",
      collectedAt: previousDate,
      createdAt: new Date(`${uploadDate}T20:00:00Z`),
      score: 80,
    })
    .where(eq(reports.id, reportId));
  const original = await db
    .insert(reportMarkers)
    .values({ reportId, rawName: "Haemoglobin", value: 13, unit: "g/dL" })
    .returning();
  const extraction = await import("../extraction/index.js");
  const extract = vi.spyOn(extraction, "extractReport").mockResolvedValue({
    collectedAt: extractedDate,
    patient: { ageYears: 37 },
    markers: [{ rawName: "Haemoglobin", value: 13.5, unit: "g/dL", pageIndex: 0 }],
  });
  onTestFinished(() => extract.mockRestore());

  const reread = processReport(reportId, reportUsage());
  if (rejected) {
    await expect(reread).rejects.toMatchObject({ status: 422, message: readFailureMessage });
    expect(await read()).toMatchObject({ collectedAt: previousDate, score: 80 });
    const markers = await db
      .select()
      .from(reportMarkers)
      .where(eq(reportMarkers.reportId, reportId));
    expect(markers).toEqual(original);
    const [episode] = await db.select().from(episodes).where(eq(episodes.id, episodeId));
    expect(episode?.startedOn).toBe(previousDate);
  } else {
    await expect(reread).resolves.toBe(true);
    expect(await read()).toMatchObject({
      status: "done",
      collectedAt: extractedDate ?? null,
      score: expect.any(Number),
    });
    const [visit] = await db.transaction(async (tx) => {
      await tx.execute(sql`set local time zone 'Asia/Kolkata'`);
      return tx.select({ date: visitDate }).from(reports).where(eq(reports.id, reportId));
    });
    expect(visit?.date).toBe(extractedDate ?? uploadDate);
  }
});
