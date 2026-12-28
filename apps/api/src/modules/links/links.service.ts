import {
  alertHeadline,
  alertHeadlineStart,
  catalogWithStudiesByKey,
  daysBetween,
  droppedStudyQuestions,
  type FindingDraft,
  type LaterVisit,
  maxDoctorQuestions,
  openQuestions,
  rankReportFindings,
  reopenedAlert,
  repeatMarkerDays,
  repeatGap,
  repeatStudyDays,
  restoreReportFindings,
  reviewStoredAlert,
  type Settlement,
  settleFinding,
  storedFindingQuestion,
  typicalGapDays,
  type Visit,
} from "@mediwise/engine";
import type { Narrative, ReportLinkKind } from "@mediwise/shared";
import { AppError } from "../../common/errors.js";
import { dayMs } from "../../config/constants.js";
import { findVisits } from "../findings/index.js";
import { withHeadline } from "../narrative/index.js";
import * as repo from "./links.repo.js";

type Dated = { id: string; date: string; createdAt: Date };
type Sequence = { current: Visit; later: LaterVisit[]; typicalGap: number | null };
type StoredFinding = Pick<
  FindingDraft,
  "kind" | "severity" | "title" | "citedKeys" | "citedStudyIds"
> & { body: string };

/** Break same-day ties by upload order. */
function inOrder(a: Dated, b: Dated): [Dated, Dated] {
  const days = daysBetween(a.date, b.date);
  return days > 0 || (days === 0 && a.createdAt <= b.createdAt) ? [a, b] : [b, a];
}

/** Search both ways within 90 days for out-of-order uploads and preserve dismissed pairs on re-reads. */
export async function proposeLinks(
  userId: string,
  profileId: string,
  report: Dated,
  current: Pick<Visit, "date" | "studies">,
) {
  if (current.studies.length === 0) return;
  const near = await repo.listNearReports(profileId, report.id, current.date, repeatStudyDays);
  const visits = await findVisits(near.map(({ id }) => id));
  const rows = [];
  for (const other of near) {
    const visit = visits.get(other.id)?.visit;
    const days = visit && repeatGap(current, visit);
    if (days === undefined) continue;
    const [earlier, later] =
      days === 0 ? inOrder(report, other) : days > 0 ? [report, other] : [other, report];
    const kind: ReportLinkKind = days === 0 ? "second_opinion" : "repeat";
    rows.push({ earlierReportId: earlier.id, laterReportId: later.id, kind });
  }
  await repo.insertDetectedLinks(userId, rows);
}

export function removeDetectedLinks(...args: Parameters<typeof repo.deleteDetectedLinks>) {
  return repo.deleteDetectedLinks(...args);
}

/** Unlinked visits within 30 days settle only marker repeats, by the rules of `repeatsMarker`. */
export async function loadLaterVisits(
  profileId: string,
  reportId: string,
  date: string,
  reportLinks = repo.listLinks(reportId),
): Promise<{ later: LaterVisit[]; typicalGap: number | null }> {
  const [links, soon, dates] = await Promise.all([
    reportLinks,
    repo.listReportsAfter(profileId, reportId, date, repeatMarkerDays),
    repo.listVisitDates(profileId),
  ]);
  const linked = new Set(
    links.filter((link) => link.earlierReportId === reportId).map((link) => link.laterReportId),
  );
  const ids = [...new Set([...linked, ...soon.map(({ id }) => id)])];
  const visits = await findVisits(ids);
  return {
    later: orderedLaterVisits(ids, linked, visits),
    typicalGap: typicalGapDays([...dates, date]),
  };
}

export function orderedLaterVisits(
  ids: string[],
  linked: Set<string>,
  visits: ReadonlyMap<string, { visit: Visit; createdAt: Date }>,
) {
  const later = ids.flatMap((id) => {
    const found = visits.get(id);
    return found ? [{ ...found, reportId: id, linked: linked.has(id) }] : [];
  });
  return later
    .toSorted(
      (a, b) =>
        a.visit.date.localeCompare(b.visit.date) ||
        Number(b.linked) - Number(a.linked) ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.reportId.localeCompare(b.reportId),
    )
    .map(({ visit, reportId, linked }) => ({ ...visit, reportId, linked }));
}

