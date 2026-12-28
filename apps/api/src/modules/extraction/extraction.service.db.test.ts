import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { AppError, ReadStoppedError } from "../../common/errors.js";
import { db } from "../../db/client.js";
import { jobs } from "../../db/schema.js";
import { claudeUser } from "../../lib/claude-user.js";
import {
  getSpendSummary,
  userCostCentsLast30Days,
  userCostCentsLastDay,
  userDailyCostCapCents,
} from "../spend/index.js";
import { callTool, withJobRead } from "./extraction.service.js";
import { reportUsage, type StepUsage } from "./extraction.usage.js";

const edge = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: edge.create } },
}));

beforeEach(() => {
  edge.create.mockReset();
});

const limitMessage =
  "You reached your limit for reading reports today. After the limit resets, upload the report again.";
const unreadable = "We could not read this report. Upload clearer photos or a smaller PDF.";

function read(step: StepUsage) {
  return callTool(
    { name: "record", input_schema: { type: "object" } },
    "Use record.",
    [{ type: "text", text: "Test panel" }],
    step,
  );
}

async function expectStopped(call: Promise<unknown>, message: string) {
  await expect(call).rejects.toBeInstanceOf(ReadStoppedError);
  await expect(call).rejects.not.toBeInstanceOf(AppError);
  await expect(call).rejects.toMatchObject({ message });
}

async function storedRead(cents: number, userId = randomUUID()) {
  const usage = reportUsage();
  usage.extract.model = "claude-sonnet-5-5";
  usage.extract.outputTokens = cents * 1_000;
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.userId, userId));
  });
  const jobId = randomUUID();
  await db.insert(jobs).values({
    id: jobId,
    userId,
    kind: "process_report",
    payload: { userId },
    status: "running",
    attempts: 2,
    usage,
  });
  return { userId, usage, jobId };
}

test("a job at the daily limit stops before the first Claude request", async () => {
  const { userId } = await storedRead(userDailyCostCapCents);
  const usage = reportUsage();
  await expectStopped(
    withJobRead(userId, usage, () => read(usage.extract)),
    limitMessage,
  );
  expect(edge.create).not.toHaveBeenCalled();
});

function respondWithRecord(outputTokens: number) {
  edge.create.mockResolvedValue({
    stop_reason: "tool_use",
    content: [{ type: "tool_use", name: "record", input: { ok: true } }],
    usage: { input_tokens: 10, output_tokens: outputTokens },
  });
}

test("a completed call replaces its estimate with only the actual job cost", async () => {
  const { userId, usage, jobId } = await storedRead(0);
  const before = await getSpendSummary();
  const rows = () => db.select().from(jobs).where(eq(jobs.userId, userId));
  let duringCall: Awaited<ReturnType<typeof rows>> = [];
  edge.create.mockImplementationOnce(async () => {
    duringCall = await rows();
    expect(await userCostCentsLastDay(userId)).toBe(0);
    expect(await userCostCentsLast30Days(userId)).toBe(0);
    expect((await getSpendSummary()).costCents).toBe(before.costCents);
    return {
      content: [{ type: "tool_use", name: "record", input: { ok: true } }],
      usage: { input_tokens: 5_000, output_tokens: 2_000 },
    };
  });
  const saveUsage = async () => {
    await db.update(jobs).set({ usage }).where(eq(jobs.id, jobId));
  };
  await expect(
    withJobRead(userId, usage, () => read(usage.extract), { jobId, saveUsage }),
  ).resolves.toEqual({ ok: true });

  expect(duringCall.filter((row) => row.kind === "lost_usage")).toMatchObject([
    { payload: { userId, estimate: true } },
  ]);
  expect(await rows()).toMatchObject([{ id: jobId, usage }]);
  expect(await userCostCentsLastDay(userId)).toBe(3);
  expect(await userCostCentsLast30Days(userId)).toBe(3);
  expect((await getSpendSummary()).costCents - before.costCents).toBeCloseTo(3);
});

