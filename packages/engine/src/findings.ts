import { isFlaggedOptimal } from "./attention.js";
import {
  bloodSugarCopy,
  coreMarkerKeys,
  countsInScore,
  derived,
  isLabEcg,
  markers,
  type Marker,
  studyMarkers,
} from "./catalog/index.js";
import { mergeEcg } from "./ecg.js";
import { assessed, isPrintedSpelling, isUncheckedPrintedReading } from "./normalise.js";
import { riskQuestion, runLinks } from "./patterns/run-patterns.js";
import { alertLine, rangeAlertLine, resolved } from "./patterns/study-alerts.js";
import { withUnit } from "./rank.js";
import { pickMarkers, type Picked, repeatReading, repeatReadings } from "./readings.js";
import { clearStudy, cystGone, openQuestions, settleFinding } from "./sequence.js";
import { rowTrendDirection, storedDeviation } from "./status.js";
import type {
  FindingDraft,
  FindingKind,
  FindingSeverity,
  LaterVisit,
  MarkerResult,
  PatternMatch,
  Visit,
  VisitMarker,
  Settlement,
} from "./types.js";

const maxFindings = 12;
const extraWatchSuffix = " needs attention";
export const maxDoctorQuestions = 6;
export const openFindingFallback =
  "This report has this result. Ask your doctor about this result.";
const minGoodNews = 3;
const catalog = new Map(
  [...markers, ...derived, ...studyMarkers].map((entry, order) => [entry.key, { entry, order }]),
);
const studyNames = new Map(studyMarkers.map((entry) => [entry.key, entry.name]));
const core = new Set(coreMarkerKeys);
const monthNames =
  "January February March April May June July August September October November December".split(
    " ",
  );
const months = monthNames.map((name) => name.slice(0, 3));
const severityOrder: Record<FindingSeverity, number> = { risk: 0, watch: 1, optimal: 2 };
const kindOrder: Record<FindingKind, number> = {
  study_alert: -1,
  link: 0,
  change: 1,
  risk: 2,
  study: 3,
  good_news: 4,
};
export const studyKindNames: Record<string, string> = {
  xray: "X-ray",
  ultrasound: "ultrasound",
  ct: "CT scan",
  mri: "MRI scan",
  ecg: "ECG",
  pathology: "pathology",
};
export const methodNote =
  "Different labs measured these values, so the method may differ. Compare them with care.";

export const uncheckedComparisonNote =
  "MediWise could not check one of these results against a range, so this change may not be real. Ask your doctor to check both results.";

export function changeNotesAtEnd(text: string) {
  const method = text.endsWith(methodNote);
  const unchecked = text.endsWith(`${uncheckedComparisonNote}${method ? ` ${methodNote}` : ""}`);
  const note = [unchecked && uncheckedComparisonNote, method && methodNote]
    .filter(Boolean)
    .join(" ");
  return { note, unchecked, method };
}

export function updateUncheckedComparisonNote(body: string, rebuilt: string) {
  const { note, unchecked, method } = changeNotesAtEnd(body);
  const expected = changeNotesAtEnd(rebuilt).unchecked;
  if (unchecked === expected) return body;
  const base = note ? body.slice(0, -note.length).replace(/ $/, "") : body;
  const notes = [base, expected && uncheckedComparisonNote, method && methodNote];
  return notes.filter(Boolean).join(" ");
}

type Draft = Omit<FindingDraft, "rank">;

function catalogOrder({ citedKeys }: Draft) {
  return catalog.get(citedKeys[0] ?? "")?.order ?? catalog.size;
}

/** An extra watch finding has no question of its own, so its settlement cannot close one. */
export function isExtraWatch({
  kind,
  title,
  citedKeys,
}: Pick<FindingDraft, "kind" | "title" | "citedKeys">) {
  if (kind !== "risk" || citedKeys.length !== 1 || !title.endsWith(extraWatchSuffix)) return false;
  const key = citedKeys[0]!;
  const name = catalog.get(key)?.entry.name;
  return !!name && !isLabEcg(key) && title.startsWith(`${name} `);
}

function isCoreChange({ kind, citedKeys }: Draft) {
  return kind === "change" && core.has(citedKeys[0] ?? "");
}

