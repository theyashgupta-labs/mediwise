import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, onTestFinished, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { stoppedUploadMessage, uncheckedFilesMessage } from "../../common/problem-copy.js";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { findCreditUsage } from "../../db/fragments.js";
import { creditsLedger, jobs, profiles, reportFiles, reports } from "../../db/schema.js";
import * as poppler from "../../lib/poppler.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { giveConsents } from "../consents/index.js";
import { chargeReport } from "../credits/index.js";
import { sweepIfDue } from "../retention/index.js";
import { failReport } from "./process-report.service.js";
import { reportsRoutes } from "./reports.routes.js";

const readFileHeader = vi.hoisted(() => vi.fn(async () => Buffer.from("%PDF-1.4\n...")));
const list = vi.hoisted(() => vi.fn());
const removed = vi.hoisted(() => new Set<string>());
const createSignedUploadUrl = vi.hoisted(() =>
  vi.fn(async () => ({ signedUrl: "https://storage.example/0.pdf" })),
);
vi.mock("../../lib/storage.js", () => ({
  list,
  readFileHeader,
  download: async () => readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url)),
  createSignedUploadUrl,
  remove: async (paths: string[]) => paths.forEach((path) => removed.add(path)),
}));

const fileSize = 12;
const objects = [{ name: "0.pdf", metadata: { size: fileSize } }];

async function uploadAccount(credits: number) {
  const userId = randomUUID();
  const profileId = randomUUID();
  await giveConsents(userId, ["health_data"]);
  if (credits > 0) {
    await db.insert(creditsLedger).values({ userId, reason: "grant", delta: credits });
  }
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: "Test",
    relation: "self",
    ancestry: "unknown",
  });
  readFileHeader.mockReset();
  list.mockReset().mockResolvedValue(objects);
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.userId, userId));
  });

  const app = new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", userId);
      await next();
    })
    .route("/reports", reportsRoutes)
    .onError(handleError);

  return {
    userId,
    profileId,
    app,
    rows: (targetProfileId = profileId) =>
      db
        .select({ id: reports.id, status: reports.status })
        .from(reports)
        .where(eq(reports.profileId, targetProfileId))
        .orderBy(reports.id),
    create: (targetProfileId = profileId) =>
      app.request("/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          profileId: targetProfileId,
          files: [{ name: "report.pdf", mime: "application/pdf", size: fileSize }],
        }),
      }),
  };
}

async function draft(minutes: 0 | 59 | 61, credits = 1) {
  const upload = await uploadAccount(credits);
  const { userId, profileId, app } = upload;
  const id = randomUUID();
  await db.insert(reports).values({
    id,
    profileId,
    sourceKind: "pdf",
    status: "draft",
    createdAt: sql`statement_timestamp() - make_interval(mins => ${minutes})`,
  });
  await db.insert(reportFiles).values({
    reportId: id,
    storagePath: `${userId}/${id}/0.pdf`,
    mime: "application/pdf",
    size: fileSize,
  });
  return {
    ...upload,
    id,
    remove: () => app.request(`/reports/${id}`, { method: "DELETE" }),
    confirm: (target?: string) =>
      app.request(`/reports/${id}/uploaded${target ? `?profileId=${target}` : ""}`, {
        method: "POST",
      }),
    removeDraft: () => app.request(`/reports/${id}/draft`, { method: "DELETE" }),
    ledger: () => db.select().from(creditsLedger).where(eq(creditsLedger.userId, userId)),
    queued: () => db.select().from(jobs).where(eq(jobs.userId, userId)),
    expire: () =>
      db
        .update(reports)
        .set({ createdAt: sql`statement_timestamp() - interval '61 minutes'` })
        .where(eq(reports.id, id)),
  };
}

const heic = Buffer.from("000000246674797068656963", "hex");

test("a mismatched upload leaves the draft and ledger unchanged and queues no job", async () => {
  const upload = await draft(0);
  const before = await upload.ledger();
  readFileHeader.mockResolvedValueOnce(heic);
  expect((await upload.confirm()).status).toBe(422);
  expect(await upload.rows()).toEqual([{ id: upload.id, status: "draft" }]);
  expect(await upload.queued()).toEqual([]);
  expect(await upload.ledger()).toEqual(before);
});

