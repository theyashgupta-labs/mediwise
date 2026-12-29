import { asc, eq, inArray, sql, TransactionRollbackError } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, onTestFinished, test } from "vitest";
import { updateJob } from "../jobs/jobs.repo.js";
import { reportUsage, usageTotals } from "../modules/extraction/index.js";
import { saveTranslation, translationStamp } from "../modules/reports/reports.repo.js";
import { db } from "./client.js";
import { retireJobs } from "./fragments.js";
import { jobs, profiles, readUsage, reports, userKeys } from "./schema.js";
import { forgetUserKey } from "./user-keys.js";

const counts = {
  model: "test-model",
  inputTokens: 11,
  cachedInputTokens: 12,
  cacheWriteTokens: 13,
  outputTokens: 14,
};

const allCounts = {
  ...counts,
  longInputTokens: 1,
  longCachedInputTokens: 2,
  longCacheWriteTokens: 3,
  longOutputTokens: 4,
  unrecordedCalls: 5,
  unrecordedInputTokens: 6,
  unrecordedOutputTokens: 7,
};

async function fixture() {
  const ownerUserId = randomUUID();
  const profileId = randomUUID();
  const reportId = randomUUID();
  const id = randomUUID();
  const otherId = randomUUID();
  const jobIds = [id, otherId];
  onTestFinished(async () => {
    await db.delete(jobs).where(inArray(jobs.id, jobIds));
    await db.delete(readUsage).where(inArray(readUsage.id, jobIds));
    await db.delete(profiles).where(eq(profiles.id, profileId));
    await db.delete(userKeys).where(eq(userKeys.userId, ownerUserId));
    forgetUserKey(ownerUserId);
  });
  await db
    .insert(profiles)
    .values({ id: profileId, ownerUserId, name: "Test", relation: "self", ancestry: "unknown" });
  await db.insert(reports).values({ id: reportId, profileId, sourceKind: "pdf" });
  const rows = () =>
    db
      .select()
      .from(readUsage)
      .where(inArray(readUsage.id, jobIds))
      .orderBy(asc(readUsage.createdAt), asc(readUsage.id));
  return { id, otherId, reportId, profileId, rows };
}

test("a read keeps only model and token counts through retries and deletion", async () => {
  const { id, profileId, reportId, rows } = await fixture();
  const createdAt = new Date("2025-01-01");
  const job = { id, attempts: 0 };
  await db.insert(jobs).values({
    ...job,
    status: "running",
    kind: "process_report",
    payload: { reportId },
    createdAt,
  });
  const usage = { ...reportUsage(), extract: counts };
  const extra = { ...counts, rejections: ["test reason"], dropped: ["test text"] };
  const first = { ...usage, extract: extra };
  await updateJob(
    job,
    { status: "running", error: null, ...usageTotals(first), usage: first },
    true,
  );
  expect(await rows()).toEqual([{ id, reportId, createdAt, usage }]);

  const replacement = { ...usage, extract: { ...counts, inputTokens: 42 } };
  await updateJob(
    job,
    { status: "done", error: null, ...usageTotals(replacement), usage: replacement },
    false,
  );
  const expected = [{ id, reportId, createdAt, usage: replacement }];
  expect(await rows()).toEqual(expected);

  await db.delete(jobs).where(eq(jobs.id, id));
  await db.delete(reports).where(eq(reports.id, reportId));
  await db.delete(profiles).where(eq(profiles.id, profileId));
  expect(await rows()).toEqual(expected);
});

test("other jobs and reads without usage leave no usage row", async () => {
  const { id, otherId, reportId, rows } = await fixture();
  const payload = { reportId };
  await db.insert(jobs).values([
    { id, kind: "other", payload, usage: reportUsage() },
    { id: otherId, kind: "process_report", payload, usage: null },
  ]);
  expect(await rows()).toEqual([]);
});

test.each([false, true])(
  "a translation adds counts only to the newest read (jobs deleted = %s)",
  async (deleted) => {
    const { id, otherId, reportId, rows } = await fixture();
    const usage = { ...reportUsage(), extract: counts };
    const job = { kind: "process_report", payload: { reportId }, usage };
    const older = new Date("2025-01-01");
    const newer = new Date("2025-01-02");
    await db.insert(jobs).values([
      { ...job, id, createdAt: newer },
      { ...job, id: otherId, createdAt: older },
    ]);
    if (deleted) await db.delete(jobs).where(inArray(jobs.id, [id, otherId]));

    const translation = { ...counts, outputTokens: 20 };
    const extra = { ...translation, dropped: ["test text"] };
    const stamp = await translationStamp(reportId);
    await saveTranslation(
      reportId,
      { hi: { status: "done", text: {} } },
      extra,
      (current) => current !== stamp,
    );
    expect(await rows()).toEqual([
      { id: otherId, reportId, createdAt: older, usage },
      { id, reportId, createdAt: newer, usage: { ...usage, translate: translation } },
    ]);
    if (!deleted) {
      const [jobRow] = await db.select().from(jobs).where(eq(jobs.id, id));
      expect(jobRow?.usage).toEqual(usage);
    }
  },
);