/** Overlapping follow-up windows share one visit batch, keeping linked reports first on ties. */
export async function loadSequences(profileId: string, reportIds: string[]) {
  const sequences = new Map<string, Sequence>();
  if (!reportIds.length) return sequences;
  const [reports, links] = await Promise.all([
    repo.listDatedReports(profileId),
    repo.listProfileLinks(profileId),
  ]);
  const dates = new Map(reports.map(({ id, date }) => [id, date]));
  const typicalGap = typicalGapDays([...dates.values()]);
  const byDay = new Map<number, string[]>();
  for (const { id, date } of reports) {
    const day = Date.parse(date);
    const ids = byDay.get(day) ?? [];
    ids.push(id);
    byDay.set(day, ids);
  }
  const byEarlier = new Map<string, Set<string>>();
  for (const { earlierReportId, laterReportId } of links) {
    const linked = byEarlier.get(earlierReportId) ?? new Set<string>();
    linked.add(laterReportId);
    byEarlier.set(earlierReportId, linked);
  }
  const windows = reportIds.flatMap((reportId) => {
    const date = dates.get(reportId);
    if (!date) return [];
    const linked = byEarlier.get(reportId) ?? new Set<string>();
    const ids = new Set(linked);
    const start = Date.parse(date);
    for (let offset = 0; offset <= repeatMarkerDays; offset++) {
      for (const id of byDay.get(start + offset * dayMs) ?? []) {
        if (id !== reportId) ids.add(id);
      }
    }
    return [{ reportId, linked, ids: [...ids] }];
  });
  const visitIds = new Set(windows.flatMap(({ reportId, ids }) => [reportId, ...ids]));
  const visits = await findVisits([...visitIds]);
  for (const { reportId, linked, ids } of windows) {
    const current = visits.get(reportId)?.visit;
    if (!current) continue;
    const later = orderedLaterVisits(ids, linked, visits);
    sequences.set(reportId, { current, later, typicalGap });
  }
  return sequences;
}

function step(reportId: string, date: string, labName: string | null, text: string) {
  return { reportId, date, labName, text };
}

/** Recompute settlement on load so link edits immediately update findings, questions and headlines. */
export function settleStored(
  reportId: string,
  { current, later, typicalGap }: Sequence,
  stored: { findings: StoredFinding[]; doctorQuestions: string[]; narrative: Narrative | null },
) {
  const retired = new Set<string>();
  const states = stored.findings.flatMap((saved) => {
    const alert = reviewStoredAlert(saved, current);
    if (alert?.state === "omit") {
      retired.add(alert.askDoctor);
      return [];
    }
    if (alert?.state === "replace") retired.add(alert.replacedQuestion);
    const finding = alert ? { ...saved, title: alert.title, body: alert.body } : saved;
    const settlement =
      alert?.state === "keep" ? undefined : settleFinding(finding, current, later, typicalGap);
    return [{ finding, settlement, alert }];
  });
  const sequence = (settlement: Settlement) => ({
    state: settlement.state,
    earlier: step(reportId, settlement.earlierDate, settlement.earlierLabName, settlement.earlier),
    later: step(settlement.reportId, settlement.date, settlement.labName, settlement.later),
  });
  const settled = states.flatMap(({ finding, settlement }) =>
    settlement?.state === "settled" ? [{ settlement, finding }] : [],
  );
  const narrative = stored.narrative && {
    sections: stored.narrative.sections.map((section) => ({
      ...section,
      sentences: section.sentences.filter(({ text }) => !text.startsWith(alertHeadlineStart)),
    })),
  };
  const headline = alertHeadline(
    current,
    states.map(({ finding, settlement }) => ({ ...finding, settlement })),
  );
  const open = states
    .filter(({ settlement }) => settlement?.state !== "settled")
    .map(({ finding, settlement, alert }) => ({
      finding,
      settlement,
      severity: settlement?.severity ?? finding.severity,
      reopened: alert ?? reopenedAlert(finding, current, settlement),
    }));
  const restored = ({ finding, reopened }: (typeof open)[number], studyAlert: boolean) =>
    (finding.kind === "study_alert") === studyAlert ? reopened?.askDoctor : undefined;
  const alerts = open.flatMap((item) => restored(item, true) ?? []);
  const markers = open.flatMap((item) => restored(item, false) ?? []);
  const settlements = settled.map(({ settlement }) => settlement);
  const markerKeys = new Set([
    ...current.markers.map(({ markerKey }) => markerKey),
    ...stored.findings.flatMap(({ kind, citedKeys }) =>
      kind === "risk" || kind === "change" ? citedKeys : [],
    ),
  ]);
  const markerSubjects = [...markerKeys].flatMap((key) => {
    const subject = catalogWithStudiesByKey.get(key)?.name;
    return subject ? [{ subject }] : [];
  });
  const quotes = states.flatMap(({ finding }) => {
    if (finding.kind !== "study_alert") return [];
    const id = finding.citedStudyIds[0];
    const subject = / report says: "(.+)"$/.exec(finding.title)?.[1];
    return id && subject ? [{ id, subject }] : [];
  });
  const onTop = new Set<string>();
  for (const { finding, reopened } of open) {
    if (finding.kind !== "study_alert") continue;
    const question = reopened?.askDoctor ?? storedFindingQuestion(finding, current);
    if (!question) continue;
    const others = quotes.filter(({ id }) => id !== finding.citedStudyIds[0]);
    const subjects = [...settlements, ...others, ...markerSubjects];
    if (droppedStudyQuestions([question], [], subjects).length) onTop.add(question);
  }
  let doctorQuestions = openQuestions(
    stored.doctorQuestions.filter((question) => !retired.has(question) && !onTop.has(question)),
    settlements,
  );
  if (alerts.length || markers.length) {
    const openAlerts = new Set<string>();
    const openRisks = new Set<string>();
    const openNonRisks = new Set<string>();
    for (const { finding, severity, reopened } of open) {
      const question = reopened?.askDoctor ?? storedFindingQuestion(finding, current);
      if (!question) continue;
      if (finding.kind === "study_alert") openAlerts.add(question);
      else if (severity === "risk") openRisks.add(question);
      else openNonRisks.add(question);
    }
    const riskMarkers = open
      .filter(({ severity }) => severity === "risk")
      .flatMap((item) => restored(item, false) ?? []);
    const wanted = [...new Set([...alerts, ...doctorQuestions, ...markers])];
    const available = stored.doctorQuestions.filter((text) => doctorQuestions.includes(text));
    const priority = new Set([
      ...alerts,
      ...available.filter((question) => openAlerts.has(question)),
      ...riskMarkers,
      ...available.filter((question) => openRisks.has(question)),
      ...available.filter((question) => !openNonRisks.has(question)),
      ...available,
      ...markers,
    ]);
    const keep = new Set([...priority].filter((q) => !onTop.has(q)).slice(0, maxDoctorQuestions));
    doctorQuestions = wanted.filter((question) => keep.has(question));
  }
  const sharedLineQuestions = [...onTop];
  return {
    findings: open
      .toSorted((a, b) => Number(!restored(a, true)) - Number(!restored(b, true)))
      .map(({ finding, settlement, severity, reopened }) => ({
        ...finding,
        body: reopened?.body ?? finding.body,
        severity,
        sequence: settlement ? sequence(settlement) : null,
      })),
    settled: settled.map(({ finding, settlement }) => ({
      kind: finding.kind,
      title: finding.title,
      ...sequence(settlement),
    })),
    doctorQuestions: [...sharedLineQuestions, ...doctorQuestions],
    sharedLineQuestions,
    narrative: narrative && withHeadline(narrative, headline),
  };
}

