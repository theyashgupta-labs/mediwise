import {
  type AttentionAlert,
  type AttentionVisit,
  buildAttention,
  buildPatternTrends,
  buildSuggestions,
  catalogWithStudiesByKey,
  isUncheckedPrintedReading,
  markerText,
  mergeEcg,
  otherEcgReadings,
  patternText,
  repeatReadings,
  reportPattern,
  restoreStudyAlerts,
  retestDueDate,
  reviewStoredAlert,
  sameScoreScale,
  settleFinding,
  storedDeviation,
  type TextLocale,
  typicalGapDays,
  type Visit,
} from "@mediwise/engine";
import { pageLimitMessage, problemText } from "../../common/problem-copy.js";
import { listFindings } from "../findings/index.js";
import { loadSequences, settleReport } from "../links/index.js";
import { getOwnedProfile } from "../profiles/index.js";
import { reportChecks } from "../reports/index.js";
import { dashboardConflicts, type ConflictReading } from "./dashboard.conflicts.js";
import * as repo from "./dashboard.repo.js";

const recentLimit = 5;
const moveFirstLimit = 3;
const latestLimit = 60;
const leadMinMarkers = 10;
const newSinceLimit = 3;

type AssessedMarker = Awaited<ReturnType<typeof repo.listAssessedMarkers>>[number];
type LatestByMarker = Awaited<ReturnType<typeof repo.listLatestAssessedByMarker>>[number];
type AttentionGaps = NonNullable<Parameters<typeof buildAttention>[2]>;

type Ranked = Pick<
  AssessedMarker,
  "markerKey" | "status" | "value" | "calibratedLow" | "calibratedHigh"
>;

function distance(row: Ranked) {
  return row.value === null ? 0 : Math.abs(storedDeviation(row, row.value));
}

/** Match the engine's risk-before-watch order, then greatest distance from optimal. */
export function rankStoredMoveFirst<T extends Ranked>(rows: T[], limit: number) {
  const flagged = (status: "risk" | "watch") =>
    rows.filter((row) => row.status === status).sort((a, b) => distance(b) - distance(a));
  return [...flagged("risk"), ...flagged("watch")].slice(0, limit);
}

/** Leave the 30-day filter and overdue checks to the reader's local clock. */
function listRetests(rows: LatestByMarker[]) {
  return rows
    .flatMap(({ markerKey, status, rawName, collectedAt }) => {
      const dueOn =
        markerKey && status && collectedAt
          ? retestDueDate(markerKey, status, collectedAt)
          : undefined;
      if (!markerKey || !collectedAt || !dueOn) return [];
      const name = catalogWithStudiesByKey.get(markerKey)?.name ?? rawName;
      return [{ markerKey, name, dueOn, measuredOn: collectedAt }];
    })
    .sort((a, b) => a.dueOn.localeCompare(b.dueOn));
}

function dashboardMarkers(rows: AssessedMarker[], studies: Visit["studies"], date: string) {
  const merged = mergeEcg(rows, studies, date);
  return [...merged.markers, ...otherEcgReadings(merged.markers, merged.studies)];
}

/** Groups stored marker rows into visits, keeping the oldest-first order of the rows. */
function toVisits(rows: Awaited<ReturnType<typeof repo.listMarkerHistory>>) {
  const visits = new Map<string, AttentionVisit>();
  for (const { reportId, date, studyId, ...row } of rows) {
    if (studyId) continue;
    const visit = visits.get(reportId) ?? { reportId, date, markers: [] };
    visit.markers.push(row);
    visits.set(reportId, visit);
  }
  return [...visits.values()];
}

type AlertRows = Awaited<ReturnType<typeof repo.listAlertFindings>>;
type Sequences = Awaited<ReturnType<typeof loadSequences>>;

