import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { expect, onTestFinished, test, vi } from "vitest";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { denseHistoryReports, insertDenseHistory } from "../../db/dense-history.js";
import { assistantQuestions, jobs } from "../../db/schema.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { episodesRoutes, profileEpisodesRoutes } from "../episodes/index.js";
import { reportUsage, stepUsage } from "../extraction/index.js";
import { countDraftsLastDay, insertLostUsage } from "./spend.repo.js";
import {
  getSpendSummary,
  isAtDailyCostLimit,
  isDraftLimited,
  isOverBudget,
  recordUsage,
  userCostCentsLast30Days,
  userCostCentsLastDay,
} from "./spend.service.js";

const create = vi.hoisted(() => vi.fn());
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create } },
}));

function jobFor() {
  const userId = randomUUID();
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.userId, userId));
  });
  return { userId, kind: "process_report", payload: {}, status: "done" } as const;
}

test("saving usage twice with the same id stores one row", async () => {
  const { userId } = jobFor();
  const usage = reportUsage();
  usage.narrative.outputTokens = 90;
  const tokens = { id: randomUUID(), usage, inputTokens: 0, outputTokens: 90 };

  await insertLostUsage(userId, tokens);
  await insertLostUsage(userId, tokens);

  const rows = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.userId, userId));
  expect(rows).toEqual([{ id: tokens.id }]);
});

function estimateTokens() {
  const usage = reportUsage();
  usage.narrative = {
    ...stepUsage("claude-sonnet-5-5"),
    unrecordedCalls: 1,
    unrecordedInputTokens: 5_000,
    unrecordedOutputTokens: 16_000,
  };
  return { id: randomUUID(), usage, inputTokens: 0, outputTokens: 0 };
}

test("a userless estimate keeps its marker and stays out of current spend", async () => {
  const tokens = { ...estimateTokens(), estimate: true as const };
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.id, tokens.id));
  });
  const before = await getSpendSummary();
  await insertLostUsage(null, tokens);
  const [row] = await db.select().from(jobs).where(eq(jobs.id, tokens.id));
  expect(row).toMatchObject({ kind: "lost_usage", userId: null, payload: { estimate: true } });
  expect((await getSpendSummary()).costCents).toBe(before.costCents);
});

test("a stranded estimate enters all three spend totals at nine minutes", async () => {
  const { userId } = jobFor();
  const tokens = estimateTokens();
  const before = await getSpendSummary();
  const recent = sql`now() - interval '8 minutes 50 seconds'`;
  await db.insert(jobs).values({
    ...tokens,
    userId,
    kind: "lost_usage",
    status: "failed",
    payload: { userId, estimate: true },
    createdAt: recent,
    updatedAt: recent,
  });

  expect.soft(await userCostCentsLastDay(userId)).toBe(0);
  expect.soft(await userCostCentsLast30Days(userId)).toBe(0);
  expect.soft((await getSpendSummary()).costCents).toBe(before.costCents);

  const stale = sql`now() - interval '9 minutes'`;
  const [row] = await db
    .update(jobs)
    .set({ createdAt: stale, updatedAt: stale })
    .where(eq(jobs.id, tokens.id))
    .returning({ thisMonth: sql<boolean>`${jobs.updatedAt} >= date_trunc('month', now())` });

  expect(await userCostCentsLastDay(userId)).toBe(17);
  expect(await userCostCentsLast30Days(userId)).toBe(17);
  const after = await getSpendSummary();
  expect(after.costCents - before.costCents).toBeCloseTo(row!.thisMonth ? 17 : 0);
});

test("a user with no jobs has no cost in the last day", async () => {
  expect(await userCostCentsLastDay(randomUUID())).toBe(0);
});

test("the daily limit counts the running job once alongside other jobs", async () => {
  const job = jobFor();
  const id = randomUUID();
  const usage = reportUsage();
  usage.extract = { ...stepUsage("claude-sonnet-5-5"), inputTokens: 600_000 };
  await db.insert(jobs).values([
    { ...job, id, status: "running", usage },
    { ...job, inputTokens: 399_999 },
  ]);

  expect(await userCostCentsLastDay(job.userId)).toBeCloseTo(199.9998, 6);
  expect(await userCostCentsLastDay(job.userId, id)).toBeCloseTo(79.9998, 6);
  expect(await isAtDailyCostLimit(job.userId, usage, id)).toBe(false);
  usage.extract.inputTokens++;
  expect(await isAtDailyCostLimit(job.userId, usage, id)).toBe(true);
});

test("a job without usage or token totals adds no cost", async () => {
  const job = jobFor();
  await db.insert(jobs).values({ ...job, usage: null });
  expect(await userCostCentsLastDay(job.userId)).toBe(0);
});

