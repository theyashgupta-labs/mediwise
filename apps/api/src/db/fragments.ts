import { and, eq, inArray, isNotNull, isNull, lte, not, or, type SQL, sql } from "drizzle-orm";
import { lockActiveAccount, type Tx } from "./deleted-accounts.js";
import {
  assistantQuestions,
  creditsLedger,
  episodes,
  jobs,
  profiles,
  reportFiles,
  reportMarkers,
  reports,
  storageDeletions,
  studies,
  type studyMeasurements,
} from "./schema.js";
import type { Cipher } from "./user-keys.js";

export const deletedReportColumns = {
  id: reports.id,
  status: reports.status,
  episodeId: reports.episodeId,
  profileId: reports.profileId,
  affectsText: sql<boolean>`${reports.status} <> 'draft'`,
};

export async function clearReportText(
  tx: Tx,
  rows: { episodeId: string | null; profileId: string; affectsText: boolean }[],
  startedOn?: SQL<string>,
) {
  const read = rows.filter(({ affectsText }) => affectsText);
  if (!read.length) return;
  const profileIds = read.map(({ profileId }) => profileId);
  const episodeIds = read.flatMap(({ episodeId }) => episodeId ?? []);
  await tx.update(profiles).set({ yearReviewIntro: null }).where(inArray(profiles.id, profileIds));
  if (episodeIds.length) {
    await tx
      .update(episodes)
      .set({ summary: null, startedOn })
      .where(inArray(episodes.id, episodeIds));
  }
}

type FileCoverage = { hasMarker: boolean; hasStudy: boolean; hasNote: boolean };

export type SavedPageFile = Pick<typeof reportFiles.$inferSelect, "pageClasses" | "skipReason"> & {
  coverage?: FileCoverage;
};

export const fileCoverage = sql<FileCoverage>`jsonb_build_object(
  'hasMarker', exists (
    select 1 from ${reportMarkers} m
    where m.report_id = ${reportFiles}.report_id and m.report_file_id = ${reportFiles}.id
  ),
  'hasStudy', exists (
    select 1 from ${studies} s
    where s.report_id = ${reportFiles}.report_id and s.report_file_id = ${reportFiles}.id
  ),
  'hasNote', exists (
    select 1 from ${reportMarkers} m
    where m.report_id = ${reportFiles}.report_id and m.note is not null
  )
)`;

export const pageFileRows = sql<SavedPageFile[]>`jsonb_agg(jsonb_build_object(
  'pageClasses', ${reportFiles}.page_classes,
  'skipReason', ${reportFiles}.skip_reason,
  'coverage', ${fileCoverage}
))`;

export const reportPageFiles = sql<SavedPageFile[] | null>`(
  select ${pageFileRows} from ${reportFiles}
  where ${reportFiles}.report_id = ${reports}.${sql.identifier("id")}
)`;

export const reportColumns = {
  id: reports.id,
  profileId: reports.profileId,
  status: reports.status,
  error: reports.error,
  labName: reports.labName,
  title: reports.title,
  titleEdited: reports.titleEdited,
  collectedAt: reports.collectedAt,
  reportedAt: reports.reportedAt,
  dateAmbiguous: reports.dateAmbiguous,
  score: reports.score,
  tier: reports.tier,
  coverage: reports.coverage,
  verdict: reports.verdict,
  note: reports.note,
  markerCount: sql<number>`(select (count(distinct ${reportMarkers}.${sql.identifier("marker_key")}) + count(*) filter (where ${reportMarkers}.${sql.identifier("marker_key")} is null))::int from ${reportMarkers} where ${reportMarkers}.${sql.identifier("report_id")} = ${reports}.${sql.identifier("id")})`,
  createdAt: reports.createdAt,
};

export const openReport =
  (cipher: Cipher) =>
  <
    T extends {
      title: string | null;
      note?: string | null;
      error?: string | null;
      fileNames?: string[];
    },
  >(
    row: T,
  ) => ({
    ...row,
    title: cipher.decrypt(row.title),
    ...(row.note !== undefined && { note: cipher.decrypt(row.note) }),
    ...(row.error !== undefined && { error: cipher.decrypt(row.error) }),
    ...(row.fileNames && { fileNames: row.fileNames.map(cipher.decrypt) }),
  });

export const markerLabName = sql<
  string | null
>`case when ${reportMarkers.reportFileId} is null then ${reports.labName} else ${reportFiles.labName} end`;

export const reportFileNames = sql<
  string[]
>`coalesce((select array_agg(${reportFiles}.${sql.identifier("name")} order by ${reportFiles}.${sql.identifier("page_index")}) from ${reportFiles} where ${reportFiles}.${sql.identifier("report_id")} = ${reports}.${sql.identifier("id")} and ${reportFiles}.${sql.identifier("name")} is not null and ${reportFiles}.${sql.identifier("skip_reason")} is null), '{}')`;

