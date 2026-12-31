import type { Narrative, PageClass, ReportStatus } from "@mediwise/shared";
import {
  and,
  arrayOverlaps,
  asc,
  desc,
  eq,
  exists,
  gt,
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
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../../db/client.js";
import {
  isAccountDeleted,
  lockActiveAccount,
  lockUserCredits,
  type Tx,
} from "../../db/deleted-accounts.js";
import {
  balance,
  canRetryReport,
  clearReportJobErrors,
  clearReportText,
  closeReportJobs,
  deletedReportColumns,
  droppedOriginal,
  expiredDraft,
  expiredOriginal,
  fileCoverage,
  findCreditUsage,
  markerLabName,
  openReport,
  prepareReportStatus,
  readingPosition,
  refundHeldCredits,
  remainingEpisodeStart,
  reportColumns,
  reportFileNames,
  reportPageFiles,
  retireJobs,
  unfinishedJobsOf,
  untrimmedOriginal,
  visitDate,
} from "../../db/fragments.js";
import {
  creditsLedger,
  episodes,
  findings,
  followUps,
  type ReportTranslations,
  jobs,
  markerAliasSuggestions,
  profiles,
  readUsage,
  reportFiles,
  reportLinks,
  reportMarkers,
  reports,
  storageDeletions,
  studies,
  studyMeasurements,
} from "../../db/schema.js";
import { type Cipher, cipherFor, cipherForReport } from "../../db/user-keys.js";
import type { StepUsage } from "../extraction/index.js";
import type { findVisits } from "../findings/index.js";
import { readableClasses } from "./reports.pages.js";
import type { rewriteHistory } from "./reports.rewrite.js";

const ownedBy = (ownerUserId: string) =>
  inArray(
    reports.profileId,
    db.select({ id: profiles.id }).from(profiles).where(eq(profiles.ownerUserId, ownerUserId)),
  );

export async function findReportById(ownerUserId: string, id: string) {
  const [row] = await db
    .select({
      ...reportColumns,
      pageFiles: reportPageFiles,
      expiredDraft,
      canRetry: canRetryReport(db),
    })
    .from(reports)
    .where(and(eq(reports.id, id), ownedBy(ownerUserId)));
  return row && openReport(await cipherFor(ownerUserId))(row);
}

export async function updateReportNote(ownerUserId: string, id: string, note: string | null) {
  const cipher = await cipherFor(ownerUserId);
  const [row] = await db
    .update(reports)
    .set({ note: cipher.encrypt(note) })
    .where(and(eq(reports.id, id), ownedBy(ownerUserId)))
    .returning({ note: reports.note });
  return row && { note: cipher.decrypt(row.note) };
}

export async function updateReportTitle(
  ownerUserId: string,
  id: string,
  title: string,
  titleEdited: boolean,
) {
  const cipher = await cipherFor(ownerUserId);
  const [row] = await db
    .update(reports)
    .set({ title: cipher.encrypt(title), titleEdited })
    .where(and(eq(reports.id, id), ownedBy(ownerUserId)))
    .returning({ title: reports.title, titleEdited: reports.titleEdited });
  return row && { ...row, title: cipher.decrypt(row.title) };
}

/** Cross-owner backfills require an unscoped query, so the service must check ownership first. */
export async function findTitleFacts(id: string) {
  const [report] = await db
    .select({ collectedAt: reports.collectedAt, createdAt: reports.createdAt })
    .from(reports)
    .where(eq(reports.id, id));
  if (!report) return undefined;
  const [markerRows, studyRows] = await Promise.all([
    db
      .select({ markerKey: reportMarkers.markerKey })
      .from(reportMarkers)
      .where(eq(reportMarkers.reportId, id)),
    db
      .select({ kind: studies.kind, performedAt: studies.performedAt })
      .from(studies)
      .where(eq(studies.reportId, id)),
  ]);
  return { ...report, markerKeys: markerRows.map((row) => row.markerKey), studies: studyRows };
}

export async function listRuleTitledReportIds() {
  const rows = await db
    .select({ id: reports.id })
    .from(reports)
    .where(and(eq(reports.status, "done"), eq(reports.titleEdited, false)));
  return rows.map((row) => row.id);
}

/** Stores the rule title of a report, unless the user wrote one in between. */
export async function saveRuleTitle(id: string, title: string) {
  const cipher = await cipherForReport(id);
  if (!cipher) return;
  await db
    .update(reports)
    .set({ title: cipher.encrypt(title) })
    .where(and(eq(reports.id, id), eq(reports.titleEdited, false)));
}

const storedFile = alias(reportFiles, "stored_file");
const storedReport = alias(reports, "stored_report");

function savedReport(row: typeof reports | typeof storedReport) {
  return or(eq(row.status, "done"), and(eq(row.status, "processing"), isNotNull(row.patterns)));
}

function storedFileHashes(
  profileId: string | typeof reports.profileId,
  match: SQL,
  alsoInclude?: SQL,
) {
  return db
    .select({ sha256: storedFile.sha256 })
    .from(storedFile)
    .innerJoin(storedReport, eq(storedReport.id, storedFile.reportId))
    .where(
      and(
        eq(storedReport.profileId, profileId),
        isNull(storedFile.skipReason),
        isNotNull(storedFile.sha256),
        or(alsoInclude, savedReport(storedReport)),
        match,
      ),
    );
}

export async function listReportFiles(reportId: string, verifiedOwnerId?: string) {
  const copies = storedFileHashes(
    reports.profileId,
    eq(storedFile.sha256, reportFiles.sha256),
    eq(storedReport.id, reports.id),
  );
  const query = db
    .select({
      coverage: fileCoverage,
      hasStoredCopy: sql<boolean>`exists (${copies})`,
      id: reportFiles.id,
      storagePath: reportFiles.storagePath,
      mime: reportFiles.mime,
      size: reportFiles.size,
      name: reportFiles.name,
      pageClasses: reportFiles.pageClasses,
      skipReason: reportFiles.skipReason,
    })
    .from(reportFiles)
    .innerJoin(reports, eq(reports.id, reportFiles.reportId))
    .where(eq(reportFiles.reportId, reportId))
    .orderBy(reportFiles.pageIndex);
  const [rows, cipher] = await Promise.all([query, cipherForReport(reportId, verifiedOwnerId)]);
  return cipher ? rows.map((row) => ({ ...row, name: cipher.decrypt(row.name) })) : [];
}

/** Join reports and left join files so markers predating file IDs fall back to the report lab. */
export async function listReportMarkers(reportId: string) {
  return db
    .select({
      markerKey: reportMarkers.markerKey,
      rawName: reportMarkers.rawName,
      value: reportMarkers.value,
      valueText: reportMarkers.valueText,
      unit: reportMarkers.unit,
      printedValue: reportMarkers.printedValue,
      printedUnit: reportMarkers.printedUnit,
      labRangeLow: reportMarkers.labRangeLow,
      labRangeHigh: reportMarkers.labRangeHigh,
      status: reportMarkers.status,
      calibratedLow: reportMarkers.calibratedLow,
      calibratedHigh: reportMarkers.calibratedHigh,
      derived: reportMarkers.derived,
      labName: markerLabName,
    })
    .from(reportMarkers)
    .innerJoin(reports, eq(reports.id, reportMarkers.reportId))
    .leftJoin(reportFiles, eq(reportFiles.id, reportMarkers.reportFileId))
    .where(eq(reportMarkers.reportId, reportId))
    .orderBy(readingPosition(reportMarkers));
}

export async function listStudies(reportId: string, verifiedOwnerId?: string) {
  const film = alias(reportFiles, "film");
  const rows = await db
    .select({
      id: studies.id,
      kind: studies.kind,
      bodyRegion: studies.bodyRegion,
      findingsText: studies.findingsText,
      impressionText: studies.impressionText,
      familyHistory: studies.familyHistory,
      specimen: studies.specimen,
      adequacy: studies.adequacy,
      result: studies.resultText,
      performedAt: studies.performedAt,
      signedBy: studies.signedBy,
      pageIndex: studies.pageIndex,
      fileName: reportFiles.name,
      labName: reportFiles.labName,
      filmFileId: studies.filmFileId,
      filmName: film.name,
    })
    .from(studies)
    .innerJoin(reportFiles, eq(reportFiles.id, studies.reportFileId))
    .leftJoin(film, eq(film.id, studies.filmFileId))
    .where(eq(studies.reportId, reportId))
    .orderBy(reportFiles.pageIndex, studies.pageIndex);
  if (rows.length === 0) return [];
  const cipher = await cipherForReport(reportId, verifiedOwnerId);
  if (!cipher) return [];
  const measurements = await db
    .select({
      studyId: studyMeasurements.studyId,
      key: studyMeasurements.key,
      value: studyMeasurements.value,
      valueText: studyMeasurements.valueText,
      unit: studyMeasurements.unit,
      printedRange: studyMeasurements.printedRange,
      status: studyMeasurements.status,
    })
    .from(studyMeasurements)
    .where(
      inArray(
        studyMeasurements.studyId,
        rows.map((row) => row.id),
      ),
    )
    .orderBy(readingPosition(studyMeasurements));
  return rows.map((row) => ({
    ...row,
    fileName: cipher.decrypt(row.fileName),
    filmName: cipher.decrypt(row.filmName),
    measurements: measurements.filter((measurement) => measurement.studyId === row.id),
  }));
}

const insightColumns = {
  patterns: reports.patterns,
  doctorQuestions: reports.doctorQuestions,
  narrative: reports.narrative,
  translations: reports.translations,
};

function openInsights(
  row: Pick<typeof reports.$inferSelect, keyof typeof insightColumns>,
  cipher: Cipher,
) {
  return {
    patterns: row.patterns,
    doctorQuestions: cipher.decryptJson<string[]>(row.doctorQuestions),
    narrative: cipher.decryptJson<Narrative>(row.narrative),
    translations: cipher.decryptJson<ReportTranslations>(row.translations),
  };
}

export async function findDetailById(ownerUserId: string, id: string) {
  const prefix = sql`${ownerUserId} || '/' || ${reports}.${sql.identifier("id")}::text || '/'`;
  const [row] = await db
    .select({
      report: { ...reportColumns, canRetry: canRetryReport(db) },
      date: visitDate,
      insights: insightColumns,
      hasStorageDeletions: sql<boolean>`exists (
        select 1 from ${storageDeletions}
        where starts_with(${storageDeletions.storagePath}, ${prefix})
      )`,
    })
    .from(reports)
    .where(and(eq(reports.id, id), ownedBy(ownerUserId)));
  if (!row) return undefined;
  const cipher = await cipherFor(ownerUserId);
  return {
    report: openReport(cipher)(row.report),
    hasStorageDeletions: row.hasStorageDeletions,
    date: row.date,
    insights: () => openInsights(row.insights, cipher),
  };
}

export async function findReportInsights(reportId: string) {
  const [[row], cipher] = await Promise.all([
    db.select(insightColumns).from(reports).where(eq(reports.id, reportId)),
    cipherForReport(reportId),
  ]);
  return row && cipher && openInsights(row, cipher);
}

export async function findReportProfile(ownerUserId: string, reportId: string) {
  const [row] = await db
    .select({ id: profiles.id, sex: profiles.sex, ancestry: profiles.ancestry })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(and(eq(reports.id, reportId), eq(profiles.ownerUserId, ownerUserId)));
  return row;
}

/** Use upload dates for undated reports to match the displayed history. */
export async function listMarkerHistory(ownerUserId: string, profileId: string, markerKey: string) {
  return db
    .select({
      reportId: reports.id,
      collectedAt: reports.collectedAt,
      createdAt: reports.createdAt,
      value: reportMarkers.value,
      unit: reportMarkers.unit,
      status: reportMarkers.status,
      calibratedLow: reportMarkers.calibratedLow,
      calibratedHigh: reportMarkers.calibratedHigh,
    })
    .from(reportMarkers)
    .innerJoin(reports, eq(reports.id, reportMarkers.reportId))
    .where(
      and(
        ownedBy(ownerUserId),
        eq(reports.profileId, profileId),
        eq(reports.status, "done"),
        eq(reportMarkers.markerKey, markerKey),
        isNotNull(reportMarkers.value),
      ),
    )
    .orderBy(
      sql`coalesce(${reports.collectedAt}, (${reports.createdAt} at time zone 'UTC')::date)`,
      asc(reports.createdAt),
    );
}

export async function listFollowUps(reportId: string) {
  return db
    .select({
      kind: followUps.kind,
      markerKey: followUps.markerKey,
      title: followUps.title,
      why: followUps.why,
      nextAction: followUps.nextAction,
      rank: followUps.rank,
    })
    .from(followUps)
    .where(eq(followUps.reportId, reportId))
    .orderBy(followUps.rank);
}

/**
 * Only trusted worker job IDs may bypass owner scoping.
 *
 * @remarks
 * Null stops deleted accounts before key access while undefined means a missing report.
 */
export async function findReportForProcessing(id: string) {
  const [report] = await db
    .select({
      id: reports.id,
      status: reports.status,
      profileId: reports.profileId,
      ownerUserId: profiles.ownerUserId,
      createdAt: reports.createdAt,
      dateOfBirth: profiles.dateOfBirth,
      sex: profiles.sex,
      ancestry: profiles.ancestry,
    })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(eq(reports.id, id));
  if (!report) return undefined;
  if (await isAccountDeleted(report.ownerUserId)) return null;
  const cipher = await cipherFor(report.ownerUserId);
  const files = await db
    .select({
      id: reportFiles.id,
      storagePath: reportFiles.storagePath,
      mime: reportFiles.mime,
      sha256: reportFiles.sha256,
      pageClasses: reportFiles.pageClasses,
      skipReason: reportFiles.skipReason,
    })
    .from(reportFiles)
    .where(eq(reportFiles.reportId, id))
    .orderBy(reportFiles.pageIndex);
  return { ...report, dateOfBirth: cipher.decrypt(report.dateOfBirth), files };
}

/** An unfinished report can still fail and lose its files during cleanup. */
export async function listProfileFileHashes(profileId: string, exceptReportId: string) {
  const rows = await storedFileHashes(profileId, ne(storedReport.id, exceptReportId));
  return rows.flatMap((row) => (row.sha256 ? [row.sha256] : []));
}

export async function updateReportFile(
  id: string,
  file: Pick<typeof reportFiles.$inferInsert, "sha256" | "pageClasses" | "skipReason">,
  pathFilter?: SQL,
) {
  const updated = await db
    .update(reportFiles)
    .set(file)
    .where(and(eq(reportFiles.id, id), isNull(reportFiles.skipReason), pathFilter));
  return updated.count > 0;
}

export function dropReportFile(id: string, storagePath: string) {
  return updateReportFile(
    id,
    { skipReason: "identity", pageClasses: null },
    eq(reportFiles.storagePath, storagePath),
  );
}

export async function swapReportFile(
  ownerUserId: string,
  id: string,
  oldPath: string,
  file: { storagePath: string; sha256: string; pageClasses: PageClass[] },
  queueStorageDeletion: (path: string, options: { tx: Tx }) => Promise<void>,
) {
  return db.transaction(async (tx) => {
    await lockUserCredits(tx, ownerUserId);
    if (await isAccountDeleted(ownerUserId, tx)) return false;
    const [updated] = await tx
      .update(reportFiles)
      .set(file)
      .where(
        and(
          eq(reportFiles.id, id),
          eq(reportFiles.storagePath, oldPath),
          isNull(reportFiles.skipReason),
        ),
      )
      .returning({ id: reportFiles.id });
    if (!updated) return false;
    await queueStorageDeletion(oldPath, { tx });
    await tx.delete(storageDeletions).where(eq(storageDeletions.storagePath, file.storagePath));
    return true;
  });
}

export async function findReportStatus(id: string) {
  const [row] = await db.select({ status: reports.status }).from(reports).where(eq(reports.id, id));
  return row?.status;
}

export async function findReportSections(id: string) {
  const [row] = await db
    .select({
      markers: db.$count(reportMarkers, eq(reportMarkers.reportId, id)),
      studies: db.$count(studies, eq(studies.reportId, id)),
      hasCollectionDate: isNotNull(reports.collectedAt),
      hasNarrative: isNotNull(reports.narrative),
      hasScore: isNotNull(reports.score),
    })
    .from(reports)
    .where(eq(reports.id, id));
  return row;
}

async function readJobState(tx: Tx, reportId: string) {
  const [state] = await tx
    .select({
      latest: jobs.status,
      hasUnfinished: sql<boolean>`bool_or(${unfinishedJobsOf([reportId])}) over ()`,
    })
    .from(jobs)
    .where(and(eq(jobs.kind, "process_report"), sql`${jobs.payload}->>'reportId' = ${reportId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  return state;
}

type JobClaim = { id: string; attempts: number };

async function lockJobClaim(tx: Tx, claim?: JobClaim) {
  if (!claim) return true;
  const [job] = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.id, claim.id),
        eq(jobs.attempts, claim.attempts),
        inArray(jobs.status, ["running", "failed"]),
      ),
    )
    .for("update");
  return Boolean(job);
}

/** An earlier attempt can finish the same funded job during a pause, even after a reclaim. */
async function hasFundedJob(tx: Tx, reportId: string, jobId?: string) {
  if (!jobId) return true;
  const [job] = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.id, jobId),
        eq(jobs.kind, "process_report"),
        unfinishedJobsOf([reportId]),
        sql`(
          select ${balance} from ${creditsLedger}
          where ${creditsLedger.reportId} = ${reportId}
        ) = -1`,
      ),
    );
  return Boolean(job);
}

export async function updateReportStatus(
  id: string,
  status: "processing" | "paused" | "failed",
  error: string | null = null,
  skip: (current: ReportStatus) => boolean = () => false,
  refundIds: string[] = [],
  checkJobs?: (state: Awaited<ReturnType<typeof readJobState>>) => void,
  claim?: JobClaim,
  jobId?: string,
  trimFailure?: { message: string; requireExpired: boolean },
) {
  const [owner] = await db
    .select({ userId: profiles.ownerUserId })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(eq(reports.id, id));
  if (!owner) return "missing";
  const change = await prepareReportStatus(cipherFor(owner.userId), id, status, error);
  const result = await db.transaction(async (tx) => {
    await lockUserCredits(tx, owner.userId);
    if (await isAccountDeleted(owner.userId, tx)) return "missing" as const;
    const [row] = await tx
      .select({ status: reports.status })
      .from(reports)
      .where(eq(reports.id, id))
      .for("no key update");
    if (!row) return "missing" as const;
    if (skip(row.status)) return "skipped" as const;
    const funded = await hasFundedJob(tx, id, jobId);
    if (!funded) return "skipped" as const;
    const current = await lockJobClaim(tx, claim);
    if (!current) return "skipped" as const;
    checkJobs?.(await readJobState(tx, id));
    const requireExpired = trimFailure?.requireExpired;
    const reportFile = eq(reportFiles.reportId, id);
    const original = untrimmedOriginal(tx);
    const match = !requireExpired ? or(original, droppedOriginal) : expiredOriginal(tx);
    const affected = !trimFailure
      ? []
      : await tx
          .select({ id: reportFiles.id })
          .from(reportFiles)
          .where(and(reportFile, match))
          .for("update");
    if (!affected.length) {
      if (!requireExpired) {
        await refundHeldCredits(tx, owner.userId, refundIds);
        await change.write(tx);
        return "updated" as const;
      }
      return "skipped" as const;
    }
    const written = await change.write(tx, trimFailure?.message);
    if (!written) {
      if (!requireExpired) await refundHeldCredits(tx, owner.userId, refundIds);
      return "skipped" as const;
    }
    await refundHeldCredits(tx, owner.userId, refundIds);
    await tx
      .update(reportFiles)
      .set({ skipReason: "identity" })
      .where(and(reportFile, isNull(reportFiles.skipReason)));
    return "dropped" as const;
  });
  change.rethrowAfterCommit();
  return result;
}

type ReportResult = Omit<
  typeof reports.$inferInsert,
  "id" | "profileId" | "sourceKind" | "status" | "doctorQuestions" | "narrative" | "translations"
> & {
  doctorQuestions?: string[] | null;
  narrative?: Narrative | null;
  birth?: { dateOfBirth: string; approximate: boolean };
};

/** Match the profile deletion lock order when the read can fill a birth date. */
async function lockBirthProfile(tx: Tx, profileId: string, birth: ReportResult["birth"]) {
  if (!birth) return;
  await tx
    .select({ id: profiles.id })
    .from(profiles)
    .where(eq(profiles.id, profileId))
    .for("no key update");
}

function uncoveredFiles(id: string, profileId: string, required?: SQL) {
  const copies = storedFileHashes(profileId, ne(storedReport.id, id));
  return db
    .select({ id: reportFiles.id })
    .from(reportFiles)
    .where(
      and(
        eq(reportFiles.reportId, id),
        isNull(reportFiles.skipReason),
        required,
        or(isNull(reportFiles.sha256), notInArray(reportFiles.sha256, copies)),
      ),
    );
}

function paidReport(id: typeof reports.id, userId: string) {
  return sql`(select ${balance} from ${creditsLedger}
    where ${creditsLedger.userId} = ${userId} and ${creditsLedger.reportId} = ${id}) < 0`;
}

function coveredHash(payload: SQLWrapper = jobs.payload) {
  const reportId = sql`(${payload}->>'reportId')`;
  return sql`encode(sha256(convert_to(${reportId} || ${reportFiles.sha256}, 'UTF8')), 'hex')`;
}

async function refreshEpisodeStart(tx: Tx, episodeId: string | null) {
  if (!episodeId) return;
  await tx
    .update(episodes)
    .set({ startedOn: remainingEpisodeStart })
    .where(eq(episodes.id, episodeId));
}

/** Atomic replacement prevents duplicate rows on retry while preserving user titles. */
export async function saveReportResult(
  id: string,
  report: ReportResult,
  markers: (typeof reportMarkers.$inferInsert)[],
  suggestions: (typeof markerAliasSuggestions.$inferInsert)[],
  steps: (typeof followUps.$inferInsert)[],
  studyRows: {
    study: typeof studies.$inferInsert;
    measurements: Omit<typeof studyMeasurements.$inferInsert, "studyId">[];
  }[] = [],
  findingRows: (typeof findings.$inferInsert)[] = [],
  fileUpdates: {
    id: string;
    labName?: string | null;
    sha256?: string;
    pageClasses?: PageClass[];
  }[] = [],
  skip: (current: ReportStatus) => boolean = () => false,
  jobId?: string,
  onDuplicate?: (tx: Tx, reportId: string) => Promise<void>,
  historyIds: string[] = [],
  emptyFiles: string[] = [],
): Promise<boolean | "skipped" | "stale" | "duplicate"> {
  const cipher = await cipherForReport(id);
  if (!cipher) return false;
  const { title: plainTitle, doctorQuestions, narrative, birth, ...rest } = report;
  const title = cipher.encrypt(plainTitle);
  const sealedFindings = findingRows.map((row) => ({
    ...row,
    title: cipher.encrypt(row.title),
    body: cipher.encrypt(row.body),
  }));
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ userId: profiles.ownerUserId, profileId: profiles.id })
      .from(reports)
      .innerJoin(profiles, eq(profiles.id, reports.profileId))
      .where(eq(reports.id, id));
    if (!owner) return false;
    await lockUserCredits(tx, owner.userId);
    if (await isAccountDeleted(owner.userId, tx)) return false;
    await lockBirthProfile(tx, owner.profileId, birth);
    const [locked] = await tx
      .select({ status: reports.status, episodeId: reports.episodeId })
      .from(reports)
      .where(eq(reports.id, id))
      .for("no key update");
    if (!locked) return false;
    if (skip(locked.status)) return "skipped" as const;
    const funded = await hasFundedJob(tx, id, jobId);
    if (!funded) return "skipped" as const;
    if (historyIds.length > 0) {
      const [history] = await tx
        .select({ complete: sql<boolean>`count(*) = ${historyIds.length}` })
        .from(reports)
        .where(and(eq(reports.profileId, owner.profileId), inArray(reports.id, historyIds)));
      const complete = history?.complete;
      if (!complete) return "stale" as const;
    }
    const rows = !jobId
      ? []
      : await tx
          .update(reportFiles)
          .set({ skipReason: "duplicate" })
          .where(
            and(
              eq(reportFiles.reportId, id),
              or(isNull(reportFiles.skipReason), eq(reportFiles.skipReason, "duplicate")),
              notExists(uncoveredFiles(id, owner.profileId)),
            ),
          )
          .returning({ id: reportFiles.id });
    if (rows.length) {
      await onDuplicate?.(tx, id);
      return "duplicate" as const;
    }
    await clearReportText(tx, [
      { profileId: owner.profileId, episodeId: locked.episodeId, affectsText: true },
    ]);
    const required = and(
      notInArray(reportFiles.id, emptyFiles),
      or(isNull(reportFiles.pageClasses), arrayOverlaps(reportFiles.pageClasses, readableClasses)),
      sql`not coalesce((${jobs}.payload->'covered') ? ${coveredHash()}, false)`,
    );
    const covered = !jobId
      ? []
      : await tx
          .select({ id: jobs.id })
          .from(jobs)
          .where(and(eq(jobs.id, jobId), notExists(uncoveredFiles(id, owner.profileId, required))));
    if (covered.length) await refundHeldCredits(tx, owner.userId, [id]);
    for (const { id: fileId, ...patch } of fileUpdates) {
      await tx.update(reportFiles).set(patch).where(eq(reportFiles.id, fileId));
    }
    await tx.delete(reportMarkers).where(eq(reportMarkers.reportId, id));
    await tx.delete(followUps).where(eq(followUps.reportId, id));
    await tx.delete(studies).where(eq(studies.reportId, id));
    await tx.delete(findings).where(eq(findings.reportId, id));
    if (markers.length > 0) await tx.insert(reportMarkers).values(markers);
    if (suggestions.length > 0) await tx.insert(markerAliasSuggestions).values(suggestions);
    if (steps.length > 0) await tx.insert(followUps).values(steps);
    if (studyRows.length > 0) await tx.insert(studies).values(studyRows.map((row) => row.study));
    const measurements = studyRows.flatMap(({ study, measurements: rows }) =>
      rows.map((row) => ({ ...row, studyId: study.id ?? "" })),
    );
    if (measurements.length > 0) await tx.insert(studyMeasurements).values(measurements);
    if (sealedFindings.length > 0) await tx.insert(findings).values(sealedFindings);
    await tx
      .update(reports)
      .set({
        ...rest,
        note: cipher.encrypt(rest.note),
        error: null,
        doctorQuestions: cipher.encryptJson(doctorQuestions),
        narrative: cipher.encryptJson(narrative),
        ...(title !== undefined && {
          title: sql`case when ${reports.titleEdited} then ${reports.title} else ${title} end`,
        }),
        status: "done",
        translations: null,
      })
      .where(eq(reports.id, id));
    await refreshEpisodeStart(tx, locked.episodeId);
    if (!birth) return true;
    await tx
      .update(profiles)
      .set({
        dateOfBirth: cipher.encrypt(birth.dateOfBirth),
        dateOfBirthApproximate: true,
      })
      .where(and(eq(profiles.id, owner.profileId), isNull(profiles.dateOfBirth)));
    return true;
  });
}

async function retireReportJobs(tx: Tx, ownerUserId: string, id: string) {
  const covered = sql<string[]>`${jobs.payload}->'covered'`;
  const [previous] = await tx
    .select({ covered })
    .from(jobs)
    .where(
      and(
        sql`${jobs.payload}->>'reportId' = ${id}`,
        eq(jobs.userId, ownerUserId),
        eq(jobs.kind, "process_report"),
        isNotNull(covered),
      ),
    )
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  await retireJobs(tx, unfinishedJobsOf([id]), ownerUserId);
  return previous?.covered;
}

/** Guard the status in the update so racing retries enqueue only once. */
export async function requeueFailedReport(
  ownerUserId: string,
  id: string,
  check: (uploads: number, waiting: number) => void,
  operatorRetry?: true,
) {
  await db.transaction(async (tx) => {
    await lockActiveAccount(tx, ownerUserId);
    const uploads = await tx.$count(
      creditsLedger,
      and(
        eq(creditsLedger.userId, ownerUserId),
        eq(creditsLedger.reason, "upload"),
        gt(creditsLedger.createdAt, sql`now() - interval '1 day'`),
      ),
    );
    const { waiting } = await findCreditUsage(ownerUserId, tx);
    const updated = await tx
      .update(reports)
      .set({ status: "queued", error: null })
      .where(
        and(
          eq(reports.id, id),
          eq(reports.status, "failed"),
          ownedBy(ownerUserId),
          canRetryReport(tx),
        ),
      )
      .returning({ id: reports.id });
    if (updated.length === 0) {
      if (!operatorRetry) return;
      await tx
        .update(jobs)
        .set({ payload: sql`jsonb_set(${jobs.payload}, '{operatorRetry}', 'true'::jsonb)` })
        .where(and(eq(jobs.userId, ownerUserId), unfinishedJobsOf([id])));
      return;
    }
    check(uploads, waiting);
    const covered = await retireReportJobs(tx, ownerUserId, id);
    await tx.insert(jobs).values({
      kind: "process_report",
      userId: ownerUserId,
      payload: { reportId: id, userId: ownerUserId, operatorRetry, retried: true, covered },
    });
  });
}

export async function listReportSiblings(ownerUserId: string, profileId: string, limit: number) {
  const query = db
    .select({
      id: reports.id,
      title: reports.title,
      status: reports.status,
      collectedAt: reports.collectedAt,
      createdAt: reports.createdAt,
    })
    .from(reports)
    .where(and(ownedBy(ownerUserId), eq(reports.profileId, profileId), ne(reports.status, "draft")))
    .orderBy(desc(reports.createdAt))
    .limit(limit);
  const [rows, cipher] = await Promise.all([query, cipherFor(ownerUserId)]);
  return rows.map((row) => ({ ...row, title: cipher.decrypt(row.title) }));
}

/**
 * Preserve ISO microseconds in cursors because JS Date truncation can skip rows.
 *
 * @remarks
 * Visit cards use filenames in upload order.
 */
export async function listReportsByProfile(
  ownerUserId: string,
  profileId: string,
  limit: number,
  cursor?: string,
) {
  const query = db
    .select({
      ...reportColumns,
      pageFiles: reportPageFiles,
      fileNames: reportFileNames,
      cursor: sql<string>`to_char(${reports.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(reports)
    .where(
      and(
        ownedBy(ownerUserId),
        eq(reports.profileId, profileId),
        ne(reports.status, "draft"),
        cursor ? sql`${reports.createdAt} < ${cursor}::timestamptz` : undefined,
      ),
    )
    .orderBy(desc(reports.createdAt))
    .limit(limit);
  const [rows, cipher] = await Promise.all([query, cipherFor(ownerUserId)]);
  return rows.map(openReport(cipher));
}

/** Hold the credit lock through commit so concurrent uploads see each other's drafts. */
export async function insertDraftReport(
  ownerUserId: string,
  report: { id: string; profileId: string; sourceKind: "pdf" | "photos" },
  files: { storagePath: string; mime: string; size: number; pageIndex: number; name: string }[],
  check: (usage: Awaited<ReturnType<typeof findCreditUsage>>) => void,
) {
  const cipher = await cipherFor(ownerUserId);
  await db.transaction(async (tx) => {
    await lockActiveAccount(tx, ownerUserId);
    check(await findCreditUsage(ownerUserId, tx));
    await tx.insert(reports).values({ ...report, status: "draft" });
    await tx
      .insert(reportFiles)
      .values(
        files.map((file) => ({ ...file, name: cipher.encrypt(file.name), reportId: report.id })),
      );
  });
}

/** Guard draft status in the update so concurrent confirmations enqueue only once. */
export async function queueDraftReport(ownerUserId: string, id: string, profileId?: string) {
  await db.transaction(async (tx) => {
    await lockActiveAccount(tx, ownerUserId);
    const updated = await tx
      .update(reports)
      .set(!profileId ? { status: "queued" } : { status: "queued", profileId })
      .where(
        and(
          eq(reports.id, id),
          eq(reports.status, "draft"),
          not(expiredDraft),
          ownedBy(ownerUserId),
          !profileId
            ? undefined
            : exists(
                tx
                  .select({ id: profiles.id })
                  .from(profiles)
                  .where(and(eq(profiles.id, profileId), eq(profiles.ownerUserId, ownerUserId))),
              ),
        ),
      )
      .returning({ id: reports.id });
    if (updated.length === 0) return;
    await tx.insert(jobs).values({
      kind: "process_report",
      userId: ownerUserId,
      payload: { reportId: id, userId: ownerUserId },
    });
  });
}

type IsUnfinished = (status: ReportStatus) => boolean;

type HistoryRewrite = { findVisits: typeof findVisits; rewrite: typeof rewriteHistory };

async function loadRewrites(
  tx: Tx,
  match: SQL | undefined,
  history?: HistoryRewrite & { cipher: Cipher },
) {
  if (!history) return [];
  const { cipher, findVisits, rewrite } = history;
  const [target] = await tx
    .select({ id: reports.id, profileId: reports.profileId, status: reports.status })
    .from(reports)
    .where(match)
    .for("update");
  if (!target) return;
  const others = await tx
    .select({ id: reports.id, status: reports.status, questions: reports.doctorQuestions })
    .from(reports)
    .where(
      and(
        eq(reports.profileId, target.profileId),
        inArray(reports.status, ["done", "processing"]),
        ne(reports.id, target.id),
      ),
    )
    .orderBy(desc(visitDate), desc(reports.createdAt), desc(reports.id));
  if (!others.length) return [];
  const ids = others.map(({ id }) => id);
  const visits = await findVisits([target.id, ...ids], tx);
  const { visit, createdAt } = visits.get(target.id)!;
  const removed = { ...visit, reportId: target.id, createdAt, status: target.status };
  const remaining = new Map(
    others.map(({ id, status }) => [id, { ...visits.get(id)!, status }] as const),
  );
  const links = await tx
    .select({
      earlierReportId: reportLinks.earlierReportId,
      laterReportId: reportLinks.laterReportId,
      state: reportLinks.state,
    })
    .from(reportLinks)
    .where(inArray(reportLinks.earlierReportId, ids));
  const rows = await tx.select().from(findings).where(inArray(findings.reportId, ids));
  const grouped = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = grouped.get(row.reportId) ?? [];
    group.push(row);
    grouped.set(row.reportId, group);
  }
  const stored = others.flatMap(({ id, questions }) => {
    try {
      const doctorQuestions = cipher.decryptJson<string[]>(questions) ?? [];
      const findings = (grouped.get(id) ?? []).map((row) => ({
        ...row,
        title: cipher.decrypt(row.title),
        body: cipher.decrypt(row.body),
      }));
      return [{ id, doctorQuestions, findings }];
    } catch {
      return [];
    }
  });
  return rewrite(removed, remaining, stored, links).map(({ id, findings, doctorQuestions }) => ({
    id,
    doctorQuestions: cipher.encryptJson(doctorQuestions),
    rows: findings?.map((row) => ({
      ...row,
      reportId: id,
      title: cipher.encrypt(row.title),
      body: cipher.encrypt(row.body),
    })),
  }));
}

async function deleteOwnedReports(
  ownerUserId: string,
  where: SQL | undefined,
  isUnfinished: IsUnfinished,
  history?: HistoryRewrite & { cipher: Cipher },
) {
  return db.transaction(async (tx) => {
    await lockActiveAccount(tx, ownerUserId);
    const match = and(where, ownedBy(ownerUserId));
    const changes = await loadRewrites(tx, match, history);
    if (!changes) return { deletedCount: 0 };
    for (const { id, rows, doctorQuestions } of changes) {
      await tx
        .update(reports)
        .set({ doctorQuestions, translations: null })
        .where(eq(reports.id, id));
      if (!rows) continue;
      await tx.delete(findings).where(eq(findings.reportId, id));
      if (rows.length) await tx.insert(findings).values(rows);
    }
    const source = alias(jobs, "source_job");
    const inherited = tx
      .select({ id: source.id })
      .from(source)
      .where(
        and(
          eq(source.userId, ownerUserId),
          eq(source.kind, "process_report"),
          sql`${source.payload}->>'reportId' = ${reports.id}::text`,
          sql`(${source.payload}->'covered') ? ${coveredHash(source.payload)}`,
        ),
      );
    const pending = alias(reports, "pending");
    const file = alias(reportFiles, "pending_file");
    const coverage = tx
      .select({
        jobId: jobs.id,
        hashes: sql`jsonb_agg(distinct ${coveredHash()})`.as("hashes"),
      })
      .from(reports)
      .innerJoin(reportFiles, eq(reportFiles.reportId, reports.id))
      .innerJoin(pending, eq(pending.profileId, reports.profileId))
      .innerJoin(file, eq(file.reportId, pending.id))
      .innerJoin(jobs, sql`${jobs.payload}->>'reportId' = ${pending.id}::text`)
      .where(
        and(
          match,
          savedReport(reports),
          or(paidReport(reports.id, ownerUserId), exists(inherited)),
          isNull(reportFiles.skipReason),
          isNotNull(reportFiles.sha256),
          isNull(file.skipReason),
          or(isNull(file.sha256), eq(file.sha256, reportFiles.sha256)),
          inArray(pending.status, ["queued", "processing", "paused", "failed"]),
          eq(jobs.userId, ownerUserId),
          eq(jobs.kind, "process_report"),
          inArray(jobs.status, ["queued", "running", "paused_budget", "failed"]),
        ),
      )
      .groupBy(jobs.id)
      .as("coverage");
    await tx
      .update(jobs)
      .set({
        payload: sql`jsonb_set(${jobs.payload}, '{covered}',
          coalesce(${jobs.payload}->'covered', '[]'::jsonb) || ${coverage.hashes})`,
      })
      .from(coverage)
      .where(eq(jobs.id, coverage.jobId));
    const deleted = await tx
      .delete(reports)
      .where(match)
      .returning({
        ...deletedReportColumns,
        abandoned: sql<boolean | null>`${reports.status} = 'processing' and (
          select ${jobs.status} from ${jobs}
          where ${jobs.userId} = ${ownerUserId}
            and ${jobs.kind} = 'process_report'
            and ${jobs.payload}->>'reportId' = ${reports}.id::text
          order by ${jobs.createdAt} desc, ${jobs.id} desc
          limit 1
        ) = 'failed'`,
      });
    await clearReportText(tx, deleted, remainingEpisodeStart);
    const unfinished = deleted
      .filter(({ status, abandoned }) => {
        return abandoned || isUnfinished(status);
      })
      .map(({ id }) => id);
    const completed = deleted
      .filter(({ status, abandoned }) => !abandoned && !isUnfinished(status))
      .map(({ id }) => id);
    await closeReportJobs(tx, completed);
    await refundHeldCredits(tx, ownerUserId, unfinished);
    const ids = deleted.map((row) => row.id);
    await clearReportJobErrors(tx, ids);
    if (ids.length > 0) await retireJobs(tx, unfinishedJobsOf(ids), ownerUserId);
    return { deletedCount: ids.length };
  });
}

function reportNotInWork(id: string, required?: ReportStatus) {
  return and(
    eq(reports.id, id),
    !required ? undefined : eq(reports.status, required),
    or(
      ne(reports.status, "processing"),
      notExists(
        db
          .select({ id: jobs.id })
          .from(jobs)
          .where(unfinishedJobsOf([id])),
      ),
    ),
  );
}

export async function deleteReport(
  ownerUserId: string,
  id: string,
  isUnfinished: IsUnfinished,
  history: HistoryRewrite,
  required?: ReportStatus,
) {
  const cipher = await cipherFor(ownerUserId);
  return deleteOwnedReports(ownerUserId, reportNotInWork(id, required), isUnfinished, {
    ...history,
    cipher,
  });
}

export async function stopUpload(
  ownerUserId: string,
  id: string,
  statuses: ReportStatus[],
  message: string,
) {
  const cipher = await cipherFor(ownerUserId);
  return db.transaction(async (tx) => {
    await lockActiveAccount(tx, ownerUserId);
    const retried = tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.userId, ownerUserId),
          unfinishedJobsOf([id]),
          sql`${jobs.payload} @> '{"retried": true}'::jsonb`,
        ),
      );
    const stopped = await tx
      .update(reports)
      .set({ status: "failed", error: cipher.encrypt(message) })
      .where(
        and(
          eq(reports.id, id),
          ownedBy(ownerUserId),
          inArray(reports.status, statuses),
          notExists(retried),
        ),
      )
      .returning({ id: reports.id });
    if (!stopped.length) return false;
    const covered = await retireReportJobs(tx, ownerUserId, id);
    await tx.insert(jobs).values({
      kind: "process_report",
      userId: ownerUserId,
      status: "failed",
      error: message,
      payload: { reportId: id, userId: ownerUserId, covered },
    });
    await refundHeldCredits(tx, ownerUserId, [id]);
    return true;
  });
}

export function deleteDraftReport(
  ownerUserId: string,
  id: string,
  isUnfinished: IsUnfinished,
  required?: ReportStatus,
) {
  return deleteOwnedReports(
    ownerUserId,
    and(reportNotInWork(id, required), sql`not (${savedReport(reports)})`),
    isUnfinished,
  );
}

export async function deleteDraftsCreatedBefore(
  ownerUserId: string,
  before: Date,
  isUnfinished: IsUnfinished,
) {
  return deleteOwnedReports(
    ownerUserId,
    and(eq(reports.status, "draft"), lt(reports.createdAt, before)),
    isUnfinished,
  );
}

export async function translationStamp(reportId: string, executor: Tx | typeof db = db) {
  const rows = await executor
    .select({
      narrative: reports.narrative,
      doctorQuestions: reports.doctorQuestions,
      title: findings.title,
      body: findings.body,
    })
    .from(reports)
    .leftJoin(findings, eq(findings.reportId, reports.id))
    .where(eq(reports.id, reportId))
    .orderBy(asc(findings.rank));
  return JSON.stringify(rows);
}

export async function saveTranslation(
  reportId: string,
  translations: ReportTranslations,
  usage: StepUsage,
  skip: (current: string) => boolean,
) {
  const cipher = await cipherForReport(reportId);
  if (!cipher) return false;
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: reports.id })
      .from(reports)
      .where(eq(reports.id, reportId))
      .for("no key update");
    if (!locked) return false;
    const stamp = await translationStamp(reportId, tx);
    const latest = tx
      .select({ id: readUsage.id })
      .from(readUsage)
      .where(eq(readUsage.reportId, reportId))
      .orderBy(desc(readUsage.createdAt))
      .limit(1);
    const translation = JSON.stringify({ translate: usage });
    await tx
      .update(readUsage)
      .set({ usage: sql`${readUsage.usage} || public.read_usage_numbers(${translation}::jsonb)` })
      .where(inArray(readUsage.id, latest));
    if (skip(stamp)) return false;
    await tx
      .update(reports)
      .set({ translations: cipher.encryptJson(translations) })
      .where(eq(reports.id, reportId));
    return true;
  });
}

export async function findReadJobTokens(reportId: string) {
  const [job] = await db
    .select({ usage: jobs.usage, inputTokens: jobs.inputTokens, outputTokens: jobs.outputTokens })
    .from(jobs)
    .where(sql`${jobs.payload}->>'reportId' = ${reportId}`)
    .orderBy(desc(jobs.updatedAt))
    .limit(1);
  return job;
}

export async function listTranslationJobTokens(reportId: string) {
  return db
    .select({ usage: jobs.usage, inputTokens: jobs.inputTokens, outputTokens: jobs.outputTokens })
    .from(jobs)
    .where(and(eq(jobs.kind, "lost_usage"), sql`${jobs.payload}->>'translationOf' = ${reportId}`));
}