function monthYear(date: string) {
  return `${months[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;
}

function dayMonthYear(date: string) {
  return `${Number(date.slice(8, 10))} ${monthYear(date)}`;
}

/**
 * Writes the two dates of a change, with the day when both fall in one month.
 *
 * @remarks
 * Reports can come weeks apart, and "Oct 2026, Oct 2026" would not tell the reader which value came first.
 */
function changeDates(from: string, to: string) {
  if (from.slice(0, 7) !== to.slice(0, 7)) return [`in ${monthYear(from)}`, `in ${monthYear(to)}`];
  return [`on ${dayMonthYear(from)}`, `on ${dayMonthYear(to)}`];
}

export const alertHeadlineStart = "Ask your doctor about a line in your ";

/**
 * Tells whether two visits come from different labs, by the first two words of the lab name.
 *
 * @remarks
 * Labs print branch and partner names after the brand, so "LAKEVIEW Lab (Test performed at ...)" and "Lakeview Lab" are one lab.
 */
function differentLabs(a: string | null, b: string | null) {
  const brand = (name: string) =>
    name
      .toLowerCase()
      .match(/[a-z0-9]+/g)
      ?.slice(0, 2)
      .join(" ");
  return a !== null && b !== null && brand(a) !== brand(b);
}

function statusText(status: VisitMarker["status"]) {
  return status ? `${status} status` : "no status";
}

function changeQuestionStart(name: string) {
  return `My ${name} went from `;
}

function changeQuestion(name: string, a: string, b: string) {
  return `${changeQuestionStart(name)}${a} to ${b}. What could explain this change?`;
}

/**
 * Builds a change finding for a marker that moved status, or that got worse while out of the optimal range.
 *
 * @remarks
 * Both values must be in the catalog's canonical unit, so two printed units are compared only after conversion.
 */
function changeFinding(
  before: Picked,
  now: Picked,
  previous: Visit,
  current: Visit,
): Draft | undefined {
  const { entry } = now;
  if (before.value === undefined || now.value === undefined) return undefined;
  const optimal = {
    low: now.row.calibratedLow ?? before.row.calibratedLow,
    high: now.row.calibratedHigh ?? before.row.calibratedHigh,
  };
  const direction = rowTrendDirection(entry, before.value, now.value, now.row, optimal);
  const [was, is] = [before.row.status, now.row.status];
  const moved = was !== null && is !== null && was !== is;
  const outside = [was, is].some((status) => status === "watch" || status === "risk");
  if (!moved && !(direction === "worsening" && outside)) return undefined;
  const severity =
    is ?? (direction === "worsening" ? (was === "risk" ? "risk" : "watch") : "optimal");
  const a = withUnit(before.value, readingUnit(before));
  const b = withUnit(now.value, readingUnit(now));
  const [from, to] = changeDates(previous.date, current.date);
  const unchecked = [before.row, now.row].some(isUncheckedPrintedReading);
  const note = [
    unchecked && uncheckedComparisonNote,
    differentLabs(previous.labName, current.labName) && methodNote,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    kind: "change",
    severity,
    direction,
    title: `${entry.name} ${direction}: ${a} ${from}, ${b} ${to}`,
    citedKeys: [entry.key],
    citedStudyIds: [],
    facts: [
      `${entry.name} (${entry.key}) was ${a} with ${statusText(was)} on ${previous.date}.`,
      `It is ${b} with ${statusText(is)} on ${current.date}.`,
      `Direction: ${direction}.`,
      ...(unchecked
        ? ["One result could not be checked against a range. The change may not be real."]
        : []),
    ],
    ...(note && { note }),
    ...(direction === "worsening" && {
      askDoctor: changeQuestion(entry.name, a, b),
    }),
  };
}

function readingUnit({ entry, row }: Picked) {
  return row.unit && isPrintedSpelling(entry, row.unit) ? row.unit : entry.unit;
}

function toResult(item: Picked): MarkerResult {
  const { entry, row, value } = item;
  return {
    markerKey: entry.key,
    value: value ?? row.value ?? row.valueText ?? "",
    unit: value === undefined ? printedUnit(row.unit) : readingUnit(item),
    status: row.status ?? "unknown",
    calibrated: null,
    deviation: value === undefined || !row.status ? 0 : storedDeviation(row, value),
  };
}

function linkFinding(match: PatternMatch, current: Visit): Draft {
  const studies = current.studies.filter(({ id }) => match.studyIds?.includes(id));
  return {
    kind: "link",
    severity: match.severity,
    title: match.name,
    citedKeys: match.matched.map(({ markerKey }) => markerKey),
    citedStudyIds: studies.map(({ id }) => id),
    facts: [
      ...match.matched.map(({ markerKey, name, value, unit }) => {
        const status = current.markers.find((row) => row.markerKey === markerKey)?.status ?? null;
        return `${name} (${markerKey}) is ${withUnit(value, unit)} with ${statusText(status)}.`;
      }),
      match.whatItSuggests,
      match.whatToDo,
      "MediWise adds the sentence about the scan report itself. Write about the marker values. " +
        "Do not write that the scan shows the finding or that the person has it.",
    ],
    note: match.description,
    ...(match.askDoctor[0] && { askDoctor: match.askDoctor[0] }),
  };
}

function printedUnit(unit: string | null) {
  return unit === "text" ? "" : (unit ?? "");
}

function studyFindings(current: Visit, restoreOnly = false): Draft[] {
  return current.studies.flatMap((study) =>
    study.measurements.flatMap(({ key, value, valueText, unit, status }) => {
      if (status !== "watch" && status !== "risk") return [];
      if (restoreOnly && status === "watch" && !isLabEcg(key)) return [];
      const name = studyNames.get(key) ?? key;
      const printed = withUnit(value ?? valueText ?? "", printedUnit(unit));
      return [
        {
          kind: "study" as const,
          severity: status,
          title: `${name} ${printed} has ${status} status`,
          citedKeys: [],
          citedStudyIds: [study.id],
          facts: [`The ${study.kind} printed ${name} as ${printed}, which has ${status} status.`],
        },
      ];
    }),
  );
}

function alertText(name: string, line: string) {
  return {
    title: `Your ${name} report says: "${line}"`,
    note: "Ask your doctor about this line of the report.",
    fallback: `Your ${name} report prints this line.`,
    askDoctor: `My ${name} report says: "${line}" What does this line mean for me?`,
  };
}

/**
 * Builds a risk finding for each study whose result or impression prints a line the alert table marks.
 *
 * @remarks
 * The engine note and the fallback body point to the doctor on every read, so the alert holds even when Claude fails.
 * An examination form is left out, because its verdict is the doctor's own.
 */
function alertFindings(current: Visit) {
  return current.studies.flatMap((study) => {
    if (study.kind === "examination" || cystGone(study)) return [];
    const texts = [study.result, study.impression];
    const line = alertLine(texts) ?? rangeAlertLine(texts);
    if (!line) return [];
    const name = studyKindNames[study.kind] ?? "test";
    return [
      {
        kind: "study_alert" as const,
        severity: "risk" as const,
        ...alertText(name, line),
        citedKeys: [],
        citedStudyIds: [study.id],
        facts: [
          `The ${name} report prints this line: ${line}`,
          "Say that the report prints this line. Do not explain what it may mean.",
        ],
      },
    ];
  });
}

function namedDates(body: string) {
  const iso = /\b\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/g;
  const printed: string[] = body.match(iso) ?? [];
  const dates =
    /\b(?:([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,(?=\s+(?:19|20)\d{2}\b(?!-\d))|(?:(\d{1,2})(?:st|nd|rd|th)?\s+)?([a-z]{3,9})(?:[.,](?=\s+(?:19|20)\d{2}\b(?!-\d)))?)\s+(\d{4})\b/gi;
  for (const [, firstMonth, after, before, lastMonth, year] of body.matchAll(dates)) {
    const name = firstMonth ?? lastMonth;
    const day = before ?? after;
    const names = name?.length === 3 ? months : monthNames;
    const month = names.findIndex((item) => item.toLowerCase() === name?.toLowerCase()) + 1;
    if (!month) continue;
    const period = `${year}-${String(month).padStart(2, "0")}`;
    printed.push(day ? `${period}-${day.padStart(2, "0")}` : period);
  }
  return printed;
}

function namesStaleDate(
  body: string,
  date: string,
  confirmed?: string,
  study?: Visit["studies"][number],
) {
  const dates = namedDates(body).filter((printed) => !confirmed?.startsWith(printed));
  if (dates.some((printed) => printed > date)) return true;
  if (!study || !dates.length) return false;
  const scanDate = study.performedAt ?? date;
  const printedDates = [...namedDates(study.result ?? ""), ...namedDates(study.impression ?? "")];
  const sources = [date, scanDate, ...printedDates.filter((printed) => printed <= scanDate)];
  return dates.some((printed) => !sources.some((source) => source.startsWith(printed)));
}

type StoredFinding = Pick<FindingDraft, "kind" | "citedStudyIds"> &
  Partial<Pick<FindingDraft, "citedKeys" | "title">> & { body: string };

function markerQuestion(finding: StoredFinding, current: Visit) {
  const { kind, citedKeys, title } = finding;
  if (kind !== "risk" && kind !== "change") return undefined;
  const picked = pickMarkers(current);
  const repeat = repeatReading(finding, picked);
  if (repeat) return repeat.status === "risk" ? riskQuestion(repeat) : undefined;
  const marker = picked.get(citedKeys?.[0] ?? "");
  if (!marker) return undefined;
  if (kind === "risk") return riskFinding(marker).askDoctor;

  const { name } = marker.entry;
  const prefix = `${name} worsening: `;
  if (!title?.startsWith(prefix)) return undefined;
  const values =
    /^(-?\d[^,]*) (?:in|on \d{1,2}) [A-Z][a-z]{2} \d{4}, (-?\d[^,]*) (?:in|on \d{1,2}) [A-Z][a-z]{2} \d{4}$/;
  const [, a, b] = values.exec(title.slice(prefix.length)) ?? [];
  return a && b ? changeQuestion(name, a, b) : undefined;
}

function alertDraft(finding: StoredFinding, current: Visit) {
  return alertFindings(current).find(
    ({ citedStudyIds }) => citedStudyIds[0] === finding.citedStudyIds[0],
  );
}

/**
 * Recheck a stored alert that quotes a resolution.
 *
 * @remarks
 * A qualifier can change the meaning of the quote, so only a complete match permits retirement.
 */
export function reviewStoredAlert(
  finding: Pick<FindingDraft, "kind" | "title" | "citedStudyIds">,
  current?: Visit,
) {
  if (finding.kind !== "study_alert") return undefined;
  const match =
    /^Your (ultrasound|X-ray|CT scan|MRI scan|ECG|pathology|test) report says: "(.*)"$/.exec(
      finding.title,
    );
  if (!match) return undefined;
  const quote = match[2]!;
  if (!resolved.test(quote.replace(/\s+/g, " "))) return undefined;
  const study = current?.studies.find(({ id }) => id === finding.citedStudyIds[0]);
  const name = study ? (studyKindNames[study.kind] ?? "test") : match[1]!;
  const original = alertText(name, quote);
  const fallback = {
    state: "keep" as const,
    title: finding.title,
    body: `${original.fallback} ${original.note}`,
    askDoctor: original.askDoctor,
  };
  if (!current || !study || match[1] !== name || finding.citedStudyIds.length !== 1) {
    return fallback;
  }
  const [draft] = alertFindings({ ...current, studies: [study] });
  if (draft) {
    return {
      state: "replace" as const,
      replacedQuestion: original.askDoctor,
      title: draft.title,
      body: `${draft.fallback} ${draft.note}`,
      askDoctor: draft.askDoctor,
    };
  }
  return clearStudy(study) ? { state: "omit" as const, askDoctor: original.askDoctor } : fallback;
}

export function storedFindingQuestion(finding: StoredFinding, current: Visit) {
  if (finding.kind === "study_alert") return alertDraft(finding, current)?.askDoctor;
  const question = markerQuestion(finding, current);
  if (question || finding.kind !== "change") return question;
  const marker = pickMarkers(current).get(finding.citedKeys?.[0] ?? "");
  return marker?.row.status === "risk" ? riskFinding(marker).askDoctor : undefined;
}

/** A stored body can still refer to a later report that no longer settles the finding. */
export function reopenedAlert(
  finding: StoredFinding,
  current: Visit,
  settlement?: Pick<Settlement, "state" | "date">,
) {
  const { kind, body } = finding;
  const study =
    kind === "study_alert"
      ? current.studies.find(({ id }) => id === finding.citedStudyIds[0])
      : undefined;
  const stale =
    /\bsettl/i.test(body) ||
    namesStaleDate(body, current.date, settlement?.date, study) ||
    (!settlement &&
      (kind === "risk" || kind === "change" || kind === "study_alert") &&
      /\blater (report|scan|test|study)\b|\brepeats it\b/i.test(body));
  if (kind === "study_alert") {
    const draft = alertDraft(finding, current);
    if (!draft) return undefined;
    const text = `${draft.fallback} ${draft.note}`;
    if (!body.endsWith(draft.note)) return { body: text, askDoctor: draft.askDoctor };
    return stale ? { body: text } : undefined;
  }
  if (!stale) return undefined;
  const askDoctor = settlement?.state === "settled" ? undefined : markerQuestion(finding, current);
  const { note } = changeNotesAtEnd(body);
  return {
    ...(askDoctor && { askDoctor }),
    body: note ? `${openFindingFallback} ${note}` : openFindingFallback,
  };
}

/** Names the reports with an alert that no later report settles, in one headline sentence, or returns undefined. */
export function alertHeadline(
  current: Visit,
  findings: Pick<FindingDraft, "kind" | "citedStudyIds" | "settlement">[],
) {
  const alerted = new Set(
    findings.flatMap(({ kind, citedStudyIds, settlement }) =>
      kind === "study_alert" && settlement?.state !== "settled" ? citedStudyIds : [],
    ),
  );
  const names = [
    ...new Set(
      current.studies
        .filter(({ id }) => alerted.has(id))
        .map(({ kind }) => studyKindNames[kind] ?? "test"),
    ),
  ];
  if (names.length === 0) return undefined;
  return `${alertHeadlineStart}${names.join(" and ")} ${names.length === 1 ? "report" : "reports"}.`;
}

/**
 * Adds what a later report says to a finding, so the body and the rank follow the latest result.
 *
 * @remarks
 * The settled view hides the body and question. The stored body keeps change notes for reopening.
 * The engine text names only the date, never a reason.
 */
function withSettlement(draft: Draft, settlement: Settlement | undefined): Draft {
  if (!settlement) return draft;
  const on = dayMonthYear(settlement.date);
  if (settlement.state === "confirmed") {
    return {
      ...draft,
      severity: settlement.severity ?? draft.severity,
      settlement,
      facts: [...draft.facts, `The report of ${on} repeats it. It reads: ${settlement.later}`],
    };
  }
  return {
    ...draft,
    note: draft.kind === "change" ? draft.note : undefined,
    askDoctor: undefined,
    settlement,
    facts: [
      ...draft.facts,
      `The report of ${on} reads: ${settlement.later}`,
      `Write that the report of ${on} settles it. Do not write about it as a current result.`,
    ],
    fallback: `Settled by the report of ${on}.`,
  };
}

const isSettled = ({ settlement }: Draft) => settlement?.state === "settled";

function riskFinding(item: Picked): Draft {
  return readingFinding(item.entry, toResult(item));
}

function readingFinding(
  entry: Marker,
  result: Pick<MarkerResult, "markerKey" | "value" | "unit" | "status">,
): Draft {
  const severity = result.status === "watch" ? "watch" : "risk";
  const printed = withUnit(result.value, result.unit);
  return {
    kind: "risk",
    severity,
    title: `${entry.name} ${printed} has ${severity} status`,
    citedKeys: [entry.key],
    citedStudyIds: [],
    facts: [`${entry.name} (${entry.key}) is ${printed} with ${severity} status on this visit.`],
    ...(severity === "risk" && { askDoctor: riskQuestion(result) }),
  };
}

export function restorePrintedResults<T extends StoredFinding & { title: string }>(
  current: Visit,
  findings: T[],
  doctorQuestions: string[],
) {
  const replacements = new Map<string, string>();
  const questions = new Map<string, string>();
  for (const item of pickMarkers(current).values()) {
    const { entry, row } = item;
    if (row.value !== null || !row.valueText || row.status !== "risk") continue;
    const draft = riskFinding(item);
    replacements.set(entry.key, draft.title);
    const old = riskQuestion({ markerKey: entry.key, value: "", unit: entry.unit });
    if (draft.askDoctor) questions.set(old, draft.askDoctor);
  }
  return {
    findings: findings.map((finding) => {
      const { kind, title, citedKeys, citedStudyIds } = finding;
      const status = /\bnull\b.* has (risk|watch) status$/.exec(title);
      if (!status) return finding;
      if (kind === "risk") {
        const corrected = replacements.get(citedKeys?.[0] ?? "");
        if (corrected) return { ...finding, title: corrected };
      }
      if (kind === "study") {
        const study = current.studies.find(({ id }) => id === citedStudyIds[0]);
        const row = study?.measurements.find(
          ({ key, valueText }) =>
            valueText && title.startsWith(`${studyNames.get(key) ?? key} null `),
        );
        if (row?.valueText) {
          const printed = withUnit(row.valueText, printedUnit(row.unit));
          const name = studyNames.get(row.key) ?? row.key;
          return { ...finding, title: `${name} ${printed} has ${status[1]} status` };
        }
      }
      return finding;
    }),
    doctorQuestions: doctorQuestions.map((text) => questions.get(text) ?? text),
  };
}

type ReportFinding = Pick<
  FindingDraft,
  "kind" | "severity" | "title" | "citedKeys" | "citedStudyIds"
> & { body: string; id?: string };

type AlertSource = Pick<ReportFinding, "kind" | "title" | "citedStudyIds" | "id">;

export function restoreStudyAlerts<T extends AlertSource>(current: Visit, stored: T[]) {
  const obsolete = new Set<string>();
  const replacements = new Map<string, T>();
  const covered = new Set<string>();
  const kept = stored.filter((row) => {
    if (row.kind !== "study_alert") return true;
    const review = reviewStoredAlert(row, current);
    if (!review) {
      for (const id of row.citedStudyIds) covered.add(id);
      return true;
    }
    if (review.state === "keep") return true;
    if (review.state === "replace") {
      obsolete.add(review.replacedQuestion);
      replacements.set(row.citedStudyIds[0]!, row);
    } else {
      obsolete.add(review.askDoctor);
    }
    return false;
  });
  const missing = alertFindings(current).filter(({ title, citedStudyIds }) => {
    const id = citedStudyIds[0]!;
    if (!covered.has(id)) return true;
    if (!replacements.has(id)) return false;
    return !kept.some(
      (row) => row.kind === "study_alert" && row.citedStudyIds.includes(id) && row.title === title,
    );
  });
  return { kept, missing, obsolete, replacements };
}

function findingReadings(current: Visit, later: LaterVisit[], gap: number | null) {
  return mergeEcg(current.markers, current.studies, current.date, ({ key, status }) => {
    if (!later.length || (status !== "risk" && status !== "watch")) return false;
    const finding = { kind: "risk" as const, citedKeys: [key], citedStudyIds: [] };
    const repeat = settleFinding(finding, current, later, gap);
    return repeat?.state === "settled" || (repeat?.severity === "watch" && status === "risk");
  });
}

function repairStored(
  current: Visit,
  existing: ReportFinding[],
  questions: string[],
  later: LaterVisit[],
  gap: number | null,
) {
  const { markers, studies, duplicates } = findingReadings(current, later, gap);
  const repaired = restorePrintedResults(current, existing, questions);
  const alerts = restoreStudyAlerts(current, repaired.findings);
  const picked = pickMarkers({ ...current, markers });
  const keptFindings = alerts.kept.filter((row) => {
    if (row.kind === "risk" && row.severity === "watch") {
      const item = picked.get(row.citedKeys[0] ?? "");
      if (item?.row.status === "risk" && isLabEcg(item.entry.key)) {
        const watch = readingFinding(item.entry, { ...toResult(item), status: "watch" });
        if (row.title === watch.title) return false;
      }
    }
    if (row.kind !== "study" || row.citedStudyIds.length !== 1) return true;
    return !duplicates.some(({ studyId, measurement, lab }) => {
      if (studyId !== row.citedStudyIds[0] || !lab.status) return false;
      if (severityOrder[row.severity] < severityOrder[lab.status]) return false;
      const name = studyNames.get(measurement.key);
      const printed = withUnit(measurement.value, printedUnit(measurement.unit));
      return row.title === `${name} ${printed} has ${row.severity} status`;
    });
  });
  const findings = keptFindings.map((row) => {
    if (row.kind !== "change" && row.kind !== "risk") return row;
    if (repeatReading(row, picked)) return row;
    const stronger = duplicates.find(
      ({ lab }) =>
        row.citedKeys.includes(lab.markerKey) &&
        lab.status &&
        severityOrder[lab.status] < severityOrder[row.severity],
    );
    return stronger?.lab.status ? { ...row, severity: stronger.lab.status } : row;
  });
  const kept = repaired.doctorQuestions.filter((text) => !alerts.obsolete.has(text));
  return {
    visit: { ...current, markers, studies },
    picked,
    findings,
    alerts: alerts.missing,
    replacements: alerts.replacements,
    questions: [...new Set(kept)],
  };
}

export function restoreReportFindings(
  current: Visit,
  existing: ReportFinding[],
  doctorQuestions: string[],
  later: LaterVisit[],
  typicalGap: number | null,
  readings: MarkerResult[] = [],
) {
  const copy = bloodSugarCopy([
    ...current.markers,
    ...repeatReadings(current.markers, existing),
    ...readings,
  ]);
  const questions = doctorQuestions.map(copy.replace);
  const repaired = repairStored(current, existing, questions, later, typicalGap);
  current = repaired.visit;
  existing = repaired.findings;
  const covered = new Set<string>();
  const repeatQuestions: string[] = [];
  for (const row of existing) {
    if (row.kind !== "risk" && row.kind !== "change") continue;
    const repeat = repeatReading(row, repaired.picked);
    if (repeat) {
      if (repeat.status === "risk") repeatQuestions.push(riskQuestion(repeat));
    } else {
      for (const key of row.citedKeys) covered.add(key);
    }
  }
  const missing = [
    ...repaired.alerts,
    ...[...repaired.picked.values()]
      .filter(
        ({ entry, row }) =>
          (row.status === "risk" || (row.status === "watch" && isLabEcg(entry.key))) &&
          !covered.has(entry.key),
      )
      .map(riskFinding),
  ].map((draft) => withSettlement(draft, settleFinding(draft, current, later, typicalGap)));
  for (const draft of studyFindings(current, !readings.length)) {
    const found = repaired.findings.some(
      (row) =>
        row.kind === "study" &&
        row.citedStudyIds.includes(draft.citedStudyIds[0]!) &&
        row.title === draft.title,
    );
    if (!found) missing.push(draft);
  }
  const titles = new Set([...existing, ...missing].map(({ title }) => title));
  for (const result of readings) {
    if (result.status !== "risk" && result.status !== "watch") continue;
    const entry = catalog.get(result.markerKey)?.entry;
    if (!entry) continue;
    const primary = repaired.picked.get(entry.key);
    if (
      primary &&
      toResult(primary).value === result.value &&
      (primary.row.status === "risk" || (covered.has(entry.key) && result.status === "watch"))
    ) {
      continue;
    }
    const draft = readingFinding(entry, result);
    if (titles.has(draft.title)) continue;
    titles.add(draft.title);
    missing.push(draft);
  }
  const findings: ReportFinding[] = [
    ...repaired.findings,
    ...missing.map(({ kind, severity, title, citedKeys, citedStudyIds, fallback, note }) => {
      const id = kind === "study_alert" && repaired.replacements.get(citedStudyIds[0]!)?.id;
      return {
        ...(id && { id }),
        kind,
        severity,
        title,
        citedKeys,
        citedStudyIds,
        body: note ? `${fallback} ${note}` : (fallback ?? openFindingFallback),
      };
    }),
  ];
  return {
    findings: findings.map((finding) => ({ ...finding, body: copy.replace(finding.body) })),
    doctorQuestions: repaired.questions,
    restoredQuestions: [...missing.flatMap(({ askDoctor }) => askDoctor ?? []), ...repeatQuestions],
  };
}

function priority(row: ReportFinding) {
  return row.kind === "study_alert" ? 0 : row.severity === "risk" ? 1 : 2;
}

export function rankReportFindings<T extends ReportFinding>(
  findings: T[],
  questions: string[],
  restored: string[] = [],
) {
  const available = Math.max(0, maxDoctorQuestions - questions.length);
  const extra = [...new Set(restored)].filter((question) => !questions.includes(question));
  return {
    findings: findings.toSorted((a, b) => priority(a) - priority(b)),
    doctorQuestions: [...extra.slice(0, available), ...questions],
  };
}

function extraWatch(item: Picked): Draft {
  const result = toResult(item);
  return {
    ...readingFinding(item.entry, result),
    title: `${item.entry.name} ${withUnit(result.value, result.unit)}${extraWatchSuffix}`,
    fallback: openFindingFallback,
  };
}

function markerWarnings(findings: Draft[]) {
  return new Set(
    findings.flatMap(({ kind, citedKeys }) =>
      kind === "change" || kind === "risk" ? citedKeys : [],
    ),
  );
}

function storedWatch(row: ReportFinding, picked: Map<string, Picked>, covered: Set<string>) {
  if (row.kind !== "risk" || row.severity !== "watch") return;
  if (row.citedKeys.length !== 1 || row.citedStudyIds.length) return;
  const key = row.citedKeys[0]!;
  const item = picked.get(key);
  if (covered.has(key) || item?.row.status !== "watch") return;
  const draft = isExtraWatch(row) ? extraWatch(item) : riskFinding(item);
  return draft.title === row.title ? draft : undefined;
}

export function restoreStoredRepeats(
  current: Visit,
  stored: ReportFinding[],
  built: ReturnType<typeof buildFindings>,
) {
  const picked = pickMarkers(current);
  const findings = [...built.findings];
  const titles = new Set(findings.map(({ title }) => title));
  const questions = new Set(built.doctorQuestions);
  const covered = markerWarnings(built.findings);
  for (const row of stored) {
    if (row.kind === "study_alert") {
      const alert = reviewStoredAlert(row, current);
      if (alert?.state !== "keep") continue;
      findings.push({
        kind: "study_alert",
        severity: "risk",
        title: alert.title,
        fallback: alert.body,
        askDoctor: alert.askDoctor,
        facts: [],
        citedKeys: [],
        citedStudyIds: row.citedStudyIds,
        rank: findings.length,
      });
      questions.add(alert.askDoctor);
      continue;
    }
    if (titles.has(row.title)) continue;
    const repeat = repeatReading(row, picked);
    const draft = repeat
      ? readingFinding(repeat.entry, {
          ...repeat,
          status: row.severity === "risk" ? "risk" : repeat.status,
        })
      : storedWatch(row, picked, covered);
    if (!draft || titles.has(draft.title)) continue;
    titles.add(draft.title);
    findings.push({ ...draft, rank: findings.length });
    if (draft.askDoctor) questions.add(draft.askDoctor);
  }
  return { ...built, findings, doctorQuestions: [...questions] };
}

export function restoreMissingRisks(
  current: Visit,
  previous: Pick<FindingDraft, "kind" | "citedKeys">[],
  rebuilt: ReturnType<typeof buildFindings>,
  dropped?: { keys: ReadonlySet<string>; questions: string[] },
) {
  const missing = new Set(
    previous.flatMap(({ kind, citedKeys }) =>
      kind === "change" || kind === "risk" ? citedKeys : [],
    ),
  );
  const covered = new Set(
    rebuilt.findings.flatMap((row) =>
      isSettled(row) || (row.kind !== "link" && row.askDoctor) ? row.citedKeys : [],
    ),
  );
  for (const key of covered) missing.delete(key);
  if (dropped?.questions.length) {
    for (const key of dropped.keys) {
      if (covered.has(key)) continue;
      const name = catalog.get(key)?.entry.name;
      if (name && dropped.questions.some((q) => q.startsWith(changeQuestionStart(name)))) {
        missing.add(key);
      }
    }
  }
  if (!missing.size) return rebuilt;
  const picked = pickMarkers(current);
  const risks = [...missing].flatMap((key) => {
    const item = picked.get(key);
    return item?.row.status === "risk" ? [riskFinding(item)] : [];
  });
  const questions = risks.flatMap(({ askDoctor }) => askDoctor ?? []);
  const changes = new Set(
    rebuilt.findings.flatMap(({ kind, citedKeys }) => (kind === "change" ? citedKeys : [])),
  );
  return {
    ...rebuilt,
    findings: [
      ...rebuilt.findings,
      ...risks
        .filter((risk) => !changes.has(risk.citedKeys[0]!))
        .map((risk, index) => ({ ...risk, rank: rebuilt.findings.length + index })),
    ],
    doctorQuestions: [...new Set([...questions, ...rebuilt.doctorQuestions])].slice(
      0,
      Math.max(maxDoctorQuestions, questions.length),
    ),
  };
}

function goodNews(optimal: Picked[]): Draft[] {
  if (optimal.length < minGoodNews) return [];
  return [
    {
      kind: "good_news",
      severity: "optimal",
      title: `${optimal.length} core markers are optimal`,
      citedKeys: optimal.map(({ entry }) => entry.key),
      citedStudyIds: [],
      facts: optimal.map((item) => {
        const { value, unit } = toResult(item);
        return `${item.entry.name} (${item.entry.key}) is ${withUnit(value, unit)} with optimal status.`;
      }),
    },
  ];
}

/**
 * Finds the last earlier value of each marker, with the visit it comes from.
 *
 * @remarks
 * Reports come at any cadence and a narrow report measures few markers, so each marker looks back to its own last value.
 */
function lastValues(earlier: Visit[]) {
  const found = new Map<string, { item: Picked; visit: Visit; skippedUnchecked: boolean }>();
  const unchecked = new Set<string>();
  for (const visit of earlier) {
    for (const [key, item] of pickMarkers(visit)) {
      if (found.has(key)) continue;
      if (item.value !== undefined) {
        found.set(key, { item, visit, skippedUnchecked: unchecked.has(key) });
      } else if (isPrintedSpelling(item.entry, item.row.unit) && !assessed(item.row)) {
        unchecked.add(key);
      }
    }
  }
  return found;
}

/** Check the old settlement order for ranking only. A withheld calculation cannot settle a warning. */
function rankingRepeats(later: LaterVisit[]) {
  const withheld = (row: VisitMarker) => row.derived && isFlaggedOptimal(row);
  if (!later.some(({ markers }) => markers.some(withheld))) return [];
  return later.map((visit) => ({
    ...visit,
    markers: visit.markers.map((row) =>
      withheld(row) ? { ...row, status: "optimal" as const } : row,
    ),
  }));
}

/**
 * Picks the findings of one visit, with earlier visits for changes, the questions for the doctor and an alert headline.
 *
 * @remarks
 * Pure: the same visits give the same findings, titles and cited keys. Claude writes only the body of each finding.
 * `earlier` is newest first, and each change compares a marker with its last value in it.
 * A scan link cannot replace a watch warning after a withheld result.
 * Core changes and warnings kept open by withheld readings can exceed the limit.
 * A finding that a later report settles goes last and outside the 12, with no question and no headline.
 */
export function buildFindings(
  current: Visit,
  earlier: Visit[],
  patterns: PatternMatch[],
  later: LaterVisit[] = [],
  typicalGap: number | null = null,
) {
  const copy = bloodSugarCopy(current.markers, patterns);
  const { markers, studies } = findingReadings(current, later, typicalGap);
  current = { ...current, markers, studies };
  const now = pickMarkers(current);
  const before = lastValues(earlier);
  const links = runLinks(
    { markers: [...now.values()].map(toResult), derived: [] },
    current.studies,
  ).map((match) => linkFinding(match, current));
  const changes = [...now.values()].flatMap((item) => {
    const last = before.get(item.entry.key);
    const found = last && changeFinding(last.item, item, last.visit, current);
    if (last?.skippedUnchecked && found?.direction === "improving") return [];
    return found ? [found] : [];
  });
  const cited = new Set([...links, ...changes].flatMap(({ citedKeys }) => citedKeys));
  const free = [...now.values()].filter(({ entry }) => !cited.has(entry.key));
  const drafts = [
    ...alertFindings(current),
    ...links,
    ...changes,
    ...free
      .filter(
        ({ entry, row }) =>
          (row.status === "risk" && (countsInScore(entry) || entry.category === "studies")) ||
          (row.status === "watch" && isLabEcg(entry.key)),
      )
      .map(riskFinding),
    ...studyFindings(current),
    ...goodNews(free.filter(({ entry, row }) => core.has(entry.key) && row.status === "optimal")),
  ].map((draft) => withSettlement(draft, settleFinding(draft, current, later, typicalGap)));
  const covered = markerWarnings(drafts);
  for (const item of now.values()) {
    if (item.row.status !== "watch" || covered.has(item.entry.key)) continue;
    const last = before.get(item.entry.key);
    if (!last || !isFlaggedOptimal(last.item.row)) continue;
    const draft = extraWatch(item);
    drafts.push(withSettlement(draft, settleFinding(draft, current, later, typicalGap)));
  }
  const repeats = rankingRepeats(later);
  const additionalQuestions = new Set<string>();
  let counted = 0;
  const findings = drafts
    .toSorted(
      (a, b) =>
        Number(isSettled(a)) - Number(isSettled(b)) ||
        severityOrder[a.severity] - severityOrder[b.severity] ||
        kindOrder[a.kind] - kindOrder[b.kind] ||
        Number(b.direction === "worsening") - Number(a.direction === "worsening") ||
        Number(core.has(b.citedKeys[0] ?? "")) - Number(core.has(a.citedKeys[0] ?? "")) ||
        catalogOrder(a) - catalogOrder(b),
    )
    .filter((draft) => {
      if (isExtraWatch(draft)) return true;
      if (
        repeats.length &&
        !isSettled(draft) &&
        (draft.kind === "change" || draft.kind === "risk") &&
        settleFinding(draft, current, repeats, typicalGap)?.state === "settled"
      ) {
        if (draft.askDoctor) additionalQuestions.add(draft.askDoctor);
        return true;
      }
      counted++;
      return counted <= maxFindings || isCoreChange(draft) || isSettled(draft);
    })
    .map((draft, rank): FindingDraft => ({ ...draft, rank }));
  const questions = new Set([
    ...findings.flatMap(({ askDoctor }) =>
      askDoctor && !additionalQuestions.has(askDoctor) ? [askDoctor] : [],
    ),
    ...patterns.flatMap(({ askDoctor }) => askDoctor.map(copy.replace)),
  ]);
  const settled = findings.flatMap((finding) =>
    finding.settlement?.state === "settled" && !isExtraWatch(finding) ? [finding.settlement] : [],
  );
  const open = new Set(openQuestions([...questions], settled));
  for (const question of openQuestions([...additionalQuestions], settled)) open.add(question);
  return {
    findings,
    doctorQuestions: [...open].slice(0, maxDoctorQuestions),
    headline: alertHeadline(current, findings),
  };
}