function conflictStudies(sequences: Sequences, doneIds: Set<string>) {
  const studies = new Map<string, ConflictReading[]>();
  for (const [id, { current, later }] of sequences) {
    for (const { reportId, date, studies: loaded } of [{ ...current, reportId: id }, ...later]) {
      if (!doneIds.has(reportId)) continue;
      for (const { id: studyId, performedAt, measurements } of loaded) {
        if (studies.has(studyId)) continue;
        studies.set(
          studyId,
          measurements.map(({ key: markerKey, ...row }) => ({
            ...row,
            reportId,
            date,
            markerKey,
            studyId,
            performedAt,
          })),
        );
      }
    }
  }
  return { ids: [...studies.keys()], readings: [...studies.values()].flat() };
}

function settleAlerts(stored: AlertRows, sequences: Sequences): AttentionAlert[] {
  const byReport = new Map<string, AlertRows>();
  for (const row of stored) {
    const rows = byReport.get(row.reportId) ?? [];
    rows.push(row);
    byReport.set(row.reportId, rows);
  }
  const alerts: AttentionAlert[] = stored.flatMap(({ reportId, date, title }) =>
    sequences.has(reportId) ? [] : [{ reportId, date, title }],
  );
  for (const [reportId, { current, later, typicalGap }] of sequences) {
    const { kept, missing } = restoreStudyAlerts(current, byReport.get(reportId) ?? []);
    for (const finding of [...kept, ...missing]) {
      const alert = reviewStoredAlert(finding, current);
      if (alert?.state === "omit") continue;
      const settlement =
        alert?.state === "keep" ? undefined : settleFinding(finding, current, later, typicalGap);
      alerts.push({
        reportId,
        date: current.date,
        title: alert?.title ?? finding.title,
        settlement,
      });
    }
  }
  return alerts;
}

const isFullPanel = (report: { mappedCount: number }) => report.mappedCount >= leadMinMarkers;

function dashboardReports(done: Awaited<ReturnType<typeof repo.listLatestDoneReports>>) {
  const leadIndex = Math.max(
    done.findIndex((report) => report.score !== null && isFullPanel(report)),
    0,
  );
  const latest = done[leadIndex];
  const candidates = latest ? [...new Set([done[0]!.id, latest.id])] : [];
  const newer = done.slice(0, Math.min(leadIndex, newSinceLimit));
  return { leadIndex, latest, candidates, newer };
}

function alertSequences(
  profileId: string,
  alerts: AlertRows,
  candidates: string[],
  newer: { id: string }[],
) {
  const ids = new Set(alerts.map(({ reportId }) => reportId));
  for (const id of candidates) ids.add(id);
  for (const { id } of newer) ids.add(id);
  return loadSequences(profileId, [...ids]);
}

async function listAlerts(userId: string, profileId: string) {
  const [stored, allDone] = await Promise.all([
    repo.listAlertFindings(userId, profileId),
    repo.listLatestDoneReports(userId, profileId),
  ]);
  const { candidates, newer } = dashboardReports(allDone.slice(0, latestLimit));
  return settleAlerts(stored, await alertSequences(profileId, stored, candidates, newer));
}

export async function loadAttentionInput(userId: string, profileId: string, withAlerts = true) {
  const [rows, alerts] = await Promise.all([
    repo.listMarkerHistory(userId, profileId),
    withAlerts ? listAlerts(userId, profileId) : [],
  ]);
  return { visits: toVisits(rows), alerts };
}

function nameAttention(visits: AttentionVisit[], alerts: AttentionAlert[], gaps?: AttentionGaps) {
  return buildAttention(visits, alerts, gaps, true).map((item) =>
    item.kind === "alert"
      ? { ...item, markerKey: null, name: item.title }
      : { ...item, name: catalogWithStudiesByKey.get(item.markerKey)?.name ?? item.markerKey },
  );
}

/** Trends needs only markers, so skip alert sequence queries there. */
export async function listAttention(userId: string, profileId: string, withAlerts = true) {
  const { visits, alerts } = await loadAttentionInput(userId, profileId, withAlerts);
  return nameAttention(visits, alerts);
}

