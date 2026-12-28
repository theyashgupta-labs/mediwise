import { AppError } from "../../common/errors.js";
import {
  isProblemText,
  pageLimitMessage,
  stoppedUploadMessage,
  uncheckedFilesMessage,
} from "../../common/problem-copy.js";
import { dayMs } from "../../config/constants.js";
import { errorMessage, log } from "../../middleware/logger.js";
import { readFailureMessage, retryReport } from "../reports/index.js";
import { getSpendSummary } from "../spend/index.js";
import * as repo from "./admin.repo.js";
import type { CreditsQuery } from "./admin.schemas.js";

const eventLimit = 200;
const failedReportLimit = 50;
const spendAlertShare = 0.8;
const queueAlertMs = 30 * 60_000;
const failedReadAlertMin = 5;
const abandonedIdLimit = 10;
const alertCheckMs = 15 * 60_000;
let alertCheckedAt = 0;

const reportCreditKinds = ["grant", "purchase", "upload", "refund", "purchase_refund"] as const;
const questionPackKinds = ["questions", "question"] as const;
type CreditKind = (typeof reportCreditKinds)[number] | (typeof questionPackKinds)[number];

/** Report refunds restore failed reads while payment refunds claw back purchased credits. */
export function kindOf(row: { reason: string; fromReport: boolean }): CreditKind {
  if (row.reason === "refund" && !row.fromReport) return "purchase_refund";
  return row.reason as CreditKind;
}

/** Classify failures without exposing raw text, using the last job error when the report gives no file issue. */
export function errorClass(reportError: string | null, jobError: string | null) {
  if (reportError === pageLimitMessage) return "page_limit";
  const classes: [RegExp, string][] = [
    [/damaged|not a PDF|open the photos/i, "unreadable_file"],
    [/no lab values|could not read the values/i, "no_values"],
    [/already in your reports/i, "duplicate"],
    [/larger than/i, "too_large"],
    [/one page has more than 30,000 characters/i, "page_too_long"],
    [/limit for reading reports today/i, "daily_limit"],
    [/limit for reading reports in the last 30 days/i, "month_limit"],
    [/clearer photos or a smaller PDF/i, "read_stopped"],
    [/date of birth/i, "missing_birth_date"],
    [/credit/i, "no_credits"],
  ];
  const error =
    reportError === uncheckedFilesMessage && isProblemText(jobError ?? "") ? jobError : reportError;
  if (error === stoppedUploadMessage) return "replaced";
  const known = classes.find(([pattern]) => pattern.test(error ?? ""));
  if (known) return known[1];
  if (jobError === pageLimitMessage) return "page_limit";
  const job = jobError ?? "";
  if (
    /^401\b.*(?:\(|, )type: authentication_error\)/s.test(job) ||
    /^403\b.*(?:\(|, )type: permission_error\)/s.test(job)
  )
    return "claude_key";
  if (/^400\b.*\(error_code: organization_on_hold[,)]/s.test(job)) return "claude_on_hold";
  if (
    /^402\b.*(?:\(|, )type: billing_error\)/s.test(job) ||
    /^429\b.*\(error_code: (contract|enforced)_spend_limit_reached[,)]/s.test(job) ||
    /^400\b.*(credit balance is too low|reached your specified (workspace )?API usage limits)/i.test(
      job,
    )
  )
    return "claude_billing";
  if (/worker stopped/i.test(job)) return "worker_stopped";
  if (/overloaded|rate.?limit|timed? ?out|ECONN|fetch failed|connection|\b(429|5\d\d)\b/i.test(job))
    return "upstream";
  return "unexpected";
}

export function alertsFor(monthCents: number, capCents: number, oldestQueuedMs: number | null) {
  const alerts: ("spend" | "queue")[] = [];
  if (monthCents >= capCents * spendAlertShare) alerts.push("spend");
  if (oldestQueuedMs !== null && oldestQueuedMs > queueAlertMs) alerts.push("queue");
  return alerts;
}

/** Turns the UTC days of the query into a half-open time range, so `to` includes its whole day. */
export function ledgerFilter(query: CreditsQuery): repo.LedgerFilter {
  return {
    from: query.from ? new Date(`${query.from}T00:00:00Z`) : undefined,
    to: query.to ? new Date(Date.parse(`${query.to}T00:00:00Z`) + dayMs) : undefined,
    userId: query.userId,
  };
}

