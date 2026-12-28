import { randomUUID } from "node:crypto";
import { env } from "../../config/env.js";
import { errorMessage, log } from "../../middleware/logger.js";
import {
  type ReportUsage,
  reportUsage,
  type StepUsage,
  usageDifference,
  usageTotals,
} from "../extraction/index.js";
import { claudeCostCents, stepCostCents } from "./spend.cost.js";
import * as repo from "./spend.repo.js";

export const userDailyCostCapCents = 200;
export const userMonthlyCostCapCents = 400;

const draftsPerDay = 20;
const maxQueueWaitMs = 10_000;
const pendingCalls = new Map<string, Promise<void>>();

export function runPaidCall<T>(
  userId: string,
  call: () => Promise<T>,
  fallback?: () => T | Promise<T>,
): Promise<T> {
  const previous = pendingCalls.get(userId) ?? Promise.resolve();
  return new Promise<T>((resolve, reject) => {
    let skipped = false;
    const timer = fallback
      ? setTimeout(() => {
          skipped = true;
          resolve(Promise.resolve().then(fallback));
        }, maxQueueWaitMs)
      : undefined;

    const turn = previous.then(async () => {
      if (skipped) return;
      clearTimeout(timer);
      resolve(await call());
    });
    const tail = turn.catch(reject).then(() => {
      if (pendingCalls.get(userId) === tail) pendingCalls.delete(userId);
    });
    pendingCalls.set(userId, tail);
  });
}

const hourMs = 60 * 60 * 1000;
const failuresPerHour = 5;
const maxUsers = 10_000;
const failures = new Map<string, number[]>();

function recentFailures(userId: string, now: number) {
  const cutoff = now - hourMs;
  for (const [id, times] of failures) {
    if (times.at(-1)! > cutoff) break;
    failures.delete(id);
  }
  return (failures.get(userId) ?? []).filter((time) => time > cutoff);
}

export function atClaudeFailureLimit(userId: string) {
  return recentFailures(userId, Date.now()).length >= failuresPerHour;
}

export function recordClaudeFailure(userId: string) {
  const now = Date.now();
  const recent = recentFailures(userId, now);
  failures.delete(userId);
  failures.set(userId, [...recent, now].slice(-failuresPerHour));
  if (failures.size > maxUsers) failures.delete(failures.keys().next().value!);
}

export async function trackClaudeFailures<T>(userId: string, step: Promise<T>) {
  try {
    return await step;
  } catch (error) {
    recordClaudeFailure(userId);
    throw error;
  }
}

export async function userCostCentsLastDay(userId: string, excludeJobId?: string) {
  const jobs = await repo.listUserJobsLastDay(userId, excludeJobId);
  return jobs.reduce((sum, job) => sum + claudeCostCents(job), 0);
}

export async function userCostCentsLast30Days(userId: string, excludeJobId?: string) {
  const [jobs, questions] = await Promise.all([
    repo.listUserJobsLast30Days(userId, excludeJobId),
    repo.listUserQuestionsLast30Days(userId),
  ]);
  const jobCost = jobs.reduce((sum, job) => sum + claudeCostCents(job), 0);
  return questions.reduce((sum, { usage }) => sum + (usage ? stepCostCents(usage) : 0), jobCost);
}

export async function retryAfterPause<T>(
  step: () => Promise<T>,
  onError?: (error: unknown) => void,
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    onError?.(error);
    await new Promise<void>((resolve) => setTimeout(resolve, 1000));
    return step();
  }
}

function costWithJob(other: number, usage: ReportUsage, planned: Iterable<StepUsage>) {
  return [...Object.values(usage), ...planned].reduce(
    (sum, step) => sum + stepCostCents(step),
    other,
  );
}

export async function isAtDailyCostLimit(
  userId: string,
  usage: ReportUsage,
  jobId?: string,
  planned: Iterable<StepUsage> = [],
) {
  const other = await retryAfterPause(() => userCostCentsLastDay(userId, jobId));
  return costWithJob(other, usage, planned) >= userDailyCostCapCents;
}

export async function isAtMonthlyCostLimit(
  userId: string,
  usage?: ReportUsage,
  jobId?: string,
  planned: Iterable<StepUsage> = [],
) {
  const other = await retryAfterPause(() => userCostCentsLast30Days(userId, jobId));
  const cost = usage ? costWithJob(other, usage, planned) : other;
  return cost >= userMonthlyCostCapCents;
}

const warnEveryMs = hourMs;
const topUserCount = 10;
let warnedAt = 0;

export async function isDraftLimited(userId: string) {
  return (
    atClaudeFailureLimit(userId) ||
    (await repo.countDraftsLastDay(userId)) >= draftsPerDay ||
    (await isOverBudget()) ||
    (await isAtMonthlyCostLimit(userId))
  );
}