test.each(["image/heic", "image/jpeg"])(
  "a failed HEIC stored as %s cannot queue a retry or spend a credit",
  async (mime) => {
    const upload = await draft(0);
    await db.update(reports).set({ status: "failed" }).where(eq(reports.id, upload.id));
    await db.update(reportFiles).set({ mime }).where(eq(reportFiles.reportId, upload.id));
    const before = await upload.ledger();
    readFileHeader.mockResolvedValueOnce(heic);
    const res = await upload.app.request(`/reports/${upload.id}/retry`, { method: "POST" });

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      title: "Upload a PDF or photos in JPEG, PNG or WebP",
    });
    expect(readFileHeader).toHaveBeenCalledTimes(mime === "image/heic" ? 0 : 1);
    expect(await upload.rows()).toEqual([{ id: upload.id, status: "failed" }]);
    expect(await upload.queued()).toEqual([]);
    expect(await upload.ledger()).toEqual(before);
  },
);

test("a retry reads only files that were not skipped", async () => {
  const upload = await draft(0);
  await db.update(reports).set({ status: "failed" }).where(eq(reports.id, upload.id));
  await db.insert(reportFiles).values({
    reportId: upload.id,
    storagePath: "removed.jpg",
    mime: "image/jpeg",
    size: 3,
    pageIndex: 1,
    skipReason: "identity",
    pageClasses: ["identity_document"],
  });
  const res = await upload.app.request(`/reports/${upload.id}/retry`, { method: "POST" });
  expect(res.status).toBe(200);
  expect(readFileHeader).toHaveBeenCalledExactlyOnceWith(`${upload.userId}/${upload.id}/0.pdf`);
});

test("POST /reports creates five drafts and rejects the sixth without writing a row", async () => {
  const upload = await uploadAccount(6);
  for (let i = 0; i < 5; i++) {
    expect((await upload.create()).status).toBe(201);
  }
  const before = await upload.rows();
  expect(before).toHaveLength(5);
  for (const row of before) expect(row.status).toBe("draft");
  expect((await upload.create()).status).toBe(429);
  expect(await upload.rows()).toEqual(before);
});

test("POST /reports returns 402 without creating a draft when there are no credits", async () => {
  const upload = await uploadAccount(0);
  expect((await upload.create()).status).toBe(402);
  expect(await upload.rows()).toEqual([]);
});

test("two parallel uploads with one free credit create only one draft", async () => {
  const upload = await uploadAccount(1);
  const responses = await Promise.all([upload.create(), upload.create()]);
  expect(responses.map((response) => response.status).toSorted()).toEqual([201, 402]);
  expect(await upload.rows()).toMatchObject([{ status: "draft" }]);
});

test("a failed and retried upload leaves room for four more reports today", async () => {
  const upload = await uploadAccount(6);
  expect((await upload.create()).status).toBe(201);
  const [report] = await upload.rows();
  const id = report!.id;
  const path = `/reports/${id}`;
  expect((await upload.app.request(`${path}/uploaded`, { method: "POST" })).status).toBe(200);
  await chargeReport(id, "job");
  await failReport(id, new Error("Read failed"));
  const retry = await upload.app.request(`${path}/retry`, { method: "POST" });
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({ id, status: "queued" });

  for (let i = 0; i < 4; i++) {
    expect((await upload.create()).status).toBe(201);
  }
  const before = await upload.rows();
  expect(before).toHaveLength(5);
  expect((await upload.create()).status).toBe(429);
  expect(await upload.rows()).toEqual(before);
});

test("a fresh draft holds the only credit until deletion without changing the ledger", async () => {
  const upload = await draft(0);
  const before = await upload.ledger();

  expect((await upload.create()).status).toBe(402);
  expect((await upload.remove()).status).toBe(204);
  expect((await upload.create()).status).toBe(201);
  expect(await upload.ledger()).toEqual(before);
});

async function addParent(ownerUserId: string) {
  const id = randomUUID();
  await db.insert(profiles).values({
    id,
    ownerUserId,
    name: "Test parent",
    relation: "parent",
    ancestry: "unknown",
  });
  return id;
}