export function settleReport(
  reportId: string,
  sequence: Sequence,
  stored: Parameters<typeof settleStored>[2],
) {
  const { current, later, typicalGap } = sequence;
  const restored = restoreReportFindings(
    current,
    stored.findings,
    stored.doctorQuestions,
    later,
    typicalGap,
  );
  const { sharedLineQuestions, ...settled } = settleStored(reportId, sequence, {
    ...restored,
    narrative: stored.narrative,
  });
  return {
    ...settled,
    reopenedQuestions: settled.doctorQuestions.filter(
      (question) => !restored.doctorQuestions.includes(question),
    ),
    ...rankReportFindings(
      settled.findings,
      settled.doctorQuestions,
      restored.restoredQuestions,
      sharedLineQuestions,
    ),
  };
}

export async function loadReportLinks(
  userId: string,
  profileId: string,
  reportId: string,
  date: string,
) {
  const stored = repo.listLinks(reportId, userId);
  const [links, visits] = await Promise.all([
    listReportLinks(reportId, stored),
    loadLaterVisits(profileId, reportId, date, stored),
  ]);
  return { links, ...visits };
}

export async function listReportLinks(reportId: string, stored = repo.listLinks(reportId)) {
  const links = await stored;
  return links.map(({ id, kind, state, createdBy, earlierReportId, other }) => ({
    id,
    kind,
    state,
    createdBy,
    role: earlierReportId === reportId ? ("earlier" as const) : ("later" as const),
    other,
  }));
}

/** Return 404 for foreign reports to hide their existence. */
export async function linkReports(
  userId: string,
  reportId: string,
  otherId: string,
  kind: ReportLinkKind,
) {
  if (reportId === otherId) throw new AppError(422, "Select a different report");
  const [report, other] = await Promise.all([
    repo.findOwnedReport(userId, reportId),
    repo.findOwnedReport(userId, otherId),
  ]);
  if (!report || !other) throw new AppError(404, "We could not find this report");
  if (report.profileId !== other.profileId) {
    throw new AppError(422, "Select a report of the same person");
  }
  if (report.status !== "done" || other.status !== "done") {
    throw new AppError(422, "Wait until we read both reports");
  }
  const [earlier, later] = inOrder(report, other);
  await repo.upsertUserLink(userId, { earlierReportId: earlier.id, laterReportId: later.id, kind });
  return listReportLinks(reportId);
}

export async function setLinkState(
  userId: string,
  reportId: string,
  linkId: string,
  state: "confirmed" | "dismissed",
) {
  const report = await repo.findOwnedReport(userId, reportId);
  if (!report) throw new AppError(404, "We could not find this report");
  const link = await repo.updateLinkState(reportId, linkId, state);
  if (!link) throw new AppError(404, "We could not find this link");
  return listReportLinks(reportId);
}

export async function listLinkedPairs(profileId: string) {
  return (await repo.listProfileLinks(profileId)).map(
    ({ earlierReportId, laterReportId }) => `${earlierReportId}:${laterReportId}`,
  );
}
