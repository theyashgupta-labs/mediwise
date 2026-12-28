import { and, eq, ne, or, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import {
  hashUserId,
  isAccountDeleted,
  lockActiveAccount,
  lockUserCredits,
  type Tx,
} from "../../db/deleted-accounts.js";
import {
  balance,
  chargedQuestionsOf,
  type CreditUsage,
  findCreditUsage as readCreditUsage,
  findQuestionCounts as readQuestionCounts,
  ledgerOf,
  packCount,
  type QuestionCounts,
  readCount,
  rowCount,
  waitingReportsOf,
} from "../../db/fragments.js";
import { assistantQuestions, creditsLedger, jobs, profiles, reports } from "../../db/schema.js";

export { lockUserCredits, type Tx };

export async function findCreditSummary(userId: string) {
  const charged = db
    .select({ total: rowCount })
    .from(assistantQuestions)
    .where(chargedQuestionsOf(userId));
  const waiting = db
    .select({ total: rowCount })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(waitingReportsOf(userId));
  const [row] = await db
    .select({
      balance,
      reads: readCount,
      packs: packCount,
      charged: sql<number>`(${charged})`,
      waiting: sql<number>`(${waiting})`,
    })
    .from(creditsLedger)
    .where(ledgerOf(userId));
  return row!;
}

export function findCreditUsage(userId: string) {
  return db.transaction((tx) => readCreditUsage(userId, tx), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

export function findQuestionCounts(userId: string) {
  return readQuestionCounts(userId, db);
}

/** Stop deleted accounts without retry and reuse existing debits on retries or resumes. */
export async function debitReportCredit(
  reportId: string,
  isHeld: (held: number) => boolean,
  insufficientBalance: (balance: number) => boolean,
  skip: (status: string) => boolean,
) {
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ userId: profiles.ownerUserId })
      .from(reports)
      .innerJoin(profiles, eq(profiles.id, reports.profileId))
      .where(eq(reports.id, reportId));
    if (!owner) return "deleted" as const;
    await lockUserCredits(tx, owner.userId);
    if (await isAccountDeleted(owner.userId, tx)) return "deleted" as const;
    const [report] = await tx
      .select({ status: reports.status })
      .from(reports)
      .where(eq(reports.id, reportId));
    if (!report) return "deleted" as const;
    if (skip(report.status)) return "skipped" as const;
    const [row] = await tx
      .select({
        balance,
        held: sql<number>`coalesce(sum(${creditsLedger.delta}) filter (where ${creditsLedger.reportId} = ${reportId}), 0)::int`,
      })
      .from(creditsLedger)
      .where(eq(creditsLedger.userId, owner.userId));
    if (isHeld(row?.held ?? 0)) return true;
    if (insufficientBalance(row?.balance ?? 0)) return false;
    await tx
      .insert(creditsLedger)
      .values({ userId: owner.userId, delta: -1, reason: "upload", reportId });
    return true;
  });
}

async function lockOpenJob(tx: Tx, claim?: { id: string; attempts: number }) {
  if (!claim) return true;
  const [job] = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.id, claim.id),
        ne(jobs.status, "done"),
        or(ne(jobs.status, "failed"), eq(jobs.attempts, claim.attempts)),
      ),
    )
    .for("update");
  return Boolean(job);
}

/** A failed job can outlive a successful retry, so only its final attempt can refund. */
export async function refundReportCredit(
  reportId: string,
  skipRefund: (held: number) => boolean,
  claim?: { id: string; attempts: number },
) {
  await db.transaction(async (tx) => {
    const [debit] = await tx
      .select({ userId: creditsLedger.userId })
      .from(creditsLedger)
      .where(eq(creditsLedger.reportId, reportId))
      .limit(1);
    const userId = debit?.userId;
    if (!userId) return;
    await lockUserCredits(tx, userId);
    if (await isAccountDeleted(userId, tx)) return;
    const open = await lockOpenJob(tx, claim);
    if (!open) return;
    const [row] = await tx
      .select({ held: balance })
      .from(creditsLedger)
      .where(eq(creditsLedger.reportId, reportId));
    if (skipRefund(row?.held ?? 0)) return;
    await tx.insert(creditsLedger).values({ userId, delta: 1, reason: "refund", reportId });
  });
}

/** A retry must still succeed when the original purchase spent the last credit. */
export async function debitQuestionPack(
  userId: string,
  note: string,
  canDebit: (usage: CreditUsage) => boolean,
  requestId: string,
  hasQuestions: (counts: QuestionCounts) => boolean,
) {
  return db.transaction(async (tx) => {
    await lockActiveAccount(tx, userId);
    const paymentRef = `questions:${hashUserId(`${userId}:${requestId}`)}`;
    const purchases = await tx
      .select({ id: creditsLedger.id })
      .from(creditsLedger)
      .where(eq(creditsLedger.paymentRef, paymentRef));
    const usage = await readCreditUsage(userId, tx);
    if (purchases.length) return usage.balance;
    if (hasQuestions(await readQuestionCounts(userId, tx))) return usage.balance;
    if (!canDebit(usage)) return undefined;
    await tx
      .insert(creditsLedger)
      .values({ userId, delta: -1, reason: "questions", note, paymentRef });
    return usage.balance - 1;
  });
}

export async function insertGrant(userId: string, delta: number, note: string) {
  await db.transaction(async (tx) => {
    await lockUserCredits(tx, userId);
    if (await isAccountDeleted(userId, tx)) {
      throw new Error("This account is deleted. No credits were added.");
    }
    await tx.insert(creditsLedger).values({ userId, delta, reason: "grant", note });
  });
}
