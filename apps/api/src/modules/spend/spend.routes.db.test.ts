import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { expect, onTestFinished, test } from "vitest";
import { handleError } from "../../common/problem.js";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { assistantQuestions, jobs, paymentOrders } from "../../db/schema.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { reportUsage, stepUsage } from "../extraction/index.js";
import { spendRoutes } from "./spend.routes.js";
import type { getSpendSummary } from "./spend.service.js";

test("admin spend includes refunded purchases but excludes unpaid and prior month orders", async () => {
  const userId = randomUUID();
  const checkOrder = randomUUID();
  const admin = env.ADMIN_USER_ID;
  onTestFinished(async () => {
    env.ADMIN_USER_ID = admin;
    await db.delete(paymentOrders).where(eq(paymentOrders.userId, userId));
    await db.delete(jobs).where(eq(jobs.userId, userId));
    await db.delete(jobs).where(sql`${jobs.payload}->>'orderId' = ${checkOrder}`);
    await db.delete(assistantQuestions).where(eq(assistantQuestions.userId, userId));
  });
  env.ADMIN_USER_ID = userId;
  const app = new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", userId);
      await next();
    })
    .route("/admin", spendRoutes)
    .onError(handleError);
  async function summary() {
    const response = await app.request("/admin/spend");
    expect(response.status).toBe(200);
    return (await response.json()) as Awaited<ReturnType<typeof getSpendSummary>>;
  }

  const before = await summary();
  const order = { userId, packId: "sample", credits: 3 };
  const earlier = sql`date_trunc('month', now()) - interval '1 day'`;
  await db.insert(paymentOrders).values([
    { ...order, id: randomUUID(), status: "created", amount: 500 },
    {
      ...order,
      id: randomUUID(),
      status: "paid",
      amount: 800,
      paidAt: earlier,
      createdAt: earlier,
    },
    {
      ...order,
      id: randomUUID(),
      status: "paid",
      amount: 1200,
      paidAt: sql`now()`,
      createdAt: earlier,
    },
    { ...order, id: randomUUID(), status: "refunded", amount: 2300, paidAt: sql`now()` },
  ]);
  const usage = reportUsage();
  usage.extract = {
    ...stepUsage("claude-haiku-5-5"),
    inputTokens: 1_000_000,
    cachedInputTokens: 1_000_000,
  };
  const job = { userId, kind: "process_report", payload: { userId } } as const;
  await db.insert(jobs).values(
    Array.from({ length: 3 }, () => ({
      userId: null,
      payload: { orderId: checkOrder },
      kind: "reconcile_payment",
      status: "done" as const,
    })),
  );
  const checksOnly = await summary();
  const anonymous = (row: (typeof before.topUsers)[number]) => row.userId === null;
  expect(checksOnly.topUsers.filter(anonymous)).toEqual(before.topUsers.filter(anonymous));
  expect(checksOnly.reads).toBe(before.reads);
  await db.insert(jobs).values([
    { ...job, status: "done", usage },
    { ...job, status: "failed", inputTokens: 500_000 },
  ]);
  await db.insert(assistantQuestions).values({
    userId,
    usage: { ...stepUsage("claude-sonnet-5-5"), outputTokens: 200_000 },
  });

  const after = await summary();
  expect(after.purchases - before.purchases).toBe(2);
  expect(after.revenuePaise - before.revenuePaise).toBe(3500);
  expect(after.reads - before.reads).toBe(1);
  expect(after.questions - before.questions).toBe(1);
  expect(after.costCents - before.costCents).toBeCloseTo(311, 2);
  const topCosts = [...before.topUsers.map((user) => user.costCents), 311]
    .sort((a, b) => b - a)
    .slice(0, 10);
  expect(after.topUsers.map((user) => user.costCents)).toEqual(topCosts);
  if (before.topUsers.length === 10 && before.topUsers[9]!.costCents >= 311) return;
  expect(after.topUsers).toContainEqual({ userId, reads: 1, questions: 1, costCents: 311 });
});
