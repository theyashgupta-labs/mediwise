import {
  bloodSugarCopy,
  buildFindings,
  catalogWithStudiesByKey,
  changeNotesAtEnd,
  daysBetween,
  type FindingDraft,
  isWhiteCell,
  openFindingFallback,
  type PatternMatch,
  pickMarkers,
  repeatMarkerDays,
  repeatReadings,
  restoreMissingRisks,
  restoreStoredRepeats,
  typicalGapDays,
  type Visit,
} from "@mediwise/engine";
import type { ReportStatus } from "@mediwise/shared";
import { isDeepStrictEqual } from "node:util";
import { earlierVisitLimit, fallbackFindings } from "../findings/index.js";
import { orderedLaterVisits } from "../links/index.js";

type Stored = ReturnType<typeof fallbackFindings>[number];
type Rewrite = { id: string; findings?: Stored[]; doctorQuestions: string[] };
type History = ReadonlyMap<
  string,
  { visit: Visit; createdAt: Date; patterns: PatternMatch[]; status: ReportStatus }
>;

function sameDraft(a: FindingDraft, b: FindingDraft) {
  return (
    a.kind === b.kind &&
    a.title === b.title &&
    isDeepStrictEqual(a.facts, b.facts) &&
    isDeepStrictEqual(a.settlement, b.settlement) &&
    isDeepStrictEqual(a.citedKeys, b.citedKeys) &&
    isDeepStrictEqual(a.citedStudyIds, b.citedStudyIds)
  );
}

export function engineFindings(
  drafts: FindingDraft[],
  first?: { drafts: FindingDraft[]; findings: Stored[] },
) {
  const rows = fallbackFindings(
    drafts.map((draft) => ({ ...draft, fallback: draft.fallback ?? openFindingFallback })),
  );
  if (!first) return rows;
  return rows.map((row, index) => {
    const match = first.drafts.find((old) => sameDraft(old, drafts[index]!));
    const saved = match && first.findings.find((finding) => finding.rank === match.rank);
    return saved ? { ...row, body: saved.body } : row;
  });
}

function canBeLater(date: string, otherDate: string, linked: boolean) {
  const days = daysBetween(date, otherDate);
  return linked || (days >= 0 && days <= repeatMarkerDays);
}