test("confirmation queues a draft for the selected profile and charges one credit", async () => {
  const upload = await draft(0);
  const profileId = await addParent(upload.userId);
  const { id } = upload;
  const response = await upload.confirm(profileId);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id, profileId, status: "queued" });
  expect(await upload.rows()).toEqual([]);
  expect(await upload.rows(profileId)).toEqual([{ id, status: "queued" }]);
  expect(await upload.queued()).toMatchObject([{ payload: { reportId: id } }]);
  await chargeReport(id, "job");
  expect((await upload.ledger()).filter((row) => row.reason === "upload")).toMatchObject([
    { reportId: id, delta: -1 },
  ]);
});

test("confirmation requires an owned profile for a draft", async () => {
  const upload = await draft(0);
  const foreign = await addParent(randomUUID());
  const response = await upload.confirm(foreign);
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ title: "We could not find this profile" });
  expect(await upload.rows()).toEqual([{ id: upload.id, status: "draft" }]);
  expect(await upload.queued()).toEqual([]);
  expect(await upload.ledger()).toMatchObject([{ reason: "grant", delta: 1 }]);
});

test("a profile removed during file checks leaves the original draft in place", async () => {
  const upload = await draft(0);
  const profileId = await addParent(upload.userId);
  list.mockImplementationOnce(async () => {
    await db.delete(profiles).where(eq(profiles.id, profileId));
    return objects;
  });
  const response = await upload.confirm(profileId);
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ title: "We could not find this profile" });
  expect(await upload.rows()).toEqual([{ id: upload.id, status: "draft" }]);
  expect(await upload.queued()).toEqual([]);
});

test("a queued report keeps its profile on later confirmations", async () => {
  const upload = await draft(0);
  expect((await upload.confirm()).status).toBe(200);
  for (const target of [await addParent(upload.userId), randomUUID()]) {
    const response = await upload.confirm(target);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ profileId: upload.profileId, status: "queued" });
  }
  expect(await upload.rows()).toEqual([{ id: upload.id, status: "queued" }]);
  expect(await upload.queued()).toHaveLength(1);
});

test("draft cleanup releases a draft's credit", async () => {
  const upload = await draft(0);
  expect((await upload.removeDraft()).status).toBe(204);
  expect(await upload.rows()).toEqual([]);
  expect((await upload.removeDraft()).status).toBe(404);
  expect((await upload.create()).status).toBe(201);
});

test("draft cleanup leaves another account's draft in place", async () => {
  const upload = await draft(0);
  const other = await uploadAccount(1);
  const response = await other.app.request(`/reports/${upload.id}/draft`, { method: "DELETE" });
  expect(response.status).toBe(404);
  expect(await upload.rows()).toEqual([{ id: upload.id, status: "draft" }]);
});

test("draft cleanup cancels a queued job without a debit", async () => {
  const upload = await draft(0);
  expect((await upload.confirm()).status).toBe(200);
  expect(await upload.queued()).toMatchObject([{ status: "queued" }]);
  expect((await upload.removeDraft()).status).toBe(204);
  expect(await upload.rows()).toEqual([]);
  expect(await upload.queued()).toEqual([]);
  expect(await upload.ledger()).toMatchObject([{ reason: "grant", delta: 1 }]);
});

async function chargedUpload() {
  const upload = await draft(0);
  expect((await upload.confirm()).status).toBe(200);
  await chargeReport(upload.id, "job");
  expect(await upload.ledger()).toContainEqual(
    expect.objectContaining({ reportId: upload.id, reason: "upload", delta: -1 }),
  );
  return upload;
}

test.each([
  { status: "done", job: "done" },
  { status: "processing", job: "running" },
  { status: "done", job: "running" },
] as const)("draft cleanup keeps a $status report with a $job job", async ({ status, job }) => {
  const upload = await chargedUpload();
  const { id, userId } = upload;
  await db.update(jobs).set({ status: job }).where(eq(jobs.userId, userId));
  if (job === "running") {
    await db.update(reports).set({ status: "processing" }).where(eq(reports.id, id));
  }
  if (status === "done") await db.update(reports).set({ status }).where(eq(reports.id, id));
  const response = await upload.removeDraft();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ title: "This file is already in your reports." });
  expect(await upload.rows()).toEqual([{ id, status }]);
  expect(await upload.queued()).toMatchObject([{ status: job }]);
  expect(await upload.ledger()).toHaveLength(2);
  if (status === "done") expect((await upload.remove()).status).toBe(204);
});