export async function saveUsageEstimate(ownerUserId: string | null, step: StepUsage) {
  const id = randomUUID();
  const usage = reportUsage();
  usage.narrative = step;
  try {
    await repo.insertLostUsage(ownerUserId, { id, usage, ...usageTotals(usage), estimate: true });
    return id;
  } catch {
    log.warn("spend step=save_estimate failed");
    return undefined;
  }
}

export async function deleteUsageEstimate(id: string) {
  try {
    await retryAfterPause(
      () => repo.deleteUsageEstimate(id),
      () => log.warn("spend step=delete_estimate retry"),
    );
  } catch {
    log.error("spend step=delete_estimate failed");
  }
}

export async function recordUsage(
  ownerUserId: string | null,
  usage: ReportUsage,
  source?: string | { draft: true },
  context = "spend",
) {
  const totals = usageTotals(usage);
  const unrecordedCalls = Object.values(usage).reduce(
    (sum, step) => sum + (step.unrecordedCalls ?? 0),
    0,
  );
  if (!totals.inputTokens && !totals.outputTokens && !unrecordedCalls) return;
  try {
    const translationOf = typeof source === "string" ? source : undefined;
    const draft = typeof source === "object" ? source : undefined;
    const tokens = { id: randomUUID(), usage: usageDifference(usage, null), ...totals, ...draft };
    await retryAfterPause(() => repo.insertLostUsage(ownerUserId, tokens, translationOf));
  } catch (error) {
    log.error(
      `${context} step=lost_usage input_tokens=${totals.inputTokens} output_tokens=${totals.outputTokens} unrecorded_calls=${unrecordedCalls} error=${errorMessage(error)}`,
    );
  }
}

async function monthJobs() {
  return (await repo.listJobsThisMonth()).map((job) => ({
    userId: job.userId,
    done: job.status === "done",
    cents: claudeCostCents(job),
  }));
}

async function monthQuestions() {
  return (await repo.listQuestionsThisMonth()).map(({ userId, usage }) => ({
    userId,
    cents: usage ? stepCostCents(usage) : 0,
  }));
}

const sumCents = (rows: { cents: number }[]) => rows.reduce((sum, row) => sum + row.cents, 0);

/** Throttle cap warnings to hourly because the worker polls continuously. */
export async function isOverBudget() {
  if (env.CLAUDE_HARD_STOP) return true;
  const [month, questions] = await Promise.all([monthJobs(), monthQuestions()]);
  const spentCents = sumCents(month) + sumCents(questions);
  const over = spentCents >= env.CLAUDE_MONTHLY_CAP_CENTS;
  if (over && Date.now() - warnedAt >= warnEveryMs) {
    warnedAt = Date.now();
    log.warn(
      `spend over cap spent_cents=${spentCents.toFixed(2)} cap_cents=${env.CLAUDE_MONTHLY_CAP_CENTS}, reading is paused`,
    );
  }
  return over;
}

export async function parkJob(job: { id: string; attempts: number }) {
  return repo.parkJob(job);
}

export async function hasParkedJobs() {
  return repo.hasParkedJobs();
}

export async function resumeParkedJobs() {
  const count = await repo.resumeParkedJobs();
  if (count > 0) log.info(`spend under cap, resumed jobs=${count}`);
}

export async function getSpendSummary() {
  const [month, questions, payments] = await Promise.all([
    monthJobs(),
    monthQuestions(),
    repo.findPurchasesThisMonth(),
  ]);
  const byUser = new Map<string | null, { costCents: number; reads: number; questions: number }>();
  const userOf = (userId: string | null) =>
    byUser.get(userId) ?? { costCents: 0, reads: 0, questions: 0 };
  for (const job of month) {
    const user = userOf(job.userId);
    byUser.set(job.userId, {
      ...user,
      costCents: user.costCents + job.cents,
      reads: user.reads + Number(job.done),
    });
  }
  for (const question of questions) {
    const user = userOf(question.userId);
    byUser.set(question.userId, {
      ...user,
      costCents: user.costCents + question.cents,
      questions: user.questions + 1,
    });
  }
  const cents = (value: number) => Math.round(value * 100) / 100;
  return {
    month: new Date().toISOString().slice(0, 7),
    costCents: cents(sumCents(month) + sumCents(questions)),
    capCents: env.CLAUDE_MONTHLY_CAP_CENTS,
    hardStop: env.CLAUDE_HARD_STOP,
    reads: month.filter((job) => job.done).length,
    questions: questions.length,
    ...payments,
    topUsers: [...byUser]
      .map(([userId, user]) => ({ userId, ...user, costCents: cents(user.costCents) }))
      .toSorted((a, b) => b.costCents - a.costCents)
      .slice(0, topUserCount),
  };
}
