import {
  and,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { lockUserCredits, type Tx } from "../../db/deleted-accounts.js";
import { db } from "../../db/client.js";
import {
  clearReportText,
  deletedReportColumns,
  expiredOriginal,
  remainingEpisodeStart,
} from "../../db/fragments.js";
import {
  assistantQuestions,
  deletionLog,
  jobs,
  profiles,
  reportFiles,
  reports,
  reportMarkers,
  storageDeletions,
  studies,
} from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";

export async function listExpiredReports() {
  return db
    .selectDistinct({ id: reports.id, owner: profiles.ownerUserId, status: reports.status })
    .from(reportFiles)
    .innerJoin(reports, eq(reports.id, reportFiles.reportId))
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(and(ne(reports.status, "done"), isNull(reports.patterns), expiredOriginal(db)));
}

export async function dropExpiredOriginals(owner: string, id: string) {
  await db.transaction(async (tx) => {
    await lockUserCredits(tx, owner);
    const [report] = await tx
      .select({ id: reports.id })
      .from(reports)
      .innerJoin(profiles, eq(profiles.id, reports.profileId))
      .where(
        and(
          eq(profiles.ownerUserId, owner),
          eq(reports.id, id),
          notInArray(reports.status, ["done", "paused"]),
          isNull(reports.patterns),
        ),
      )
      .for("no key update", { of: reports });
    if (!report) return;
    const reportFile = eq(reportFiles.reportId, id);
    const [expired] = await tx
      .select({ id: reportFiles.id })
      .from(reportFiles)
      .where(and(reportFile, expiredOriginal(tx)))
      .limit(1)
      .for("update");
    if (!expired) return;
    await tx
      .update(reportFiles)
      .set({ skipReason: "identity" })
      .where(and(reportFile, isNull(reportFiles.skipReason)));
  });
}

function processJobs(executor: Pick<Tx, "select">) {
  const read = and(
    eq(jobs.kind, "process_report"),
    sql`${jobs.payload}->>'reportId' = ${reports.id}::text`,
  );
  return (...conditions: SQL[]) =>
    executor
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(read, ...conditions));
}

function failedRead(executor: Pick<Tx, "select">, before: Date) {
  const matching = processJobs(executor);
  return and(
    eq(reports.status, "failed"),
    isNull(reports.patterns),
    exists(matching(inArray(jobs.status, ["failed", "done"]), lt(jobs.updatedAt, before))),
    notExists(matching(inArray(jobs.status, ["queued", "running", "paused_budget"]))),
  );
}

function uncheckedFile(executor: Pick<Tx, "select">) {
  return and(
    isNull(reportFiles.skipReason),
    isNull(reportFiles.pageClasses),
    notInArray(
      reportFiles.storagePath,
      executor.select({ path: storageDeletions.storagePath }).from(storageDeletions),
    ),
  );
}

export async function listUncheckedReports(before: Date) {
  return db
    .selectDistinct({ id: reports.id, owner: profiles.ownerUserId })
    .from(reportFiles)
    .innerJoin(reports, eq(reports.id, reportFiles.reportId))
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(and(failedRead(db, before), uncheckedFile(db)));
}

export async function dropUncheckedOriginals(
  owner: string,
  id: string,
  before: Date,
  message: string,
) {
  const cipher = await cipherFor(owner);
  await db.transaction(async (tx) => {
    await lockUserCredits(tx, owner);
    const [report] = await tx
      .select({ id: reports.id })
      .from(reports)
      .innerJoin(profiles, eq(profiles.id, reports.profileId))
      .where(and(eq(profiles.ownerUserId, owner), eq(reports.id, id), failedRead(tx, before)))
      .for("no key update", { of: reports });
    if (!report) return;
    const dropped = await tx
      .update(reportFiles)
      .set({ skipReason: "identity" })
      .where(and(eq(reportFiles.reportId, id), uncheckedFile(tx)))
      .returning({ id: reportFiles.id });
    if (!dropped.length) return;
    await tx
      .update(reports)
      .set({ error: cipher.encrypt(message) })
      .where(eq(reports.id, id));
  });
}