/** Limit credit history to accounting data so patient names and health text stay private. */
export async function getCreditHistory(query: CreditsQuery) {
  const filter = ledgerFilter(query);
  const [ledger, packs, questions, sums, questionsUsed] = await Promise.all([
    repo.listLedgerEvents(filter, ["grant", "purchase", "upload", "refund"], eventLimit),
    repo.listLedgerEvents(filter, ["questions"], eventLimit),
    repo.listChargedQuestions(filter, eventLimit),
    repo.sumLedger(filter),
    repo.countChargedQuestions(filter),
  ]);
  const totals = (kinds: readonly CreditKind[]) =>
    kinds.map((kind) => {
      const rows = sums.filter((row) => kindOf(row) === kind);
      return {
        kind,
        events: kind === "question" ? questionsUsed : rows.reduce((sum, r) => sum + r.events, 0),
        credits: rows.reduce((sum, r) => sum + r.credits, 0),
        amountPaise: rows.reduce((sum, r) => sum + r.amountPaise, 0),
      };
    });
  const event = (row: (typeof ledger)[number]) => ({
    id: row.id,
    at: row.createdAt.toISOString(),
    userId: row.userId,
    profiles: row.profiles,
    kind: kindOf(row),
    credits: row.delta as number | null,
    amountPaise: row.amountPaise,
  });
  const questionEvents = questions.map((row) => ({
    id: row.id,
    at: row.createdAt.toISOString(),
    userId: row.userId,
    profiles: row.profiles,
    kind: "question" as CreditKind,
    credits: null,
    amountPaise: null,
  }));
  return {
    reportCredits: { totals: totals(reportCreditKinds), events: ledger.map(event) },
    questionPacks: {
      totals: totals(questionPackKinds),
      events: [...packs.map(event), ...questionEvents]
        .toSorted((a, b) => b.at.localeCompare(a.at))
        .slice(0, eventLimit),
    },
    eventLimit,
  };
}

export async function listFailedReads() {
  const failed = await repo.listFailedReports(failedReportLimit);
  return failed.map((report) => {
    const failedSteps: ("narrative" | "findings")[] = [];
    if (report.status === "done") {
      if (report.narrativeFailed) failedSteps.push("narrative");
      if (report.findingsFailed) failedSteps.push("findings");
    }
    return {
      id: report.id,
      createdAt: report.createdAt.toISOString(),
      canRetry: report.status === "failed" && report.canRetry,
      errorClass: errorClass(report.reportError, report.jobError),
      failedSteps,
    };
  });
}

/** The worker logs alerts so they remain visible when the admin page is closed. */
export async function logAlerts(now = new Date()) {
  if (now.getTime() - alertCheckedAt < alertCheckMs) return;
  alertCheckedAt = now.getTime();
  const [queue, spend, abandoned, reads] = await Promise.all([
    repo.findQueue(),
    getSpendSummary(),
    repo.listAbandonedReportIds().catch((error) => {
      log.error(`alert kind=abandoned error=${errorMessage(error)}`);
      return [];
    }),
    repo.countRecentReads(new Date(now.getTime() - queueAlertMs)).catch((error) => {
      log.error(`alert kind=failed_reads error=${errorMessage(error)}`);
      return null;
    }),
  ]);
  const oldestQueuedMs = queue.oldestAt ? now.getTime() - queue.oldestAt.getTime() : null;
  const alerts = alertsFor(spend.costCents, spend.capCents, oldestQueuedMs);
  if (alerts.includes("spend"))
    log.warn(
      `alert kind=spend month_cents=${spend.costCents} cap_cents=${spend.capCents} share=${(spend.costCents / spend.capCents).toFixed(2)}`,
    );
  if (alerts.includes("queue"))
    log.warn(
      `alert kind=queue depth=${queue.depth} oldest_minutes=${Math.floor((oldestQueuedMs ?? 0) / 60_000)}`,
    );
  if (abandoned.length > 0)
    log.warn(
      `alert kind=abandoned reports=${abandoned.length} ids=${abandoned.slice(0, abandonedIdLimit).join(",")}`,
    );
  if (reads && reads.failed >= failedReadAlertMin)
    log.warn(`alert kind=failed_reads failed=${reads.failed} total=${reads.total}`);
}

export async function retryFailedReport(id: string) {
  const owner = await repo.findReportOwner(id);
  if (!owner) throw new AppError(404, "We could not find this report");
  await retryReport(owner, id, undefined, "operator");
}

export async function releaseAbandonedReport(id: string) {
  const released = await repo.releaseHeldCredit(id, readFailureMessage);
  if (!released) throw new AppError(404, "We could not find this report");
}

export async function hasAbandonedReads() {
  return (await repo.listAbandonedReportIds()).length > 0;
}
