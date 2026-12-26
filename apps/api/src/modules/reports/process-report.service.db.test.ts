import { eq, inArray, like, or } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { afterAll, expect, inject, onTestFinished, test, vi } from "vitest";
import { db } from "../../db/client.js";
import {
  deletionLog,
  profiles,
  reportFiles,
  reports,
  storageDeletions,
  userKeys,
} from "../../db/schema.js";
import { cipherFor, forgetUserKey } from "../../db/user-keys.js";
import { pdfPageTexts } from "../../lib/poppler.js";
import * as storage from "../../lib/storage.js";
import * as classification from "../classification/index.js";
import { reportUsage } from "../extraction/index.js";
import { queueStorageDeletion } from "../storage-deletions/index.js";
import { processReport } from "./process-report.service.js";
import { swapReportFile } from "./reports.repo.js";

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
  return { userId, reportId, userIdHash, paths };
}

/** A classified film reaches the result save without a network request or lab extraction. */
async function film() {
  const { userId, reportId, userIdHash, paths } = await queuedReport("photos");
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
  return { userId, reportId, image, markDeleted, read, paths };
}

test("trimming removes the original PDF and its signed URL stops working", async () => {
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
  expect(await processReport(reportId, reportUsage())).toBe(true);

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