export function rewriteHistory(
  removed: Visit & { reportId: string; createdAt: Date; status: ReportStatus },
  history: History,
  stored: { id: string; findings: Stored[]; doctorQuestions: string[] }[],
  links: { earlierReportId: string; laterReportId: string; state: string }[],
) {
  const keys = new Set(removed.markers.map(({ markerKey }) => markerKey));
  const overlaps = ({ citedKeys, citedStudyIds }: Stored) =>
    citedKeys.some((key) => keys.has(key)) ||
    (citedStudyIds.length > 0 && removed.studies.length > 0);
  const visits = [...history.values()]
    .filter(({ status }) => status === "done")
    .sort(
      (a, b) =>
        b.visit.date.localeCompare(a.visit.date) || b.createdAt.getTime() - a.createdAt.getTime(),
    );
  const dates = visits.map(({ visit }) => visit.date);
  return stored.flatMap<Rewrite>(({ id, findings, doctorQuestions }) => {
    const { visit, patterns, status } = history.get(id)!;
    if (status === "processing" && !findings.length && !doctorQuestions.length) return [];
    const outgoing = links.filter((link) => link.earlierReportId === id);
    const couldConfirm = canBeLater(
      visit.date,
      removed.date,
      outgoing.some((link) => link.laterReportId === removed.reportId),
    );
    const rewriteFindings = findings.some((row) =>
      couldConfirm
        ? overlaps(row)
        : row.kind === "change" && row.citedKeys.some((key) => keys.has(key)),
    );
    const sharedMarker = visit.markers.some(({ markerKey }) => keys.has(markerKey));
    if (!rewriteFindings && !sharedMarker) return [];
    const earlier = visits.filter((row) => row.visit.date < visit.date).slice(0, earlierVisitLimit);
    const linked = new Set(
      outgoing.filter((link) => link.state !== "dismissed").map((link) => link.laterReportId),
    );
    const laterIds = [...history.keys()].filter((other) => {
      const row = history.get(other)!;
      const connected = linked.has(other);
      return (
        other !== id &&
        (row.status === "done" || connected) &&
        (connected || row.visit.date >= visit.date)
      );
    });
    const later = orderedLaterVisits(laterIds, linked, history, visit.date);
    const gap = typicalGapDays([...dates, visit.date]);
    const built = buildFindings(
      visit,
      earlier.map((row) => row.visit),
      patterns,
      later,
      gap,
    );
    const copy = bloodSugarCopy(
      [...visit.markers, ...repeatReadings(visit.markers, findings)],
      patterns,
    );
    const questions = doctorQuestions.map(copy.replace);
    const restored = restoreMissingRisks(visit, findings, built, {
      keys,
      questions: questions.filter((question) => !built.doctorQuestions.includes(question)),
    });
    const rebuilt = restoreStoredRepeats(visit, findings, restored);
    if (!rewriteFindings) {
      const missingRisk = (key: string) =>
        keys.has(key) &&
        !findings.some((row) => row.citedKeys.includes(key)) &&
        (isWhiteCell(key)
          ? visit.markers.some((row) => row.markerKey === key && row.status === "risk")
          : visit.markers.find((row) => row.markerKey === key && row.status)?.status === "risk");
      const added = rebuilt.findings.filter(
        ({ kind, citedKeys }) =>
          (kind === "risk" || kind === "change") && citedKeys.some(missingRisk),
      );
      if (added.length) {
        const rank = Math.max(-1, ...findings.map((row) => row.rank)) + 1;
        const risks = engineFindings(added).map((row, index) => ({ ...row, rank: rank + index }));
        return [
          { id, findings: [...findings, ...risks], doctorQuestions: rebuilt.doctorQuestions },
        ];
      }
      return isDeepStrictEqual(questions, rebuilt.doctorQuestions.map(copy.replace))
        ? []
        : [{ id, doctorQuestions: rebuilt.doctorQuestions }];
    }
    const drafts = rebuilt.findings.map((draft) => {
      if (
        draft.kind !== "change" ||
        draft.direction !== "worsening" ||
        (draft.fallback ?? openFindingFallback) !== openFindingFallback ||
        !findings.some(
          (old) => old.kind === "change" && isDeepStrictEqual(old.citedKeys, draft.citedKeys),
        )
      )
        return draft;
      const name = catalogWithStudiesByKey.get(draft.citedKeys[0]!)?.name;
      if (!name) return draft;
      return {
        ...draft,
        fallback: `${name} got worse. Ask your doctor what could explain this change.`,
      };
    });
    const rows = engineFindings(drafts).map((row) => {
      if (couldConfirm && overlaps(row)) return row;
      const match = findings.find(
        (old) =>
          old.kind === row.kind &&
          old.title === row.title &&
          isDeepStrictEqual(old.citedKeys, row.citedKeys) &&
          isDeepStrictEqual(old.citedStudyIds, row.citedStudyIds),
      );
      if (!match) return row;
      const sameCaveat =
        changeNotesAtEnd(match.body).unchecked === changeNotesAtEnd(row.body).unchecked;
      if (sameCaveat || row.kind !== "change" || removed.status !== "done")
        return { ...row, body: match.body };
      const key = row.citedKeys[0]!;
      const newer = earlier.filter(
        ({ visit: { date }, createdAt }) =>
          date > removed.date || (date === removed.date && createdAt >= removed.createdAt),
      );
      const compared =
        removed.date < visit.date &&
        newer.length < earlierVisitLimit &&
        pickMarkers(removed).get(key)?.value !== undefined &&
        !newer.some(({ visit }) => pickMarkers(visit).get(key)?.value !== undefined);
      return compared ? row : { ...row, body: match.body };
    });
    return [{ id, findings: rows, doctorQuestions: rebuilt.doctorQuestions }];
  });
}