test("a job checks for new spending by the same user before each call", async () => {
  const userId = randomUUID();
  const usage = reportUsage();
  respondWithRecord(5);

  await withJobRead(userId, usage, async () => {
    await expect(read(usage.extract)).resolves.toEqual({ ok: true });
    await storedRead(userDailyCostCapCents, userId);
    await expectStopped(read(usage.map), limitMessage);
  });
  expect(edge.create).toHaveBeenCalledTimes(1);
});

test.each([0, 300])("a retry stops with half a cent left (%i earlier)", async (prior) => {
  const { userId, usage, jobId } = await storedRead(prior ? 99.5 : userDailyCostCapCents - 0.5);
  if (prior) {
    const earlier = await storedRead(prior, userId);
    await db
      .update(jobs)
      .set({ updatedAt: sql`now() - interval '2 days'`, status: "done" })
      .where(eq(jobs.id, earlier.jobId));
  }
  respondWithRecord(600);
  await expectStopped(
    withJobRead(userId, usage, () => read(usage.extract), { jobId }),
    prior
      ? "You reached your limit for reading reports in the last 30 days. After the limit resets, upload the report again."
      : limitMessage,
  );
  expect(edge.create).not.toHaveBeenCalled();
});

test("a retry counts stored usage once and stops the next step over the limit", async () => {
  const { userId, usage, jobId } = await storedRead(userDailyCostCapCents - 16.5);
  respondWithRecord(600);

  await withJobRead(
    userId,
    usage,
    async () => {
      await expect(read(usage.extract)).resolves.toEqual({ ok: true });
      await expectStopped(read(usage.map), limitMessage);
    },
    { jobId },
  );
  expect(edge.create).toHaveBeenCalledTimes(1);
});

test.each(["refusal", "max_tokens"])("a %s stops a job read on the first call", async (reason) => {
  const usage = reportUsage();
  edge.create.mockResolvedValue({
    stop_reason: reason,
    content: [],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  await expectStopped(
    withJobRead(randomUUID(), usage, () => read(usage.extract)),
    unreadable,
  );
  expect(edge.create).toHaveBeenCalledTimes(1);
});

test("a network failure still reaches the worker as a retryable error", async () => {
  const usage = reportUsage();
  const error = new Error("Connection lost");
  edge.create.mockRejectedValue(error);
  await expect(withJobRead(randomUUID(), usage, () => read(usage.extract))).rejects.toBe(error);
});

test.each([
  ["refusal", "Claude declined the record call"],
  ["max_tokens", "The record call ran past 16000 output tokens"],
])("outside a job, %s remains a plain error even at the daily limit", async (reason, message) => {
  const { userId, usage } = await storedRead(userDailyCostCapCents);
  edge.create.mockResolvedValue({
    stop_reason: reason,
    content: [],
    usage: { input_tokens: 10, output_tokens: 5 },
  });

  const call = claudeUser.run(userId, () => read(usage.extract));
  await expect(call).rejects.toMatchObject({ message });
  await expect(call).rejects.not.toBeInstanceOf(ReadStoppedError);
  await expect(call).rejects.not.toBeInstanceOf(AppError);
  expect(edge.create).toHaveBeenCalledTimes(1);
});

test("a retry counts its usage once and stops the next call at the 30-day limit", async () => {
  const { userId, usage, jobId } = await storedRead(83.5);
  const earlier = await storedRead(300, userId);
  await db
    .update(jobs)
    .set({ updatedAt: sql`now() - interval '2 days'`, status: "done" })
    .where(eq(jobs.id, earlier.jobId));
  respondWithRecord(600);
  await withJobRead(
    userId,
    usage,
    async () => {
      await expect(read(usage.extract)).resolves.toEqual({ ok: true });
      await expectStopped(
        read(usage.map),
        "You reached your limit for reading reports in the last 30 days. After the limit resets, upload the report again.",
      );
    },
    { jobId },
  );
  expect(edge.create).toHaveBeenCalledTimes(1);
  await expect(
    withJobRead(userId, usage, () => read(usage.map), { jobId, operatorRetry: true }),
  ).resolves.toEqual({ ok: true });
  expect(edge.create).toHaveBeenCalledTimes(2);
});