test("only the user's jobs updated in the last 24 hours contribute to the cost", async () => {
  const job = jobFor();
  const other = jobFor();
  const usage = reportUsage();
  usage.extract.model = "claude-haiku-5-5";
  usage.extract.inputTokens = 100_000;
  usage.map.model = "claude-sonnet-5-5";
  usage.map.outputTokens = 125;
  const excluded = reportUsage();
  excluded.extract.model = "claude-haiku-5-5";
  excluded.extract.inputTokens = 1_000_000;
  const older = sql`now() - interval '24 hours 1 minute'`;
  await db.insert(jobs).values([
    { ...job, usage, createdAt: older, updatedAt: sql`now() - interval '23 hours 59 minutes'` },
    { ...job, usage, status: "failed" },
    { ...job, usage: excluded, createdAt: older, updatedAt: older },
    { ...other, usage: excluded, payload: { userId: job.userId } },
  ]);

  expect(await userCostCentsLastDay(job.userId)).toBeCloseTo(2.25, 6);
});

test("only this account's marked usage created in the last 24 hours counts", async () => {
  const job = jobFor();
  const draft = { ...job, kind: "lost_usage", payload: { draft: true } };
  await db.insert(jobs).values([
    { ...draft, userId: jobFor().userId },
    { ...draft, kind: "process_report" },
    { ...draft, payload: {} },
    { ...draft, payload: { draft: false } },
    { ...draft, createdAt: sql`now() - interval '24 hours 1 minute'` },
  ]);
  expect(await countDraftsLastDay(job.userId)).toBe(0);
  await db
    .insert(jobs)
    .values({ ...draft, createdAt: sql`now() - interval '23 hours 59 minutes'` });
  expect(await countDraftsLastDay(job.userId)).toBe(1);
});

test("deleting an episode keeps its draft in the count", async () => {
  const { userId } = jobFor();
  const history = denseHistoryReports("2026-10-13").slice(0, 1);
  const { profileId, reportIds } = await insertDenseHistory(userId, history);
  const app = new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", userId);
      await next();
    })
    .route("/profiles", profileEpisodesRoutes)
    .route("/episodes", episodesRoutes);
  const episode = await app.request(`/profiles/${profileId}/episodes`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Visit", reportIds }),
  });
  const { id } = (await episode.json()) as { id: string };
  const cap = env.CLAUDE_MONTHLY_CAP_CENTS;
  onTestFinished(() => {
    env.CLAUDE_MONTHLY_CAP_CENTS = cap;
  });
  env.CLAUDE_MONTHLY_CAP_CENTS = Number.MAX_SAFE_INTEGER;
  create.mockResolvedValueOnce({
    stop_reason: "refusal",
    content: [],
    usage: { input_tokens: 500, output_tokens: 10 },
  });
  expect((await app.request(`/episodes/${id}`)).status).toBe(200);
  expect(await countDraftsLastDay(userId)).toBe(1);
  expect((await app.request(`/episodes/${id}`, { method: "DELETE" })).status).toBe(204);
  expect(await countDraftsLastDay(userId)).toBe(1);
});

test("Hindi and assistant usage rows have no draft marker", async () => {
  const { userId } = jobFor();
  const hindi = reportUsage();
  hindi.translate = { ...stepUsage("claude-haiku-5-5"), outputTokens: 80 };
  const assistant = reportUsage();
  assistant.narrative.outputTokens = 90;
  await recordUsage(userId, hindi, randomUUID());
  await recordUsage(userId, assistant);
  const rows = await db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.userId, userId));
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(row.payload).not.toHaveProperty("draft");
  expect(await countDraftsLastDay(userId)).toBe(0);
});

test("drafts stop at 400 cents of this user's jobs and questions in the last 30 days", async () => {
  const job = jobFor();
  const other = jobFor();
  const cap = env.CLAUDE_MONTHLY_CAP_CENTS;
  onTestFinished(async () => {
    env.CLAUDE_MONTHLY_CAP_CENTS = cap;
    for (const { userId } of [job, other]) {
      await db.delete(assistantQuestions).where(eq(assistantQuestions.userId, userId));
    }
  });
  env.CLAUDE_MONTHLY_CAP_CENTS = Number.MAX_SAFE_INTEGER;
  const inside = sql`now() - interval '29 days 23 hours 59 minutes'`;
  const outside = sql`now() - interval '30 days 1 minute'`;
  await db.insert(jobs).values([
    { ...job, createdAt: outside, updatedAt: inside, outputTokens: 199_000 },
    { ...job, kind: "lost_usage", status: "failed", updatedAt: inside, outputTokens: 100_000 },
    { ...job, createdAt: outside, updatedAt: outside, outputTokens: 400_000 },
    { ...other, outputTokens: 400_000 },
  ]);
  const usage = { ...stepUsage("claude-sonnet-5-5"), outputTokens: 100_000 };
  await db.insert(assistantQuestions).values([
    { userId: job.userId, createdAt: inside, usage, clearedAt: new Date() },
    { userId: job.userId, createdAt: outside, usage },
    { userId: other.userId, usage },
  ]);
  expect(await isDraftLimited(job.userId)).toBe(false);
  await db.insert(assistantQuestions).values({
    userId: job.userId,
    usage: { ...usage, outputTokens: 1000 },
  });
  expect(await userCostCentsLastDay(job.userId)).toBe(0);
  expect(await isOverBudget()).toBe(false);
  expect(await isDraftLimited(job.userId)).toBe(true);
});