export function readingPosition(table: typeof reportMarkers | typeof studyMeasurements) {
  return sql`${table}.ctid`;
}

export const visitDate = sql<string>`coalesce(${reports.collectedAt}, (${reports.createdAt} at time zone 'UTC')::date)::text`;

export const remainingEpisodeStart = sql<string>`least(
  coalesce(
    (select min(${visitDate}::date) from ${reports} where ${reports.episodeId} = ${episodes.id}),
    ${episodes.startedOn}
  ),
  ${episodes.endedOn}
)`;

export const doneReportsOf = (ownerUserId: string, profileId: string) =>
  and(
    eq(profiles.ownerUserId, ownerUserId),
    eq(reports.profileId, profileId),
    eq(reports.status, "done"),
  );

export const isSelfOf = (ownerUserId: string) =>
  and(eq(profiles.ownerUserId, ownerUserId), eq(profiles.isSelf, true));

export const balance = sql<number>`coalesce(sum(${creditsLedger.delta}), 0)::int`;

export const storageDeadline = sql`now() + interval '130 minutes'`;

export const droppedOriginal = and(
  eq(reportFiles.skipReason, "identity"),
  isNull(reportFiles.pageClasses),
);

export function canRetryReport(executor: Pick<Tx, "select">) {
  const dropped = executor
    .select({ id: reportFiles.id })
    .from(reportFiles)
    .where(and(eq(reportFiles.reportId, reports.id), droppedOriginal));
  return sql<boolean>`not exists ${dropped}`;
}

export function untrimmedOriginal(executor: Pick<Tx, "select">, due?: SQL) {
  return and(
    isNull(reportFiles.skipReason),
    isNull(reportFiles.pageClasses),
    inArray(
      reportFiles.storagePath,
      executor.select({ path: storageDeletions.storagePath }).from(storageDeletions).where(due),
    ),
  );
}

export function expiredOriginal(executor: Pick<Tx, "select">) {
  return untrimmedOriginal(executor, lte(storageDeletions.verifyAfter, storageDeadline));
}

export async function prepareReportStatus(
  key: Promise<Cipher>,
  id: string,
  status: "processing" | "paused" | "failed",
  message: string | null,
) {
  const encrypt = await key.then(
    (cipher) => (text: string | null) => cipher.encrypt(text),
    (cause: unknown) => () => {
      throw cause;
    },
  );
  let failure: { cause: unknown } | undefined;
  return {
    async write(tx: Tx, text = message) {
      try {
        const error = encrypt(text);
        await tx.transaction(async (savepoint) => {
          await savepoint.update(reports).set({ status, error }).where(eq(reports.id, id));
        });
      } catch (cause) {
        failure = { cause };
      }
      return !failure;
    },
    rethrowAfterCommit() {
      if (!failure) return;
      throw failure.cause;
    },
  };
}

export const estimateMarker = sql`${jobs.payload} @> '{"estimate": true}'::jsonb`;
export const inFlightEstimate = sql`(
  ${estimateMarker} and ${jobs.createdAt} > now() - interval '9 minutes'
)`;
const unfinishedJob = inArray(jobs.status, ["queued", "running", "paused_budget"]);

/** Preserve completed and failed jobs because both count toward monthly spend. */
export const unfinishedJobsOf = (reportIds: string[]) =>
  and(inArray(sql`${jobs.payload}->>'reportId'`, reportIds), unfinishedJob);

/** Replace job IDs to invalidate late claims while keeping recorded spend in its original month. */
export async function retireJobs(tx: Tx, match: SQL | undefined, userId: string | null) {
  if (!match) return;
  const unused = and(
    not(estimateMarker),
    isNull(jobs.usage),
    isNull(jobs.inputTokens),
    isNull(jobs.outputTokens),
  );
  await tx.delete(jobs).where(and(match, or(unused, inFlightEstimate)));
  await tx
    .update(jobs)
    .set({ usage: sql`${jobs.usage} #- '{translate,rejections}'` })
    .where(and(match, isNotNull(sql`${jobs.usage} #> '{translate,rejections}'`)));
  const retired = await tx
    .update(jobs)
    .set({
      id: sql`default`,
      userId,
      payload: sql`jsonb_strip_nulls(jsonb_build_object(
        'userId', ${userId}::text, 'operatorRetry', ${jobs.payload}->'operatorRetry'
      ))`,
      error: null,
    })
    .where(match)
    .returning({ id: jobs.id });
  const ids = retired.map(({ id }) => id);
  await tx
    .update(jobs)
    .set({ status: "failed" })
    .where(and(inArray(jobs.id, ids), unfinishedJob));
}

