import { asc, eq, inArray, sql, TransactionRollbackError } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, onTestFinished, test, vi } from "vitest";
import { updateJob } from "../jobs/jobs.repo.js";
import { reportUsage, type StepUsage, usageTotals } from "../modules/extraction/index.js";
import { saveTranslation, translationStamp } from "../modules/reports/reports.repo.js";
import { db } from "./client.js";
import { retireJobs } from "./fragments.js";
import { jobs, profiles, readUsage, reports, userKeys } from "./schema.js";
import { forgetUserKey } from "./user-keys.js";

const counts = {
  model: "claude-sonnet-5-5",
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
  unrecordedCacheWriteTokens: 8,
  longUnrecordedCacheWriteTokens: 9,
} satisfies Required<StepUsage>;

const malformedCounts = {
  extract: "12",
  findings: { value: 12 },
  studies: [12],
  studyScans: true,
  translate: null,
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

test("the installed migration journal and projection include 0038", async () => {
  const [journal] = await db.execute<{ installed: boolean }>(sql`
    select exists (
      select 1 from drizzle.__drizzle_migrations where created_at = 1798675200000
    ) as installed
  `);
  expect(journal?.installed).toBe(true);

  const usage = { extract: allCounts };
  const [projected] = await db.execute<{ usage: unknown }>(sql`
    select public.read_usage_numbers(${JSON.stringify(usage)}::jsonb) as usage
  `);
  expect(projected?.usage).toEqual(usage);
});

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

    const translation = { ...allCounts, outputTokens: 20 };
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

test("a read keeps all usage fields and omits nulls and diagnostics", async () => {
  const { id, reportId, rows } = await fixture();
  const extract = { ...allCounts, rejections: ["test reason"], dropped: ["test text"] };
  const translate = { ...counts, unrecordedCacheWriteTokens: 0 };
  const usage = { ...reportUsage(), extract, translate };
  await db.insert(jobs).values({
    id,
    kind: "process_report",
    payload: { reportId },
    usage: sql`${JSON.stringify({
      ...usage,
      translate: { ...translate, longUnrecordedCacheWriteTokens: null },
    })}::jsonb`,
  });
  const [read] = await rows();
  expect(read?.usage).toEqual({ ...usage, extract: allCounts });
});

test("live writes keep numeric counts and valid model and step identifiers", async () => {
  const { id, reportId, rows } = await fixture();
  const { model, ...numericCounts } = allCounts;
  const malformedSteps = Object.fromEntries(
    Object.entries(malformedCounts).map(([step, value]) => {
      const fields = Object.fromEntries(Object.keys(numericCounts).map((name) => [name, value]));
      return [step, { model, ...fields }];
    }),
  );
  const narrative = { ...allCounts, model: "claude-fable-5-20261231" };
  const usage = {
    ...malformedSteps,
    classify: { ...allCounts, model: "reportSummary" },
    map: { ...allCounts, model: 123 },
    "invalid step": allCounts,
    reportSummary: allCounts,
    narrative,
  };
  await db.insert(jobs).values({
    id,
    kind: "process_report",
    payload: { reportId },
    usage: sql`${JSON.stringify(usage)}::jsonb`,
  });
  const [read] = await rows();
  expect(read?.usage).toEqual({
    ...Object.fromEntries(Object.keys(malformedCounts).map((step) => [step, { model }])),
    classify: numericCounts,
    map: numericCounts,
    narrative,
  });
});

test("the projection returns an empty object for non-object roots", async () => {
  const projected = await db.execute<{ usage: unknown }>(sql`
    select public.read_usage_numbers(usage) as usage
    from (values
      (null::jsonb), ('null'::jsonb), ('[]'::jsonb),
      ('"text"'::jsonb), ('1'::jsonb), ('true'::jsonb)
    ) as roots(usage)
  `);
  expect(projected.map((row) => row.usage)).toEqual([{}, {}, {}, {}, {}, {}]);
});

test.each(["unrecordedCacheWriteTokens", "longUnrecordedCacheWriteTokens"] as const)(
  "a job update with only %s changed updates the kept count",
  async (field) => {
    const { id, reportId, rows } = await fixture();
    const usage = { ...reportUsage(), extract: allCounts };
    await db.insert(jobs).values({ id, kind: "process_report", payload: { reportId }, usage });
    const updated = { ...usage, extract: { ...allCounts, [field]: 0 } };
    await db.update(jobs).set({ usage: updated }).where(eq(jobs.id, id));
    const [read] = await rows();
    expect(read?.usage).toEqual(updated);
  },
);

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

test.each(["0037_read_usage_fields", "0038_read_usage_cache_writes"])(
  "%s blocks job writes until its transaction ends",
  async (tag) => {
    const { id, reportId, rows } = await fixture();
    const usage = { ...reportUsage(), extract: allCounts, translate: counts };
    await db.insert(jobs).values({ id, kind: "process_report", payload: { reportId }, usage });
    const translate = { ...allCounts, outputTokens: 42 };
    await saveTranslation(reportId, { hi: { status: "done", text: {} } }, translate, () => false);
    const newest = {
      ...usage,
      extract: {
        ...allCounts,
        inputTokens: 33,
        unrecordedCacheWriteTokens: 0,
        longUnrecordedCacheWriteTokens: 44,
      },
    };

    let waitingWrite: Promise<PromiseSettledResult<number>[]> | undefined;
    const transaction = db.transaction(async (tx) => {
      for (const statement of migrationStatements(tag)) await tx.execute(sql.raw(statement));
      const write = db.transaction(async (writer) => {
        await writer.execute(sql`SET LOCAL lock_timeout = '250ms'`);
        await writer.insert(jobs).values({ id: randomUUID(), kind: "other", payload: {} });
        writer.rollback();
      });
      await expect(write).rejects.toSatisfy((error: unknown) => {
        const cause = error instanceof Error ? (error.cause ?? error) : error;
        return cause instanceof Error && "code" in cause && cause.code === "55P03";
      });

      waitingWrite = Promise.allSettled([
        db.transaction(async (writer) => {
          await writer.execute(sql`SET LOCAL lock_timeout = '5s'`);
          const result = await writer.update(jobs).set({ usage: newest }).where(eq(jobs.id, id));
          return result.count;
        }),
      ]);
      await vi.waitFor(
        async () => {
          const waiting = await tx.execute(sql`
            select pid from pg_locks
            where relation = 'public.jobs'::regclass and mode = 'RowExclusiveLock' and not granted
              and pg_backend_pid() = any(pg_blocking_pids(pid))
          `);
          expect(waiting).toHaveLength(1);
        },
        { interval: 10, timeout: 2000 },
      );
      tx.rollback();
    });
    try {
      await expect(transaction).rejects.toBeInstanceOf(TransactionRollbackError);
    } finally {
      await waitingWrite;
    }
    expect(await waitingWrite).toEqual([{ status: "fulfilled", value: 1 }]);
    const [read] = await rows();
    expect(read?.usage).toEqual({ ...newest, translate });
  },
  15_000,
);

test("the preflight counts malformed job usage that 0037 would retain", async () => {
  const runbook = new URL("../../../../docs/DEPLOY.md", import.meta.url);
  const queryBlock = /```sql\r?\n(select count\(\*\) as jobs_with_invalid_usage\b[\s\S]*?)\r?\n```/;
  const preflight = readFileSync(runbook, "utf8").match(queryBlock)?.[1];
  if (!preflight) throw new Error("Missing jobs_with_invalid_usage query in DEPLOY.md");

  const { id, reportId } = await fixture();
  const usage = { extract: { unrecordedCalls: "ExamplePatient" } };
  const transaction = db.transaction(async (tx) => {
    /** Setup migrates to the latest version. Restore the 0036 functions inside the rollback. */
    for (const name of ["read_usage_numbers", "keep_read_usage"]) {
      const definition = migrationStatements("0036_read_usage").find((statement) =>
        statement.trimStart().startsWith(`CREATE FUNCTION public.${name}(`),
      );
      if (!definition) throw new Error(`Missing 0036 definition for ${name}`);
      await tx.execute(
        sql.raw(definition.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION")),
      );
    }

    const query = sql.raw(preflight);
    const [before] = await tx.execute<{ jobs_with_invalid_usage: string }>(query);
    await tx.insert(jobs).values({
      id,
      kind: "process_report",
      payload: { reportId },
      usage: sql`${JSON.stringify(usage)}::jsonb`,
    });
    const [after] = await tx.execute<{ jobs_with_invalid_usage: string }>(query);
    expect(before?.jobs_with_invalid_usage).toBeDefined();
    expect(Number(after?.jobs_with_invalid_usage)).toBe(
      Number(before?.jobs_with_invalid_usage) + 1,
    );

    const [original] = await tx.select().from(readUsage).where(eq(readUsage.id, id));
    expect(original?.usage).toEqual({ extract: {} });

    for (const statement of migrationStatements("0037_read_usage_fields")) {
      await tx.execute(sql.raw(statement));
    }
    const [retained] = await tx.select().from(readUsage).where(eq(readUsage.id, id));
    expect(retained?.usage).toEqual(usage);
    tx.rollback();
  });
  await expect(transaction).rejects.toBeInstanceOf(TransactionRollbackError);
});

test("0038 follows the 0037 backfill and restores the two cache write counts", async () => {
  const fields = migrationStatements("0037_read_usage_fields");
  const cacheWrites = migrationStatements("0038_read_usage_cache_writes");
  const { id, otherId, reportId } = await fixture();
  const payload = { reportId };
  const extract = { ...allCounts, rejections: ["test reason"], dropped: ["test text"] };
  const usage = { ...reportUsage(), extract, translate: counts };
  const kept = {
    ...usage,
    extract: { ...counts, inputTokens: 42 },
    translate: { ...counts, outputTokens: 40 },
  };
  const { unrecordedCacheWriteTokens, longUnrecordedCacheWriteTokens, ...previousCounts } =
    allCounts;
  const attributes = sql`
    select
      pg_get_userbyid(proowner) as owner,
      coalesce(proacl, acldefault('f', proowner))::text as grants,
      prosecdef as security_definer,
      provolatile as volatility,
      proconfig as configuration
    from pg_proc
    where oid = 'public.read_usage_numbers(jsonb)'::regprocedure
  `;
  const transaction = db.transaction(async (tx) => {
    await tx.insert(jobs).values([
      { id, kind: "process_report", payload, usage },
      { id: otherId, kind: "other", payload, usage },
    ]);
    await tx.update(readUsage).set({ usage: kept }).where(eq(readUsage.id, id));
    await tx.insert(readUsage).values({ id: otherId, reportId, usage: kept });
    for (const statement of fields) await tx.execute(sql.raw(statement));
    const [afterFields] = await tx.select().from(readUsage).where(eq(readUsage.id, id));
    expect(afterFields?.usage).toEqual({ ...kept, extract: previousCounts });

    const [before] = await tx.execute(attributes);
    expect(before).toMatchObject({
      owner: expect.any(String),
      grants: expect.any(String),
      security_definer: false,
      volatility: "i",
      configuration: null,
    });
    for (const statement of cacheWrites) await tx.execute(sql.raw(statement));
    const [after] = await tx.execute(attributes);
    expect(after).toEqual(before);
    const [read] = await tx.select().from(readUsage).where(eq(readUsage.id, id));
    expect(read?.usage).toEqual({
      ...kept,
      extract: { ...previousCounts, unrecordedCacheWriteTokens, longUnrecordedCacheWriteTokens },
    });
    const [other] = await tx.select().from(readUsage).where(eq(readUsage.id, otherId));
    expect(other?.usage).toEqual(kept);
    tx.rollback();
  });
  await expect(transaction).rejects.toBeInstanceOf(TransactionRollbackError);
});

function migrationStatements(tag: string) {
  const migration = new URL(`./migrations/${tag}.sql`, import.meta.url);
  return readFileSync(migration, "utf8").split("--> statement-breakpoint");
}

test("0038 fills only absent cache write counts in existing non-translation steps", async () => {
  const statements = migrationStatements("0038_read_usage_cache_writes");
  const backfill = statements.pop();
  if (!backfill) throw new Error("Missing read_usage cache write backfill");
  const id = randomUUID();
  const deletedId = randomUUID();
  const retiredId = randomUUID();
  const nullId = randomUUID();
  const jsonNullId = randomUUID();
  const noReadId = randomUUID();
  const unchangedIds = [deletedId, retiredId, nullId, jsonNullId];
  const payload = { reportId: randomUUID() };
  const kept = {
    "invalid step": counts,
    reportSummary: counts,
    extract: { ...counts, inputTokens: 42, unrecordedCacheWriteTokens: 0 },
    classify: { ...counts, longUnrecordedCacheWriteTokens: null },
    map: counts,
    findings: counts,
    studies: counts,
    studyScans: counts,
    translate: counts,
  };
  const usage = {
    "invalid step": allCounts,
    reportSummary: allCounts,
    extract: { ...allCounts, dropped: ["test text"] },
    classify: { ...allCounts, model: "reportSummary", unrecordedCacheWriteTokens: 0 },
    map: { ...counts, unrecordedCacheWriteTokens: null, longUnrecordedCacheWriteTokens: "12" },
    narrative: allCounts,
    studies: { unrecordedCacheWriteTokens: { value: 12 }, longUnrecordedCacheWriteTokens: [12] },
    studyScans: { unrecordedCacheWriteTokens: true, longUnrecordedCacheWriteTokens: null },
    translate: allCounts,
  };
  const candidate = { ...reportUsage(), extract: allCounts };
  const transaction = db.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(sql.raw(statement));
    await tx.insert(jobs).values([
      { id, kind: "process_report", payload, usage: sql`${JSON.stringify(usage)}::jsonb` },
      { id: deletedId, kind: "process_report", payload, usage: candidate },
      { id: retiredId, kind: "process_report", payload, usage: candidate },
      { id: nullId, kind: "process_report", payload, usage: null },
      { id: jsonNullId, kind: "process_report", payload, usage: sql`'null'::jsonb` },
      { id: noReadId, kind: "process_report", payload, usage: candidate },
    ]);
    await tx.delete(jobs).where(eq(jobs.id, deletedId));
    const retiredUserId = randomUUID();
    await retireJobs(tx, eq(jobs.id, retiredId), retiredUserId);
    const [retired] = await tx.select().from(jobs).where(eq(jobs.userId, retiredUserId));
    expect(retired?.id).toBeDefined();
    expect(retired?.id).not.toBe(retiredId);
    await tx.delete(readUsage).where(eq(readUsage.id, noReadId));
    const keptJson = sql`${JSON.stringify(kept)}::jsonb`;
    await tx
      .update(readUsage)
      .set({ usage: keptJson })
      .where(inArray(readUsage.id, [id, deletedId, retiredId]));
    await tx.insert(readUsage).values([
      { id: nullId, reportId: payload.reportId, usage: keptJson },
      { id: jsonNullId, reportId: payload.reportId, usage: keptJson },
    ]);

    expect((await tx.execute(sql.raw(backfill))).count).toBe(1);
    const [read] = await tx.select().from(readUsage).where(eq(readUsage.id, id));
    expect(read?.usage).toEqual({
      ...kept,
      extract: {
        ...kept.extract,
        longUnrecordedCacheWriteTokens: allCounts.longUnrecordedCacheWriteTokens,
      },
      classify: { ...kept.classify, unrecordedCacheWriteTokens: 0 },
    });
    const unchanged = await tx.select().from(readUsage).where(inArray(readUsage.id, unchangedIds));
    expect(unchanged.map((row) => row.usage)).toEqual(unchangedIds.map(() => kept));
    expect(await tx.select().from(readUsage).where(eq(readUsage.id, noReadId))).toEqual([]);
    expect((await tx.execute(sql.raw(backfill))).count).toBe(0);
    tx.rollback();
  });
  await expect(transaction).rejects.toBeInstanceOf(TransactionRollbackError);
});