/** Keep current-month jobs because their tokens still count toward the spend cap. */
export async function deleteFinishedJobs(before: Date) {
  const report = db
    .select({ id: reports.id })
    .from(reports)
    .where(sql`${reports.id}::text = ${jobs.payload}->>'reportId'`);
  const rows = await db
    .delete(jobs)
    .where(
      and(
        inArray(jobs.status, ["done", "failed"]),
        lt(jobs.updatedAt, before),
        lt(jobs.updatedAt, sql`date_trunc('month', now())`),
        or(not(sql`${jobs.payload} ? 'covered'`), notExists(report)),
      ),
    )
    .returning({ id: jobs.id });
  return rows.length;
}

/** Preserve updated_at when clearing errors so spend stays in the correct month. */
export async function blankJobErrors(before: Date) {
  const rows = await db
    .update(jobs)
    .set({ error: null })
    .where(and(isNotNull(jobs.error), lt(jobs.updatedAt, before)))
    .returning({ id: jobs.id });
  return rows.length;
}

/** Live accounts still need cleared charged rows for quota accounting. */
export async function deleteClearedQuestions(before: Date) {
  const rows = await db
    .delete(assistantQuestions)
    .where(
      and(
        lt(assistantQuestions.clearedAt, before),
        or(
          eq(assistantQuestions.charged, false),
          not(
            exists(
              db
                .select({ id: profiles.id })
                .from(profiles)
                .where(eq(profiles.ownerUserId, assistantQuestions.userId)),
            ),
          ),
        ),
      ),
    )
    .returning({ id: assistantQuestions.id });
  return rows.length;
}

export async function deleteDeletionLogRows(before: Date) {
  const rows = await db
    .delete(deletionLog)
    .where(lt(deletionLog.deletedAt, before))
    .returning({ id: deletionLog.id });
  return rows.length;
}

async function deleteReportsByOwner(predicate: SQL) {
  const owners = await db
    .selectDistinct({ owner: profiles.ownerUserId })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(predicate);
  let count = 0;
  for (const { owner } of owners) {
    count += await db.transaction(async (tx) => {
      await lockUserCredits(tx, owner);
      const owned = tx
        .select({ id: profiles.id })
        .from(profiles)
        .where(eq(profiles.ownerUserId, owner));
      const deleted = await tx
        .delete(reports)
        .where(and(inArray(reports.profileId, owned), predicate))
        .returning(deletedReportColumns);
      await clearReportText(tx, deleted, remainingEpisodeStart);
      return deleted.length;
    });
  }
  return count;
}

export async function deleteOldDrafts(before: Date) {
  return deleteReportsByOwner(and(eq(reports.status, "draft"), lt(reports.createdAt, before))!);
}

function emptyFailure() {
  return and(
    eq(reports.status, "failed"),
    notExists(
      db
        .select({ id: reportMarkers.id })
        .from(reportMarkers)
        .where(eq(reportMarkers.reportId, reports.id)),
    ),
    notExists(db.select({ id: studies.id }).from(studies).where(eq(studies.reportId, reports.id))),
  );
}

export async function deleteExpiredStoppedUploads(message: string, before: Date) {
  const matching = processJobs(db);
  return deleteReportsByOwner(
    and(
      emptyFailure(),
      exists(matching(eq(jobs.error, message), lt(jobs.updatedAt, before))),
      notExists(matching(sql`${jobs.payload} @> '{"retried": true}'::jsonb`)),
      notExists(
        db
          .select({ id: reportFiles.id })
          .from(reportFiles)
          .where(and(eq(reportFiles.reportId, reports.id), isNull(reportFiles.skipReason))),
      ),
    )!,
  );
}

export async function deleteEmptyFailures(before: Date) {
  return deleteReportsByOwner(
    and(
      emptyFailure(),
      lt(reports.createdAt, before),
      notExists(
        db
          .select({ id: jobs.id })
          .from(jobs)
          .where(
            and(
              sql`${jobs.payload}->>'reportId' = ${reports.id}::text`,
              gte(jobs.updatedAt, before),
            ),
          ),
      ),
    )!,
  );
}
