import { inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { expect, onTestFinished, test } from "vitest";
import { db } from "../db/client.js";
import { jobs } from "../db/schema.js";
import { claimJob } from "./jobs.repo.js";

test("due reports and other claimable work run before older payment checks", async () => {
  const check = randomUUID();
  const report = randomUUID();
  const other = randomUUID();
  const future = randomUUID();
  const ids = [check, report, other, future];
  onTestFinished(async () => {
    await db.delete(jobs).where(inArray(jobs.id, ids));
  });
  await db.transaction(async (tx) => {
    await tx.select({ id: jobs.id }).from(jobs).for("update");
    await db.insert(jobs).values([
      {
        id: check,
        kind: "reconcile_payment",
        payload: { orderId: randomUUID() },
        runAfter: sql`now() - interval '2 hours'`,
      },
      {
        id: report,
        kind: "process_report",
        payload: { reportId: randomUUID() },
        runAfter: sql`now() - interval '1 hour'`,
      },
      {
        id: other,
        kind: "other",
        payload: {},
        status: "running",
        updatedAt: sql`now() - interval '11 minutes'`,
      },
      { id: future, kind: "process_report", payload: {}, runAfter: sql`now() + interval '1 hour'` },
    ]);
    expect((await claimJob())?.id).toBe(report);
    expect((await claimJob())?.id).toBe(other);
    expect((await claimJob())?.id).toBe(check);
    expect(await claimJob()).toBeUndefined();
  });
});