test("the backfill skips other jobs, JSON null and extra text", async () => {
  const migration = new URL("./migrations/0036_read_usage.sql", import.meta.url);
  const backfill = readFileSync(migration, "utf8")
    .split("--> statement-breakpoint")
    .find((statement) => statement.trimStart().startsWith("INSERT INTO public.read_usage"));
  if (!backfill) throw new Error("Missing read_usage backfill");

  const reportId = randomUUID();
  const payload = { reportId };
  const id = randomUUID();
  const otherId = randomUUID();
  const nullId = randomUUID();
  const jobIds = [id, otherId, nullId];
  const usage = { ...reportUsage(), extract: counts };
  const extra = { ...counts, rejections: ["test reason"], dropped: ["test text"] };
  const createdAt = new Date("2025-01-01");
  const transaction = db.transaction(async (tx) => {
    await tx.insert(jobs).values([
      { id, kind: "process_report", payload, createdAt, usage: { ...usage, extract: extra } },
      { id: otherId, kind: "other", payload, usage },
      { id: nullId, kind: "process_report", payload, usage: sql`'null'::jsonb` },
    ]);
    await tx.delete(readUsage).where(inArray(readUsage.id, jobIds));
    await tx.execute(sql.raw(backfill));
    const rows = await tx.select().from(readUsage).where(inArray(readUsage.id, jobIds));
    expect(rows).toEqual([{ id, reportId, createdAt, usage }]);
    tx.rollback();
  });
  await expect(transaction).rejects.toBeInstanceOf(TransactionRollbackError);
});

test("retiring a legacy job removes rejections and keeps the newer read counts", async () => {
  const { id, reportId } = await fixture();
  const translate = { ...counts, rejections: ["test reason"] };
  const usage = { ...reportUsage(), extract: counts, translate };
  const kept = {
    ...usage,
    extract: { ...counts, inputTokens: 32 },
    translate: { ...counts, outputTokens: 45 },
  };
  const userId = randomUUID();
  const transaction = db.transaction(async (tx) => {
    await tx.insert(jobs).values({ id, kind: "process_report", payload: { reportId }, usage });
    await tx.update(readUsage).set({ usage: kept }).where(eq(readUsage.id, id));
    await retireJobs(tx, eq(jobs.id, id), userId);
    const [retired] = await tx.select().from(jobs).where(eq(jobs.userId, userId));
    expect(retired?.usage).toEqual({ ...usage, translate: counts });
    const [read] = await tx.select().from(readUsage).where(eq(readUsage.id, id));
    expect(read?.usage).toEqual(kept);
    tx.rollback();
  });
  await expect(transaction).rejects.toBeInstanceOf(TransactionRollbackError);
});

test("a read keeps long and unrecorded counts and excludes rejected and dropped text", async () => {
  const { id, reportId, rows } = await fixture();
  const extract = { ...allCounts, rejections: ["test reason"], dropped: ["test text"] };
  const usage = { ...reportUsage(), extract };
  await db.insert(jobs).values({ id, kind: "process_report", payload: { reportId }, usage });
  const [read] = await rows();
  expect(read?.usage).toEqual({ ...usage, extract: allCounts });
});

test.each([false, true])(
  "a late job save updates extraction and keeps the saved translation (older translation = %s)",
  async (legacy) => {
    const { id, reportId, rows } = await fixture();
    const usage = { ...reportUsage(), extract: counts, ...(legacy && { translate: counts }) };
    const job = { id, attempts: 0 };
    await db.insert(jobs).values({
      ...job,
      kind: "process_report",
      status: "running",
      payload: { reportId },
      usage,
    });
    const translate = { ...counts, outputTokens: 42 };
    await saveTranslation(reportId, { hi: { status: "done", text: {} } }, translate, () => false);
    const late = { ...usage, extract: { ...counts, inputTokens: 33 } };
    await updateJob(job, { status: "done", error: null, ...usageTotals(late), usage: late }, false);
    const [read] = await rows();
    expect(read?.usage).toEqual({ ...late, translate });
  },
);

test("the field migration blocks job writes until its transaction ends", async () => {
  const migration = new URL("./migrations/0037_read_usage_fields.sql", import.meta.url);
  const statements = readFileSync(migration, "utf8").split("--> statement-breakpoint");
  const transaction = db.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(sql.raw(statement));
    const write = db.transaction(async (writer) => {
      await writer.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await writer.insert(jobs).values({ id: randomUUID(), kind: "other", payload: {} });
      writer.rollback();
    });
    await expect(write).rejects.toSatisfy((error: unknown) => {
      const cause = error instanceof Error ? (error.cause ?? error) : error;
      return cause instanceof Error && "code" in cause && cause.code === "55P03";
    });
    tx.rollback();
  });
  await expect(transaction).rejects.toBeInstanceOf(TransactionRollbackError);
});

test("the backfill restores counts and preserves translations and unrelated rows", async () => {
  const migration = new URL("./migrations/0037_read_usage_fields.sql", import.meta.url);
  const backfill = readFileSync(migration, "utf8")
    .split("--> statement-breakpoint")
    .find((statement) => statement.trimStart().startsWith("UPDATE public.read_usage"));
  if (!backfill) throw new Error("Missing read_usage field backfill");

  const { id, otherId, reportId } = await fixture();
  const payload = { reportId };
  const extract = { ...allCounts, rejections: ["test reason"], dropped: ["test text"] };
  const usage = { ...reportUsage(), extract, translate: counts };
  const kept = { ...usage, extract: counts, translate: { ...counts, outputTokens: 40 } };
  const transaction = db.transaction(async (tx) => {
    await tx.insert(jobs).values([
      { id, kind: "process_report", payload, usage },
      { id: otherId, kind: "other", payload, usage },
    ]);
    await tx.update(readUsage).set({ usage: kept }).where(eq(readUsage.id, id));
    await tx.insert(readUsage).values({ id: otherId, reportId, usage: kept });
    await tx.execute(sql.raw(backfill));
    const [read] = await tx.select().from(readUsage).where(eq(readUsage.id, id));
    expect(read?.usage).toEqual({ ...kept, extract: allCounts });
    const [other] = await tx.select().from(readUsage).where(eq(readUsage.id, otherId));
    expect(other?.usage).toEqual(kept);
    tx.rollback();
  });
  await expect(transaction).rejects.toBeInstanceOf(TransactionRollbackError);
});
