import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { handleError } from "../common/problem.js";
import { db } from "../db/client.js";
import {
  consentRecords,
  creditsLedger,
  jobs,
  profiles,
  reportFiles,
  reports,
  userKeys,
} from "../db/schema.js";
import { forgetUserKey } from "../db/user-keys.js";
import * as storage from "../lib/storage.js";
import type { AuthEnv } from "../middleware/auth.js";
import { giveConsents } from "../modules/consents/index.js";
import { findCreditSummary } from "../modules/credits/credits.repo.js";
import { assertCanRetryReport, chargeReport } from "../modules/credits/index.js";
import { reportUsage } from "../modules/extraction/index.js";
import { processReport, readFailureMessage, reportsRoutes } from "../modules/reports/index.js";
import { requeueFailedReport } from "../modules/reports/reports.repo.js";
import { failProcessReport, handleProcessReport } from "./process-report.job.js";

const createMessage = vi.hoisted(() => vi.fn());
vi.mock("../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/anthropic.js")>()),
  anthropic: { messages: { create: createMessage } },
}));

function labPdf() {
  const lines = [
    "Test name                 Result       Unit       Reference range",
    "Haemoglobin               13.5         g/dL       12-15",
    "Glucose                   92           mg/dL      70-99",
    "Total cholesterol         178          mg/dL      100-199",
  ];
  const stream = `BT /F1 9 Tf 30 800 Td 11 TL ${lines.map((line) => `(${line}) Tj T*`).join(" ")} ET`;
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[4 0 R]/Count 1>>",
    "<</Type/Font/Subtype/Type1/BaseFont/Courier>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F1 3 0 R>>>>/Contents 5 0 R>>",
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

const pdf = labPdf();
const failure = new Error("Claude unavailable");

beforeEach(() => {
  createMessage.mockReset().mockRejectedValue(failure);
  const download = vi.spyOn(storage, "download").mockResolvedValue(pdf);
  const header = vi.spyOn(storage, "readFileHeader").mockResolvedValue(pdf.subarray(0, 1024));
  return () => {
    header.mockRestore();
    download.mockRestore();
  };
});

async function retryAccount(credits = 1) {
  const userId = randomUUID();
  const profileId = randomUUID();
  onTestFinished(async () => {
    forgetUserKey(userId);
    await db.delete(jobs).where(eq(jobs.userId, userId));
    await db.delete(creditsLedger).where(eq(creditsLedger.userId, userId));
    await db.delete(profiles).where(eq(profiles.id, profileId));
    await db.delete(userKeys).where(eq(userKeys.userId, userId));
    await db.delete(consentRecords).where(eq(consentRecords.userId, userId));
  });

  await giveConsents(userId, ["health_data"]);
  await db.insert(creditsLedger).values({ userId, reason: "grant", delta: credits });
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: "Test",
    relation: "self",
    ancestry: "unknown",
  });
  const app = new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", userId);
      await next();
    })
    .route("/reports", reportsRoutes)
    .onError(handleError);

  async function failedReport() {
    const id = randomUUID();
    await db.insert(reports).values({ id, profileId, sourceKind: "pdf", status: "failed" });
    await db.insert(reportFiles).values({
      reportId: id,
      storagePath: `${userId}/${id}/0.pdf`,
      mime: "application/pdf",
      size: pdf.length,
    });
    return id;
  }

  async function runQueuedReads() {
    const queued = await db
      .select()
      .from(jobs)
      .where(
        and(eq(jobs.userId, userId), eq(jobs.status, "queued"), eq(jobs.kind, "process_report")),
      );
    for (const job of queued) {
      try {
        await handleProcessReport(job.payload, reportUsage());
      } catch (error) {
        if (error !== failure) throw error;
        await failProcessReport(job.payload, error);
        await db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, job.id));
      }
    }
  }

  async function seedRefundedReads(count: number) {
    const reportId = await failedReport();
    const entry = { userId, reportId };
    await db.insert(creditsLedger).values(
      Array.from({ length: count }, () => [
        { ...entry, reason: "upload" as const, delta: -1 },
        { ...entry, reason: "refund" as const, delta: 1 },
      ]).flat(),
    );
  }

  return {
    userId,
    app,
    failedReport,
    seedRefundedReads,
    runQueuedReads,
    retry: (id: string) => app.request(`/reports/${id}/retry`, { method: "POST" }),
    jobIds: () =>
      db.select({ id: jobs.id }).from(jobs).where(eq(jobs.userId, userId)).orderBy(jobs.id),
  };
}

test("a charged claim that resumes after a stop cannot spend or refund again", async () => {
  const account = await retryAccount();
  const { userId, app } = account;
  const reportId = await account.failedReport();
  const payload = { userId, reportId };
  await db.update(reports).set({ status: "queued" }).where(eq(reports.id, reportId));
  const claim = { id: randomUUID(), attempts: 1 };
  await db.insert(jobs).values({
    ...claim,
    userId,
    kind: "process_report",
    payload,
    status: "running",
  });
  expect(await chargeReport(reportId, "job")).toBe(true);
  const stop = await app.request(`/reports/${reportId}/draft?keep=1`, { method: "DELETE" });
  expect(stop.status).toBe(204);
  await processReport(reportId, reportUsage(), false, "job", false, claim);
  await handleProcessReport(payload, reportUsage(), claim);
  const ledger = await db.select().from(creditsLedger).where(eq(creditsLedger.reportId, reportId));
  expect(ledger.map((entry) => entry.reason).sort()).toEqual(["refund", "upload"]);
  expect((await findCreditSummary(userId)).balance).toBe(1);
  const history = await db.select().from(jobs).where(eq(jobs.userId, userId));
  expect(history).toMatchObject([{ status: "failed", payload }]);
  expect(history[0]?.id).not.toBe(claim.id);
});