export async function clearReportJobErrors(tx: Tx, reportIds: string[]) {
  await tx
    .update(jobs)
    .set({ error: null })
    .where(and(inArray(sql`${jobs.payload}->>'reportId'`, reportIds), isNotNull(jobs.error)));
}

export async function closeReportJobs(tx: Tx, reportIds: string[]) {
  await tx.update(jobs).set({ status: "done", error: null }).where(unfinishedJobsOf(reportIds));
}

export async function refundHeldCredits(tx: Tx, ownerUserId: string, unfinished: string[]) {
  if (unfinished.length === 0) return;
  await lockActiveAccount(tx, ownerUserId);
  const charged = await tx
    .select({ reportId: creditsLedger.reportId })
    .from(creditsLedger)
    .where(and(eq(creditsLedger.userId, ownerUserId), inArray(creditsLedger.reportId, unfinished)))
    .groupBy(creditsLedger.reportId)
    .having(sql`sum(${creditsLedger.delta}) < 0`);
  if (charged.length > 0) {
    await tx.insert(creditsLedger).values(
      charged.map(({ reportId }) => ({
        userId: ownerUserId,
        reportId,
        delta: 1,
        reason: "refund" as const,
      })),
    );
  }
}

export const expiredDraft = sql<boolean>`(
  ${reports.status} = 'draft' and ${reports.createdAt} < statement_timestamp() - interval '1 hour'
)`;

export const ledgerOf = (userId: string) => eq(creditsLedger.userId, userId);

export const rowCount = sql<number>`count(*)::int`;

export const readCount = sql<number>`(
  count(*) filter (where ${creditsLedger.reason} = 'upload')
  - count(*) filter (where ${creditsLedger.reason} = 'refund' and ${creditsLedger.reportId} is not null)
)::int`;

export const packCount = sql<number>`(
  count(*) filter (where ${creditsLedger.reason} = 'questions')
)::int`;

export const chargedQuestionsOf = (userId: string) =>
  and(eq(assistantQuestions.userId, userId), eq(assistantQuestions.charged, true));

/**
 * A held debit already reduces the balance, so the report must not reserve another credit.
 *
 * @remarks
 * Draft age uses the statement clock because callers can wait on the account lock.
 */
export function waitingReportsOf(userId: string) {
  return and(
    eq(profiles.ownerUserId, userId),
    inArray(reports.status, ["draft", "queued", "paused"]),
    not(expiredDraft),
    sql`not exists (
      select 1 from ${creditsLedger}
      where ${creditsLedger}.${sql.identifier("report_id")} = ${reports}.${sql.identifier("id")}
      having sum(${creditsLedger}.${sql.identifier("delta")}) < 0
    )`,
  );
}

export async function findCreditUsage(userId: string, tx: Pick<Tx, "select">) {
  const recentUpload = sql`${creditsLedger.reason} = 'upload' and ${creditsLedger.createdAt} > now() - interval '1 day'`;
  const [ledger] = await tx
    .select({
      balance,
      uploadedToday: sql<number>`(count(distinct ${creditsLedger.reportId}) filter (where ${recentUpload}))::int`,
    })
    .from(creditsLedger)
    .where(ledgerOf(userId));
  const [waiting] = await tx
    .select({
      count: rowCount,
      uploadedToday: sql<number>`(count(*) filter (where exists (
        select 1 from ${creditsLedger}
        where ${creditsLedger}.${sql.identifier("report_id")} = ${reports}.${sql.identifier("id")}
          and ${creditsLedger.userId} = ${userId}
          and ${recentUpload}
      )))::int`,
    })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(waitingReportsOf(userId));
  return {
    balance: ledger?.balance ?? 0,
    readsToday: (ledger?.uploadedToday ?? 0) - (waiting?.uploadedToday ?? 0),
    waiting: waiting?.count ?? 0,
  };
}

/** Ledger reads preserve free questions after report deletion, and payment refunds lack report IDs so cannot revoke them. */
export async function findQuestionCounts(userId: string, executor: Pick<Tx, "select">) {
  const [ledger] = await executor
    .select({ reads: readCount, packs: packCount })
    .from(creditsLedger)
    .where(ledgerOf(userId));
  const [questions] = await executor
    .select({ charged: rowCount })
    .from(assistantQuestions)
    .where(chargedQuestionsOf(userId));
  return {
    reads: ledger?.reads ?? 0,
    packs: ledger?.packs ?? 0,
    charged: questions?.charged ?? 0,
  };
}

export type CreditUsage = Awaited<ReturnType<typeof findCreditUsage>>;
export type QuestionCounts = Awaited<ReturnType<typeof findQuestionCounts>>;