test("draft cleanup preserves saved results and the debit during an operator reread", async () => {
  const upload = await chargedUpload();
  const { id, userId } = upload;
  await db.update(jobs).set({ status: "done" }).where(eq(jobs.userId, userId));
  await db.update(reports).set({ status: "processing", patterns: [] }).where(eq(reports.id, id));
  const before = await upload.ledger();
  expect((await upload.removeDraft()).status).toBe(409);
  expect(await upload.rows()).toEqual([{ id, status: "processing" }]);
  expect(await upload.ledger()).toEqual(before);
});

test.each([
  { status: "paused", job: "paused_budget" },
  { status: "failed", job: "failed" },
  { status: "processing", job: "failed" },
  { status: "processing", job: null },
] as const)("draft cleanup refunds a $status report (job: $job)", async ({ status, job }) => {
  const upload = await chargedUpload();
  const { id, userId } = upload;
  if (job) await db.update(jobs).set({ status: job }).where(eq(jobs.userId, userId));
  else await db.delete(jobs).where(eq(jobs.userId, userId));
  await db.update(reports).set({ status }).where(eq(reports.id, id));
  expect((await upload.removeDraft()).status).toBe(204);
  expect(await upload.rows()).toEqual([]);
  const entries = (await upload.ledger()).filter((row) => row.reportId === id);
  expect(entries).toHaveLength(2);
  expect(entries).toContainEqual(expect.objectContaining({ reason: "refund", delta: 1 }));
  expect(entries.reduce((sum, row) => sum + row.delta, 0)).toBe(0);
});

function stop(upload: Awaited<ReturnType<typeof draft>>) {
  return upload.app.request(`/reports/${upload.id}/draft?keep=1`, { method: "DELETE" });
}

test("stopping a queued upload keeps its files and frees the waiting credit until retry", async () => {
  const upload = await draft(0);
  const { id, userId, app } = upload;
  const path = `/reports/${id}`;
  const files = () => db.select().from(reportFiles).where(eq(reportFiles.reportId, id));
  expect((await upload.confirm()).status).toBe(200);
  const before = await files();
  expect(before).toHaveLength(1);
  expect((await findCreditUsage(userId, db)).waiting).toBe(1);
  expect((await stop(upload)).status).toBe(204);
  expect(await files()).toEqual(before);
  expect(await upload.queued()).toMatchObject([{ status: "failed", payload: { reportId: id } }]);
  expect((await findCreditUsage(userId, db)).waiting).toBe(0);
  expect(await upload.ledger()).toHaveLength(1);
  expect(await (await app.request(path)).json()).toMatchObject({
    status: "failed",
    canRetry: true,
    error:
      "We stopped this upload because you started another one. To read it, select Read it again within 1 hour.",
  });
  const hindi = await app.request(path, { headers: { "Accept-Language": "hi" } });
  expect(await hindi.json()).toMatchObject({
    error:
      "आपने दूसरा अपलोड शुरू किया, इसलिए हमने यह अपलोड रोक दिया। इसे पढ़ने के लिए 1 घंटे के अंदर फिर से पढ़ें चुनें।",
  });
  const retry = await app.request(`${path}/retry`, { method: "POST" });
  expect(retry.status).toBe(200);
  const jobsAfterRetry = await upload.queued();
  expect(jobsAfterRetry.filter((job) => job.status === "queued")).toMatchObject([
    { payload: { reportId: id, retried: true } },
  ]);
  expect(await upload.rows()).toEqual([{ id, status: "queued" }]);
});

test.each(["queued", "paused"] as const)(
  "stopping a charged %s upload twice refunds only once",
  async (status) => {
    const upload = await chargedUpload();
    const { id, userId } = upload;
    if (status === "paused") {
      await db.update(jobs).set({ status: "paused_budget" }).where(eq(jobs.userId, userId));
      await db.update(reports).set({ status }).where(eq(reports.id, id));
    }
    expect((await stop(upload)).status).toBe(204);
    expect((await stop(upload)).status).toBe(204);
    expect(await upload.rows()).toEqual([{ id, status: "failed" }]);
    expect(await upload.queued()).toMatchObject([{ status: "failed", payload: { reportId: id } }]);
    expect((await upload.ledger()).filter((row) => row.reason === "refund")).toMatchObject([
      { reportId: id, delta: 1 },
    ]);
  },
);