test("an empty study read refunds once and a successful retry costs one net credit", async () => {
  const account = await retryAccount();
  const id = await account.failedReport();
  const payload = { reportId: id };
  const status = async () => {
    const [row] = await db
      .select({ status: reports.status })
      .from(reports)
      .where(eq(reports.id, id));
    return row?.status;
  };
  const refunds = () =>
    db.$count(
      creditsLedger,
      and(eq(creditsLedger.reportId, id), eq(creditsLedger.reason, "refund")),
    );
  const study = {
    page: 1,
    kind: "xray",
    bodyRegion: "Chest",
    performedAt: null,
    signedBy: null,
    findings: "Clear lungs",
    impression: null,
    familyHistory: null,
    measurements: [],
  };
  let studies: object[] = [];
  createMessage.mockImplementation(async ({ tools }: { tools: [{ name: string }] }) => {
    const { name } = tools[0];
    const inputs: Record<string, object> = {
      classify_pages: { pages: ["imaging_report"] },
      record_studies: { studies },
      write_findings: { findings: [] },
    };
    return {
      content: [{ type: "tool_use", name, input: inputs[name] }],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  });

  expect((await account.retry(id)).status).toBe(200);
  const error = await handleProcessReport(payload, reportUsage()).catch(
    (reason: unknown) => reason,
  );
  expect(error).toMatchObject({ status: 422, message: readFailureMessage });
  await failProcessReport(payload, error);
  await failProcessReport(payload, error);
  await db.update(jobs).set({ status: "failed" }).where(eq(jobs.userId, account.userId));
  expect(await status()).toBe("failed");
  expect(await refunds()).toBe(1);
  expect((await findCreditSummary(account.userId)).balance).toBe(1);

  studies = [study];
  expect((await account.retry(id)).status).toBe(200);
  await account.runQueuedReads();
  expect(await status()).toBe("done");
  expect(await refunds()).toBe(1);
  expect((await findCreditSummary(account.userId)).balance).toBe(0);
});

test("retry eleven returns 429 without a job or another read after ten refunds", async () => {
  const account = await retryAccount();
  const id = await account.failedReport();
  for (let i = 0; i < 10; i++) {
    expect((await account.retry(id)).status).toBe(200);
    await account.runQueuedReads();
  }
  expect(createMessage).toHaveBeenCalledTimes(10);
  expect((await findCreditSummary(account.userId)).balance).toBe(1);
  const uploads = await db
    .select({ id: creditsLedger.id })
    .from(creditsLedger)
    .where(and(eq(creditsLedger.userId, account.userId), eq(creditsLedger.reason, "upload")));
  expect(uploads).toHaveLength(10);
  const before = await account.jobIds();

  const response = await account.retry(id);
  const [report] = await db
    .select({ status: reports.status })
    .from(reports)
    .where(eq(reports.id, id));
  await account.runQueuedReads();

  expect(createMessage).toHaveBeenCalledTimes(10);
  expect(response.status).toBe(429);
  expect(await response.json()).toMatchObject({
    title: "MediWise can read your reports 10 times in one day. Try again tomorrow.",
  });
  expect(await account.jobIds()).toEqual(before);
  expect(report?.status).toBe("failed");
});

test("only one parallel retry can queue the last read before it is debited", async () => {
  const account = await retryAccount(2);
  await account.seedRefundedReads(9);
  const first = await account.failedReport();
  const second = await account.failedReport();

  const responses = await Promise.all([account.retry(first), account.retry(second)]);

  expect(responses.map((response) => response.status).sort()).toEqual([200, 429]);
  expect(await account.jobIds()).toHaveLength(1);
  await account.runQueuedReads();
  expect(createMessage).toHaveBeenCalledTimes(1);
});

test("requeuing an already queued report at the limit succeeds without adding a job", async () => {
  const account = await retryAccount();
  const id = await account.failedReport();
  expect((await account.retry(id)).status).toBe(200);
  await account.seedRefundedReads(10);
  const before = await account.jobIds();
  expect(before).toHaveLength(1);

  await expect(
    requeueFailedReport(account.userId, id, assertCanRetryReport),
  ).resolves.toBeUndefined();
  expect(await account.jobIds()).toEqual(before);
});

test("a debit older than one day leaves the tenth read available for a retry", async () => {
  const account = await retryAccount();
  await account.seedRefundedReads(9);
  const id = await account.failedReport();
  const old = { userId: account.userId, reportId: id, createdAt: sql`now() - interval '25 hours'` };
  await db.insert(creditsLedger).values([
    { ...old, reason: "upload", delta: -1 },
    { ...old, reason: "refund", delta: 1 },
  ]);

  expect((await account.retry(id)).status).toBe(200);
  await account.runQueuedReads();
  expect(createMessage).toHaveBeenCalledTimes(1);
});

test("a second user can retry when the first user has reached the daily limit", async () => {
  const first = await retryAccount();
  await first.seedRefundedReads(10);
  const second = await retryAccount();
  const id = await second.failedReport();

  expect((await second.retry(id)).status).toBe(200);
  await second.runQueuedReads();
  expect(createMessage).toHaveBeenCalledTimes(1);
  expect((await first.retry(await first.failedReport())).status).toBe(429);
});
