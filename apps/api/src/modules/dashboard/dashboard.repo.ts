import { heldCountKey, isFlaggedOptimal, type VisitMarker } from "@mediwise/engine";
import { and, asc, count, desc, eq, inArray, isNotNull, ne, notInArray, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import {
  canRetryReport,
  openReport,
  readingPosition,
  reportFileNames,
  reportPageFiles,
} from "../../db/fragments.js";
import {
  findings,
  profiles,
  reportMarkers,
  reports,
  studies,
  studyMeasurements,
} from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";

const reportDate = sql<string>`coalesce(${reports.collectedAt}, (${reports.createdAt} at time zone 'UTC')::date)::text`;
const newestFirst = [desc(reportDate), desc(reports.createdAt)];

const ofProfile = (ownerUserId: string, profileId: string) =>
  and(eq(reports.profileId, profileId), eq(profiles.ownerUserId, ownerUserId));

/** Unread reports sort by upload day until a collection date exists. */
export async function listRecentReports(ownerUserId: string, profileId: string, limit: number) {
  const query = db
    .select({
      id: reports.id,
      status: reports.status,
      canRetry: canRetryReport(db),
      error: reports.error,
      labName: reports.labName,
      title: reports.title,
      collectedAt: reports.collectedAt,
      date: reportDate,
      score: reports.score,
      tier: reports.tier,
      fileNames: reportFileNames,
    })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(and(ofProfile(ownerUserId, profileId), ne(reports.status, "draft")))
    .orderBy(...newestFirst)
    .limit(limit);
  const [rows, cipher] = await Promise.all([query, cipherFor(ownerUserId)]);
  return rows.map(openReport(cipher));
}

const mappedCount = sql<number>`(select count(*)::int from ${reportMarkers} where ${reportMarkers}.${sql.identifier("report_id")} = ${reports}.${sql.identifier("id")} and ${reportMarkers}.${sql.identifier("marker_key")} is not null and not ${reportMarkers}.${sql.identifier("derived")})`;

export async function listLatestDoneReports(ownerUserId: string, profileId: string) {
  const query = db
    .select({
      id: reports.id,
      labName: reports.labName,
      title: reports.title,
      collectedAt: reports.collectedAt,
      date: reportDate,
      score: reports.score,
      tier: reports.tier,
      coverage: reports.coverage,
      verdict: reports.verdict,
      patterns: reports.patterns,
      pageFiles: reportPageFiles,
      mappedCount,
    })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(and(ofProfile(ownerUserId, profileId), eq(reports.status, "done")))
    .orderBy(...newestFirst);
  const [rows, cipher] = await Promise.all([query, cipherFor(ownerUserId)]);
  return rows.map(openReport(cipher));
}

export async function countReportsInProgress(ownerUserId: string, profileId: string) {
  const [row] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(
      and(
        ofProfile(ownerUserId, profileId),
        inArray(reports.status, ["queued", "processing", "paused"]),
      ),
    );
  return row?.total ?? 0;
}

/** Keep older markers missing from narrow follow-ups, breaking same-day ties by newest upload then worst status. */
export async function listLatestAssessedByMarker(ownerUserId: string, profileId: string) {
  return db
    .selectDistinctOn([reportMarkers.markerKey], {
      markerKey: reportMarkers.markerKey,
      rawName: reportMarkers.rawName,
      status: reportMarkers.status,
      collectedAt: reports.collectedAt,
    })
    .from(reportMarkers)
    .innerJoin(reports, eq(reports.id, reportMarkers.reportId))
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(
      and(
        ofProfile(ownerUserId, profileId),
        eq(reports.status, "done"),
        isNotNull(reports.collectedAt),
        isNotNull(reportMarkers.markerKey),
        isNotNull(reportMarkers.status),
      ),
    )
    .orderBy(
      reportMarkers.markerKey,
      desc(reports.collectedAt),
      desc(reports.createdAt),
      desc(reportMarkers.status),
    );
}

const doneOfProfile = (ownerUserId: string, profileId: string) =>
  and(ofProfile(ownerUserId, profileId), eq(reports.status, "done"));

/** Sort worst last within a report because attention keeps the final row per date. */
export async function listMarkerHistory(
  ownerUserId: string,
  profileId: string,
  loadedStudyIds?: string[],
  include?: (row: VisitMarker) => boolean,
) {
  const scope = { reportId: reports.id, date: reportDate.as("date"), createdAt: reports.createdAt };
  const markers = db
    .select({
      ...scope,
      markerKey: reportMarkers.markerKey,
      value: reportMarkers.value,
      valueText: reportMarkers.valueText,
      unit: reportMarkers.unit,
      status: reportMarkers.status,
      calibratedLow: reportMarkers.calibratedLow,
      calibratedHigh: reportMarkers.calibratedHigh,
      studyId: sql<string | null>`null::uuid`.as("study_id"),
      performedAt: sql<string | null>`null::date`.as("performed_at"),
    })
    .from(reportMarkers)
    .innerJoin(reports, eq(reports.id, reportMarkers.reportId))
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(
      and(
        doneOfProfile(ownerUserId, profileId),
        isNotNull(reportMarkers.markerKey),
        isNotNull(reportMarkers.value),
      ),
    );
  const history = !loadedStudyIds
    ? markers
    : markers.unionAll(
        db
          .select({
            ...scope,
            markerKey: studyMeasurements.key,
            value: studyMeasurements.value,
            valueText: studyMeasurements.valueText,
            unit: studyMeasurements.unit,
            status: studyMeasurements.status,
            calibratedLow: sql<number | null>`null::double precision`,
            calibratedHigh: sql<number | null>`null::double precision`,
            studyId: studies.id,
            performedAt: studies.performedAt,
          })
          .from(studyMeasurements)
          .innerJoin(studies, eq(studies.id, studyMeasurements.studyId))
          .innerJoin(reports, eq(reports.id, studies.reportId))
          .innerJoin(profiles, eq(profiles.id, reports.profileId))
          .where(
            and(
              doneOfProfile(ownerUserId, profileId),
              isNotNull(studyMeasurements.value),
              isNotNull(studyMeasurements.status),
              loadedStudyIds.length ? notInArray(studies.id, loadedStudyIds) : undefined,
            ),
          ),
      );
  const rows = await history.orderBy(sql`date, created_at, status asc nulls first`);
  return rows
    .flatMap(({ markerKey, ...row }) => (markerKey ? [{ markerKey, ...row }] : []))
    .filter((row) => row.status || isFlaggedOptimal(row) || heldCountKey(row) || include?.(row));
}

/** Lists the study alert findings of a profile's done reports, oldest report first. */
export async function listAlertFindings(ownerUserId: string, profileId: string) {
  const query = db
    .select({
      reportId: reports.id,
      date: reportDate,
      kind: findings.kind,
      title: findings.title,
      citedKeys: findings.citedKeys,
      citedStudyIds: findings.citedStudyIds,
    })
    .from(findings)
    .innerJoin(reports, eq(reports.id, findings.reportId))
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(and(doneOfProfile(ownerUserId, profileId), eq(findings.kind, "study_alert")))
    .orderBy(asc(reportDate), asc(reports.createdAt));
  const [rows, cipher] = await Promise.all([query, cipherFor(ownerUserId)]);
  return rows.map((row) => ({ ...row, title: cipher.decrypt(row.title) }));
}

export async function listAssessedMarkers(reportId: string) {
  return db
    .select({
      markerKey: reportMarkers.markerKey,
      rawName: reportMarkers.rawName,
      value: reportMarkers.value,
      unit: reportMarkers.unit,
      status: reportMarkers.status,
      calibratedLow: reportMarkers.calibratedLow,
      calibratedHigh: reportMarkers.calibratedHigh,
    })
    .from(reportMarkers)
    .where(and(eq(reportMarkers.reportId, reportId), isNotNull(reportMarkers.status)))
    .orderBy(readingPosition(reportMarkers));
}

/** The family join preserves profiles without a completed report as a single null match. */
export async function listFamilyDoneReports(ownerUserId: string) {
  const query = db
    .select({
      profileId: profiles.id,
      name: profiles.name,
      relation: profiles.relation,
      reportId: reports.id,
      date: sql<
        string | null
      >`coalesce(${reports.collectedAt}, ${reports.reportedAt}, (${reports.createdAt} at time zone 'UTC')::date)::text`,
      collectedAt: reports.collectedAt,
      reportedAt: reports.reportedAt,
      uploadedAt: reports.createdAt,
      score: reports.score,
      tier: reports.tier,
    })
    .from(profiles)
    .leftJoin(reports, and(eq(reports.profileId, profiles.id), eq(reports.status, "done")))
    .where(eq(profiles.ownerUserId, ownerUserId))
    .orderBy(desc(profiles.isSelf), asc(profiles.createdAt));
  const [rows, cipher] = await Promise.all([query, cipherFor(ownerUserId)]);
  return rows.map((row) => ({ ...row, name: cipher.decrypt(row.name) }));
}

export async function countRiskMarkers(reportIds: string[]) {
  if (reportIds.length === 0) return [];
  return db
    .select({ reportId: reportMarkers.reportId, total: count() })
    .from(reportMarkers)
    .where(and(inArray(reportMarkers.reportId, reportIds), eq(reportMarkers.status, "risk")))
    .groupBy(reportMarkers.reportId);
}