test("the retention sweep drops unchecked files an hour after a stop", async () => {
  const upload = await draft(0);
  expect((await upload.confirm()).status).toBe(200);
  expect((await stop(upload)).status).toBe(204);
  await db
    .update(jobs)
    .set({ updatedAt: sql`now() - interval '61 minutes'` })
    .where(eq(jobs.userId, upload.userId));
  await sweepIfDue();
  const files = await db.select().from(reportFiles).where(eq(reportFiles.reportId, upload.id));
  expect(files).toMatchObject([{ skipReason: "identity" }]);
  expect(removed.has(`${upload.userId}/${upload.id}/0.pdf`)).toBe(true);
  const report = await upload.app.request(`/reports/${upload.id}`);
  expect(await report.json()).toMatchObject({ error: uncheckedFilesMessage });
  expect(await upload.queued()).toMatchObject([{ status: "failed", error: stoppedUploadMessage }]);
  const retry = await upload.app.request(`/reports/${upload.id}/retry`, { method: "POST" });
  expect(retry.status).toBe(409);
});

test.each(["before", "after"])(
  "deleting a paid report %s a stop preserves coverage through retry",
  async (when) => {
    const upload = await draft(0, 2);
    const { id, userId, profileId, app } = upload;
    const paid = randomUUID();
    const sha256 = "a".repeat(64);
    const covered = [
      createHash("sha256")
        .update(id + sha256)
        .digest("hex"),
    ];
    await db.insert(reports).values({ id: paid, profileId, sourceKind: "pdf", status: "done" });
    await db.insert(reportFiles).values({
      reportId: paid,
      storagePath: `${userId}/${paid}/0.pdf`,
      mime: "application/pdf",
      size: fileSize,
      sha256,
    });
    await db.insert(creditsLedger).values({ userId, reportId: paid, reason: "upload", delta: -1 });
    expect((await upload.confirm()).status).toBe(200);
    const remove = () => app.request(`/reports/${paid}`, { method: "DELETE" });
    if (when === "before") expect((await remove()).status).toBe(204);
    expect((await stop(upload)).status).toBe(204);
    if (when === "after") expect((await remove()).status).toBe(204);
    expect(await upload.queued()).toMatchObject([
      { status: "failed", payload: { reportId: id, userId, covered } },
    ]);
    expect((await app.request(`/reports/${id}/retry`, { method: "POST" })).status).toBe(200);
    const queued = (await upload.queued()).filter((row) => row.status === "queued");
    expect(queued).toMatchObject([{ payload: { reportId: id, covered, retried: true } }]);
  },
);

test("a replayed stop cannot cancel or refund a retried report", async () => {
  const upload = await draft(0);
  const { id, app } = upload;
  expect((await upload.confirm()).status).toBe(200);
  expect((await stop(upload)).status).toBe(204);
  expect((await app.request(`/reports/${id}/retry`, { method: "POST" })).status).toBe(200);
  await chargeReport(id, "job");
  expect((await stop(upload)).status).toBe(409);
  expect(await upload.rows()).toEqual([{ id, status: "queued" }]);
  expect((await upload.queued()).filter((job) => job.status === "queued")).toHaveLength(1);
  expect((await upload.ledger()).filter((row) => row.reportId === id)).toMatchObject([
    { reason: "upload", delta: -1 },
  ]);
});

test("stopping a failed upload preserves the original failure and debit", async () => {
  const upload = await chargedUpload();
  await db.update(reports).set({ status: "failed" }).where(eq(reports.id, upload.id));
  const rows = () => db.select().from(reports).where(eq(reports.id, upload.id));
  const before = await rows();
  const jobsBefore = await upload.queued();
  expect((await stop(upload)).status).toBe(204);
  expect(await rows()).toEqual(before);
  expect(await upload.queued()).toEqual(jobsBefore);
  expect(await upload.ledger()).toHaveLength(2);
});

test.each(["done", "processing"] as const)("keep protects a %s report", async (status) => {
  const upload = await chargedUpload();
  await db.update(reports).set({ status }).where(eq(reports.id, upload.id));
  expect((await stop(upload)).status).toBe(409);
  expect(await upload.rows()).toEqual([{ id: upload.id, status }]);
  expect(await upload.ledger()).toHaveLength(2);
});