/** Every suggestion marker already has an attention row with the matching report and value. */
async function buildOverview(
  visits: AttentionVisit[],
  alerts: AttentionAlert[],
  locale: TextLocale,
  reports: Awaited<ReturnType<typeof repo.listLatestDoneReports>>,
  findingsFor: (id: string) => ReturnType<typeof listFindings>,
  conflicts: ReturnType<typeof dashboardConflicts>,
  hideClearances: boolean,
  gaps: AttentionGaps,
) {
  const uploadDays = new Map(
    reports.filter(({ collectedAt }) => collectedAt === null).map(({ id, date }) => [id, date]),
  );
  const withUploadDay = <T extends { reportId: string; date: string }>(row: T) => ({
    ...row,
    ...(uploadDays.get(row.reportId) === row.date && { uploaded: true }),
  });
  const attention = nameAttention(visits, alerts, gaps).map((item) =>
    item.kind === "marker"
      ? { ...withUploadDay(item), previous: item.previous && withUploadDay(item.previous) }
      : withUploadDay(item),
  );
  const flagged = new Map(
    attention.flatMap((item) => (item.kind === "marker" ? [[item.markerKey, item] as const] : [])),
  );
  const disputed = new Set<string>();
  for (const { markerKey, unit, reportId, previous } of flagged.values()) {
    const date = conflicts.dates.get(reportId);
    if (date && conflicts.add(markerKey, unit, date)) disputed.add(markerKey);
    if (previous) conflicts.add(markerKey, unit, previous.date);
  }
  const suggestions = buildSuggestions(visits, alerts, locale).map((suggestion) => ({
    ...suggestion,
    ...(suggestion.markerKeys.some((key) => disputed.has(key)) && { disputed: true }),
    markers: suggestion.markerKeys.flatMap((key) => {
      const item = flagged.get(key);
      if (!item) return [];
      const { markerKey, name, value, unit, reportId } = item;
      return [{ markerKey, name, value, unit, reportId }];
    }),
  }));
  const clearedPatterns = new Set<string>();
  const trends = buildPatternTrends(
    visits,
    (key, readings) => {
      if (hideClearances) return;
      for (const { reportId, row } of readings) {
        const date = conflicts.dates.get(reportId);
        if (date && conflicts.add(row.markerKey, row.unit, date)) clearedPatterns.add(key);
      }
    },
    hideClearances ? undefined : gaps,
  );
  const sugar = trends.find(({ key }) => key === "prediabetes");
  if (sugar && !sugar.bloodSugarRisk && sugar.change !== "cleared") {
    for (const id of new Set(sugar.matched.map(({ reportId }) => reportId))) {
      const stored = reports.find((report) => report.id === id)?.patterns;
      const pattern = stored?.find(({ key }) => key === sugar.key);
      if (!pattern) continue;
      const markers = visits.find((visit) => visit.reportId === id)?.markers ?? [];
      if (
        reportPattern(pattern, []).severity === "risk" ||
        reportPattern(pattern, repeatReadings(markers, await findingsFor(id))).severity === "risk"
      ) {
        sugar.bloodSugarRisk = true;
        sugar.severity = "risk";
        if (sugar.change !== "worsening") sugar.change = null;
        const firstWatch = trends.findIndex((trend) => trend.severity === "watch");
        const index = trends.indexOf(sugar);
        if (firstWatch !== -1 && firstWatch < index) {
          trends.splice(index, 1);
          trends.splice(firstWatch, 0, sugar);
        }
        break;
      }
    }
  }
  const patterns = trends
    .filter(({ change }) => !hideClearances || change !== "cleared")
    .map((trend) => {
      const { key, change, matched } = trend;
      const { name, description, severity = trend.severity } = patternText(trend, locale);
      const visibleChange = hideClearances && change === "improving" ? null : change;
      const hasDispute =
        change !== "cleared" &&
        matched.some(({ markerKey, unit, reportId }) => {
          const date = conflicts.dates.get(reportId);
          return !!date && conflicts.has(markerKey, unit === "ratio" ? undefined : unit, date);
        });
      const pattern = { key, severity, change: visibleChange, matched, name, description };
      return { ...pattern, ...(hasDispute && { disputed: true }) };
    });
  const markers = [...conflicts.markers.values()];
  return {
    attention,
    suggestions,
    patterns,
    ...(markers.length > 0 && { conflicts: { markers, clearedPatterns: [...clearedPatterns] } }),
  };
}

