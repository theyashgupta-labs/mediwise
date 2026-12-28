import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, expect, test } from "vitest";
import { reportUsage } from "../modules/extraction/index.js";
import { db } from "./client.js";
import { prepareReportStatus, retireJobs } from "./fragments.js";
import { creditsLedger, jobs, userKeys } from "./schema.js";
import { cipherFor, forgetUserKey } from "./user-keys.js";

const userId = randomUUID();

afterAll(async () => {
  await db.delete(creditsLedger).where(eq(creditsLedger.userId, userId));
  await db.delete(userKeys).where(eq(userKeys.userId, userId));
  forgetUserKey(userId);
});

test("a failed report status write preserves the outer transaction", async () => {
  const cipher = await cipherFor(userId);
  const status = await prepareReportStatus(Promise.resolve(cipher), "not-a-uuid", "failed", null);

  const transaction = db.transaction(async (tx) => {
    await tx.insert(creditsLedger).values({ userId, delta: 1, reason: "grant" });
    await status.write(tx);
  });
  await expect(transaction).resolves.toBeUndefined();

  const rows = await db
    .select({ delta: creditsLedger.delta })
    .from(creditsLedger)
    .where(eq(creditsLedger.userId, userId));
  expect(rows).toEqual([{ delta: 1 }]);
  expect(() => status.rethrowAfterCommit()).toThrow(
    expect.objectContaining({ cause: expect.objectContaining({ code: "22P02" }) }),
  );
});

test("account deletion keeps actual usage and estimates at least nine minutes old", async () => {
  await db.transaction(async (tx) => {
    const owner = randomUUID();
    const job = { kind: "lost_usage", status: "failed", userId: owner } as const;
    const usage = reportUsage();
    usage.narrative.unrecordedCalls = 1;
    usage.narrative.unrecordedOutputTokens = 16_000;
    await tx.insert(jobs).values([
      {
        ...job,
        payload: { userId: owner, estimate: true },
        createdAt: sql`now() - interval '8 minutes 59 seconds'`,
        inputTokens: 0,
        outputTokens: 0,
      },
      {
        ...job,
        payload: { userId: owner, estimate: true },
        createdAt: sql`now() - interval '9 minutes'`,
        usage,
        inputTokens: 0,
        outputTokens: 0,
      },
      { ...job, payload: { userId: owner }, inputTokens: 12, outputTokens: 5 },
    ]);

    await retireJobs(tx, eq(jobs.userId, owner), null);

    const rows = await tx
      .select()
      .from(jobs)
      .where(eq(jobs.updatedAt, sql`now()`))
      .orderBy(jobs.inputTokens);
    expect(rows).toMatchObject([
      { userId: null, payload: {}, usage, inputTokens: 0, outputTokens: 0 },
      { userId: null, payload: {}, inputTokens: 12, outputTokens: 5 },
    ]);
    const ids = rows.map((row) => row.id);
    await tx.delete(jobs).where(inArray(jobs.id, ids));
  });
});