test("keep deletes only an owned draft and rejects an invalid flag", async () => {
  const upload = await draft(0);
  const other = await uploadAccount(1);
  const path = `/reports/${upload.id}/draft`;
  expect((await other.app.request(`${path}?keep=1`, { method: "DELETE" })).status).toBe(404);
  expect((await upload.app.request(`${path}?keep=0`, { method: "DELETE" })).status).toBe(400);
  expect((await stop(upload)).status).toBe(204);
  expect(await upload.rows()).toEqual([]);
});

async function replacement() {
  const upload = await draft(0, 2);
  expect((await upload.confirm()).status).toBe(200);
  expect((await stop(upload)).status).toBe(204);
  expect((await upload.create()).status).toBe(201);
  const next = (await upload.rows()).find((row) => row.status === "draft");
  if (!next) throw new Error("Expected a replacement draft");
  const path = `/reports/${next.id}/uploaded`;
  return {
    ...upload,
    nextId: next.id,
    accept: (...ids: string[]) =>
      upload.app.request(`${path}?replaces=${ids.join(",")}`, { method: "POST" }),
    first: () => upload.app.request(path, { method: "POST" }),
  };
}

test.each([false, true])(
  "confirmation removes the stopped upload even when repeated (repeat: %s)",
  async (repeat) => {
    const upload = await replacement();
    if (repeat) expect((await upload.first()).status).toBe(200);
    expect((await upload.accept(upload.id)).status).toBe(200);
    expect(await upload.rows()).toEqual([{ id: upload.nextId, status: "queued" }]);
    expect(await db.$count(reportFiles, eq(reportFiles.reportId, upload.id))).toBe(0);
    expect((await upload.queued()).filter((job) => job.status === "queued")).toHaveLength(1);
  },
);

test("a cleanup transaction failure leaves confirmation successful and allows another try", async () => {
  const upload = await replacement();
  expect((await upload.first()).status).toBe(200);
  const transaction = vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("Unavailable"));
  onTestFinished(() => transaction.mockRestore());
  const response = await upload.accept(upload.id);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: upload.nextId, status: "queued" });
  expect(await upload.rows()).toHaveLength(2);
  expect((await upload.accept(upload.id)).status).toBe(200);
  expect(await upload.rows()).toEqual([{ id: upload.nextId, status: "queued" }]);
});

test("rejected confirmation keeps the stopped report and its files", async () => {
  const upload = await replacement();
  const before = await upload.rows();
  list.mockResolvedValueOnce([]);
  expect((await upload.accept(upload.id)).status).toBe(409);
  expect(await upload.rows()).toEqual(before);
  expect(await db.$count(reportFiles, eq(reportFiles.reportId, upload.id))).toBe(1);
});

test.each(["queued", "done"] as const)(
  "confirmation keeps a %s report, a foreign stop and an unrelated failure",
  async (status) => {
    const upload = await replacement();
    const other = await draft(0);
    expect((await other.confirm()).status).toBe(200);
    expect((await stop(other)).status).toBe(204);
    const { id, profileId, app, nextId } = upload;
    const retry = await app.request(`/reports/${id}/retry`, { method: "POST" });
    expect(retry.status).toBe(200);
    if (status === "done") {
      await db.update(reports).set({ status }).where(eq(reports.id, id));
    }
    const failed = randomUUID();
    await db.insert(reports).values({ id: failed, profileId, sourceKind: "pdf", status: "failed" });
    const response = await upload.accept(id, other.id, randomUUID(), nextId, failed, failed);
    expect(response.status).toBe(200);
    const rows = await upload.rows();
    expect(rows).toHaveLength(3);
    expect(rows).toContainEqual({ id: failed, status: "failed" });
    expect(rows).toContainEqual({ id, status });
    expect(rows).toContainEqual({ id: nextId, status: "queued" });
    expect(await other.rows()).toEqual([{ id: other.id, status: "failed" }]);
  },
);