export async function getDashboardStatus(userId: string, profileId: string) {
  await getOwnedProfile(userId, profileId);
  return { processingCount: await repo.countReportsInProgress(userId, profileId) };
}

/**
 * Compare the newest scored full panel only with another full panel.
 *
 * @remarks
 * Later narrow reports belong in newSince. Without a full panel use the newest report and a narrow
 * comparison. Attention, suggestions and patterns span the full history.
 */
export async function getDashboard(userId: string, profileId: string, locale: TextLocale = "en") {
  await getOwnedProfile(userId, profileId);
  const [reports, allDone, processingCount, newestByMarker, alerts] = await Promise.all([
    repo.listRecentReports(userId, profileId, recentLimit),
    repo.listLatestDoneReports(userId, profileId),
    repo.countReportsInProgress(userId, profileId),
    repo.listLatestAssessedByMarker(userId, profileId),
    repo.listAlertFindings(userId, profileId),
  ]);
  const recent = reports.map((report) => ({
    ...report,
    canRetry: report.canRetry && report.error !== pageLimitMessage,
    error: report.error && problemText(report.error, locale),
  }));
  const done = allDone.slice(0, latestLimit);
  const { leadIndex, latest, candidates, newer } = dashboardReports(done);
  const [storedRows, newerRows, { findings, history: historyRows, studies }] = await Promise.all([
    latest ? repo.listAssessedMarkers(latest.id) : [],
    Promise.all(newer.map(({ id }) => repo.listAssessedMarkers(id))),
    dashboardFindings(userId, profileId, alerts, candidates, newer).then(async (findings) => {
      const studies = conflictStudies(findings.sequences, new Set(allDone.map(({ id }) => id)));
      const history = await repo.listMarkerHistory(
        userId,
        profileId,
        studies.ids,
        isUncheckedPrintedReading,
      );
      return { findings, history, studies };
    }),
  ]);
  const history: typeof historyRows = [];
  const gaps: AttentionGaps[number][] = [];
  const slots = new Map<string, number>();
  const retained = new Set<string>();
  for (const row of historyRows) {
    const { markerKey, reportId, studyId } = row;
    if (!slots.has(reportId)) slots.set(reportId, retained.size);
    if (!studyId && isUncheckedPrintedReading(row)) {
      gaps.push({ markerKey, reportId, slot: slots.get(reportId)! });
    } else {
      history.push(row);
      if (!studyId) retained.add(reportId);
    }
  }
  const studiesOf = (id: string) => findings.sequences.get(id)?.current.studies ?? [];
  const newSince = newer.map(({ id, date, labName }, index) => ({
    id,
    date,
    labName,
    markers: dashboardMarkers(newerRows[index]!, studiesOf(id), date).map((row) => ({
      markerKey: row.markerKey,
      name: catalogWithStudiesByKey.get(row.markerKey ?? "")?.name ?? row.rawName,
      value: row.value,
      unit: row.unit,
      status: row.status,
    })),
  }));
  const visits = toVisits(history).map((visit) => ({
    ...visit,
    markers: mergeEcg(visit.markers, studiesOf(visit.reportId), visit.date).markers,
  }));
  const { unchecked: latestUnchecked, ...warning } = reportChecks(allDone);
  const overview = await buildOverview(
    visits,
    findings.alerts,
    locale,
    allDone,
    findings.findingsFor,
    dashboardConflicts(visits, [...history, ...studies.readings]),
    warning.uncheckedCause === "range" || warning.uncheckedCause === "both",
    gaps,
  );
  if (!latest)
    return {
      latest: null,
      latestUnchecked: false,
      ...warning,
      newSince: [],
      moveFirst: [],
      ...overview,
      retests: [],
      newestFinding: null,
      recent,
      processingCount,
    };
  const previous = done
    .slice(leadIndex + 1)
    .find(
      (report) =>
        report.date !== latest.date &&
        report.score !== null &&
        isFullPanel(report) === isFullPanel(latest) &&
        sameScoreScale(report.coverage ?? 100, latest.coverage ?? 100),
    );

  const rows = dashboardMarkers(storedRows, studiesOf(latest.id), latest.date);
  const counts = { optimal: 0, watch: 0, risk: 0 };
  rows.forEach((row) => row.status && counts[row.status]++);
  const deltaSincePrevious =
    previous && previous.score !== null && latest.score !== null
      ? { score: latest.score - previous.score, since: previous.date }
      : null;
  const moveFirst = rankStoredMoveFirst(rows, moveFirstLimit).map((row) => {
    const entry = row.markerKey ? catalogWithStudiesByKey.get(row.markerKey) : undefined;
    return {
      reportId: latest.id,
      markerKey: row.markerKey,
      name: entry?.name ?? row.rawName,
      description: entry ? markerText(entry, locale).description : null,
      value: row.value,
      unit: row.unit,
      status: row.status,
    };
  });
  return {
    latest: {
      id: latest.id,
      labName: latest.labName,
      title: latest.title,
      collectedAt: latest.collectedAt,
      date: latest.date,
      score: latest.score,
      tier: latest.tier,
      coverage: latest.coverage,
      mappedCount: latest.mappedCount,
      counts,
      deltaSincePrevious,
    },
    latestUnchecked,
    ...warning,
    newSince,
    moveFirst,
    ...overview,
    retests: listRetests(newestByMarker),
    newestFinding: findings.newestFinding,
    recent,
    processingCount,
  };
}