test("a replacement keeps a retried upload that failed for another reason", async () => {
  const upload = await replacement();
  const { id, app } = upload;
  expect((await app.request(`/reports/${id}/retry`, { method: "POST" })).status).toBe(200);
  await failReport(id, new Error("Read failed"));
  expect((await upload.accept(id)).status).toBe(200);
  expect(await upload.rows()).toContainEqual({ id, status: "failed" });
  expect(await db.$count(reportFiles, eq(reportFiles.reportId, id))).toBe(1);
});

test("a repeated confirmation of a failed replacement keeps both reports", async () => {
  const upload = await replacement();
  expect((await upload.first()).status).toBe(200);
  await db.update(reports).set({ status: "failed" }).where(eq(reports.id, upload.nextId));
  const before = await upload.rows();
  expect((await upload.accept(upload.nextId.toUpperCase(), upload.id)).status).toBe(200);
  expect(await upload.rows()).toEqual(before);
});

test("confirmation validates up to twenty replacement IDs before changing either report", async () => {
  const upload = await replacement();
  const before = await upload.rows();
  const ids = Array.from({ length: 19 }, () => randomUUID());
  expect((await upload.accept(upload.id, "invalid")).status).toBe(400);
  expect((await upload.accept(upload.id, ...ids, randomUUID())).status).toBe(400);
  expect(await upload.rows()).toEqual(before);
  expect((await upload.accept(...ids, upload.id)).status).toBe(200);
  expect(await upload.rows()).toEqual([{ id: upload.nextId, status: "queued" }]);
});

test("invalid profile and draft IDs leave the draft unchanged", async () => {
  const upload = await draft(0);
  expect((await upload.confirm("invalid")).status).toBe(400);
  const path = "/reports/invalid/draft";
  expect((await upload.app.request(path, { method: "DELETE" })).status).toBe(400);
  expect(await upload.rows()).toEqual([{ id: upload.id, status: "draft" }]);
  expect(await upload.queued()).toEqual([]);
});

test.each([
  { credits: 1, first: "draft", status: 402 },
  { credits: 1, first: "queued", status: 402 },
  { credits: 2, first: "draft", status: 201 },
  { credits: 2, first: "queued", status: 201 },
])(
  "each confirmed report costs one credit when the first is $first and the balance is $credits",
  async ({ credits, first, status }) => {
    const upload = await draft(0, credits);
    const { userId, id, app } = upload;
    const profileId = await addParent(userId);
    if (first === "queued") expect((await upload.confirm()).status).toBe(200);

    const second = await upload.create(profileId);
    expect(second.status).toBe(status);
    expect(await upload.rows()).toEqual([{ id, status: first }]);
    expect(await upload.ledger()).toMatchObject([{ reason: "grant", delta: credits }]);
    expect(await upload.queued()).toHaveLength(first === "queued" ? 1 : 0);

    const rows = await upload.rows(profileId);
    expect(rows).toHaveLength(status === 201 ? 1 : 0);
    const reportId = rows[0]?.id ?? id;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await app.request(`/reports/${reportId}/uploaded`, { method: "POST" });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: reportId, status: "queued" });
      await chargeReport(reportId, "job");
    }

    const expectedIds = [reportId];
    if (first === "queued" && status === 201) {
      await chargeReport(id, "job");
      expectedIds.push(id);
    }
    const queued = await upload.queued();
    expect(queued).toHaveLength(expectedIds.length);
    const debits = (await upload.ledger()).filter((row) => row.reason === "upload");
    expect(debits).toHaveLength(expectedIds.length);
    for (const expectedId of expectedIds) {
      expect(queued).toContainEqual(
        expect.objectContaining({
          kind: "process_report",
          payload: { reportId: expectedId, userId },
        }),
      );
      expect(debits).toContainEqual(expect.objectContaining({ reportId: expectedId, delta: -1 }));
    }
  },
);

test("a failed upload URL leaves the only credit available for the next report", async () => {
  const upload = await draft(0);
  expect((await upload.remove()).status).toBe(204);
  const before = await upload.ledger();
  createSignedUploadUrl.mockRejectedValueOnce(new Error("Storage unavailable"));

  expect((await upload.create()).status).toBe(500);
  expect((await upload.create()).status).toBe(201);
  expect(await upload.ledger()).toEqual(before);
});

test.each([
  { files: "complete", minutes: 61 },
  { files: "incomplete", minutes: 61 },
  { files: "checked as the draft expires", minutes: 59 },
] as const)(
  "an expired draft requires a new upload when the files are $files",
  async ({ files, minutes }) => {
    const upload = await draft(minutes);
    list.mockImplementationOnce(async () => {
      if (minutes === 59) await upload.expire();
      return files === "incomplete" ? [] : objects;
    });
    const before = await upload.ledger();
    const response = await upload.confirm();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      title: "This upload is too old. Upload the report again.",
    });
    const [row] = await db.select().from(reports).where(eq(reports.id, upload.id));
    expect(row?.status).toBe("draft");
    expect(await upload.queued()).toEqual([]);
    expect(await upload.ledger()).toEqual(before);
  },
);

test("a 59-minute draft with missing files stays a draft without a job or ledger change", async () => {
  const upload = await draft(59);
  list.mockResolvedValue([]);
  const before = await upload.ledger();
  const response = await upload.confirm();

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ title: "Some files did not finish uploading" });
  const [row] = await db.select().from(reports).where(eq(reports.id, upload.id));
  expect(row?.status).toBe("draft");
  expect(await upload.queued()).toEqual([]);
  expect(await upload.ledger()).toEqual(before);
});

test("a 59-minute draft confirms and queues one job", async () => {
  const upload = await draft(59);
  const response = await upload.confirm();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: upload.id, status: "queued" });
  expect(await upload.queued()).toMatchObject([
    { kind: "process_report", payload: { reportId: upload.id } },
  ]);
});

test("confirming a queued report again after an hour returns 200 without another job", async () => {
  const upload = await draft(59);
  expect((await upload.confirm()).status).toBe(200);
  await chargeReport(upload.id, "job");
  const charged = await upload.ledger();
  await upload.expire();
  const response = await upload.confirm();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: upload.id, status: "queued" });
  expect(await upload.queued()).toHaveLength(1);
  expect(await upload.ledger()).toEqual(charged);
});

test("the hard stop refuses an owner's retry and leaves the report failed", async () => {
  const upload = await draft(0);
  expect((await upload.confirm()).status).toBe(200);
  const previous = env.CLAUDE_HARD_STOP;
  env.CLAUDE_HARD_STOP = true;
  onTestFinished(() => {
    env.CLAUDE_HARD_STOP = previous;
  });

  const retry = () => upload.app.request(`/reports/${upload.id}/retry`, { method: "POST" });
  expect((await retry()).status).toBe(409);
  await chargeReport(upload.id, "job");
  await failReport(upload.id, new Error("Read failed"));
  await db.update(jobs).set({ status: "failed" }).where(eq(jobs.userId, upload.userId));
  const ledger = await upload.ledger();
  const response = await retry();

  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    title: "MediWise cannot read reports at the moment. Try again later.",
  });
  expect(await upload.rows()).toEqual([{ id: upload.id, status: "failed" }]);
  expect(await upload.queued()).toMatchObject([{ status: "failed" }]);
  expect(await upload.ledger()).toEqual(ledger);
});

test("concurrent confirmations queue one read with one debit", async () => {
  const upload = await draft(0);
  const responses = await Promise.all([upload.confirm(), upload.confirm()]);
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  expect(await upload.queued()).toHaveLength(1);
  await Promise.all([chargeReport(upload.id, "job"), chargeReport(upload.id, "job")]);
  expect((await upload.ledger()).filter((row) => row.reason === "upload")).toHaveLength(1);
});

test("a retry over the page limit stores the failure and keeps the credit", async () => {
  const upload = await draft(0);
  const before = await upload.ledger();
  await db.update(reports).set({ status: "failed" }).where(eq(reports.id, upload.id));
  const count = vi.spyOn(poppler, "pdfPageCount").mockResolvedValue(101);
  onTestFinished(() => count.mockRestore());
  const path = `/reports/${upload.id}`;
  const response = await upload.app.request(`${path}/retry`, { method: "POST" });
  expect(response.status).toBe(422);
  expect(await (await upload.app.request(path)).json()).toMatchObject({
    status: "failed",
    error: "This report has more than 100 pages. Upload 100 pages or fewer.",
    canRetry: false,
  });
  expect(await upload.queued()).toEqual([]);
  expect(await upload.ledger()).toEqual(before);
});