/** Exclude settled findings so Home never suggests a question the report page has resolved. */
async function dashboardFindings(
  userId: string,
  profileId: string,
  alerts: AlertRows,
  candidates: string[],
  newer: { id: string }[],
) {
  const stored = await Promise.all(
    candidates.map(async (reportId) => ({
      reportId,
      findings: await listFindings(reportId, userId),
    })),
  );
  const sequences = await alertSequences(profileId, alerts, candidates, newer);
  const settled = settleAlerts(alerts, sequences);
  const findingsFor = async (id: string) =>
    stored.find(({ reportId }) => reportId === id)?.findings ?? listFindings(id, userId);
  for (const { reportId, findings } of stored) {
    const sequence = sequences.get(reportId);
    const input = { findings, doctorQuestions: [], narrative: null };
    const open = sequence ? settleReport(reportId, sequence, input).findings : findings;
    if (open[0]) {
      return {
        sequences,
        alerts: settled,
        findingsFor,
        newestFinding: { reportId, title: open[0].title },
      };
    }
  }
  return { sequences, alerts: settled, findingsFor, newestFinding: null };
}

type FamilyRow = Awaited<ReturnType<typeof repo.listFamilyDoneReports>>[number];

function isNewer(row: FamilyRow, than: FamilyRow) {
  if (!row.date || !row.uploadedAt) return false;
  if (!than.date || !than.uploadedAt) return true;
  return row.date === than.date ? row.uploadedAt > than.uploadedAt : row.date > than.date;
}

/** Let the reader's local day determine report age. */
export async function getFamily(userId: string) {
  const latestByProfile = new Map<string, FamilyRow>();
  const datesByProfile = new Map<string, string[]>();
  for (const row of await repo.listFamilyDoneReports(userId)) {
    const seen = latestByProfile.get(row.profileId);
    if (!seen || isNewer(row, seen)) latestByProfile.set(row.profileId, row);
    if (row.date)
      datesByProfile.set(row.profileId, [...(datesByProfile.get(row.profileId) ?? []), row.date]);
  }
  const latest = [...latestByProfile.values()];
  const risk = await repo.countRiskMarkers(latest.flatMap((row) => row.reportId ?? []));
  const riskByReport = new Map(risk.map((row) => [row.reportId, row.total]));
  return latest.map((row) => ({
    id: row.profileId,
    name: row.name,
    relation: row.relation,
    typicalGapDays: typicalGapDays(datesByProfile.get(row.profileId) ?? []),
    latest:
      row.reportId && row.date
        ? {
            id: row.reportId,
            date: row.date,
            ...(row.collectedAt === null && row.reportedAt === null && { uploaded: true }),
            score: row.score,
            tier: row.tier,
            riskCount: riskByReport.get(row.reportId) ?? 0,
          }
        : null,
  }));
}
