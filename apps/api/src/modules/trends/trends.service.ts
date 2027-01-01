import {
  categories,
  categoryLabel,
  dayConflict,
  dayTextConflict,
  daysBetween,
  derived,
  fitsSeries,
  isFlaggedOptimal,
  isUncheckedPrintedReading,
  isWhiteCell,
  type Marker,
  markers,
  readingsByDay,
  repeatsMarker,
  rowTrendDirection,
  sameScale,
  studyMarkers,
  studyReadingsByDay,
  type TextLocale,
  toCanonical,
  trendConflictSuggestion,
  trendSuggestion,
  typicalGapDays,
} from "@mediwise/engine";
import { AppError } from "../../common/errors.js";
import { listAttention } from "../dashboard/index.js";
import { listLinkedPairs } from "../links/index.js";
import { getOwnedProfile } from "../profiles/index.js";
import { preference, reportChecks, toRange } from "../reports/index.js";
import { outsidePrintedRange, strictUnit } from "../studies/index.js";
import type { CompareQuery } from "./trends.schemas.js";
import * as repo from "./trends.repo.js";

type StoredReport = Awaited<ReturnType<typeof repo.listDoneReports>>[number];
type StoredRow = Awaited<ReturnType<typeof repo.listMarkerRows>>[number];
type ReplacedRows = Map<StoredRow, StoredRow>;
type Status = NonNullable<StoredRow["status"]> | "unknown";

const catalog = new Map(
  [...markers, ...derived, ...studyMarkers].map((entry, order) => [entry.key, { entry, order }]),
);
const statusRank: Record<Status, number> = { optimal: 0, watch: 1, risk: 2, unknown: -1 };

const byCatalogOrder = (a: string, b: string) =>
  (catalog.get(a)?.order ?? 0) - (catalog.get(b)?.order ?? 0);

function pickRows(rows: StoredRow[]) {
  const picked = new Map<string, Map<string, StoredRow>>();
  for (const row of rows) {
    if (!row.markerKey || !catalog.has(row.markerKey)) continue;
    const report = picked.get(row.reportId) ?? new Map<string, StoredRow>();
    picked.set(row.reportId, report);
    const kept = report.get(row.markerKey);
    if (!kept || preference(row) < preference(kept)) report.set(row.markerKey, row);
  }
  return picked;
}

function pickStudyRows(rows: StoredRow[], replaced: ReplacedRows) {
  const picked = pickRows(rows);
  const warnings = new Set<StoredRow>();
  const alternatives = new Map<StoredRow, StoredRow>();
  for (const row of rows) {
    if (row.source !== "study" || !row.markerKey) continue;
    const entry = catalog.get(row.markerKey)?.entry;
    if (entry?.category !== "studies") continue;
    const primary = picked.get(row.reportId)?.get(row.markerKey);
    if (primary?.source !== "study" || primary.status !== "optimal" || primary.value === null)
      continue;
    if (row.status === "watch" || row.status === "risk") warnings.add(primary);
    if (row.status !== null || row.value === null || row.printedRange == null) continue;
    if (
      row.unit !== primary.unit &&
      (!row.unit || !primary.unit || strictUnit(row.unit) !== strictUnit(primary.unit))
    )
      continue;
    if (!outsidePrintedRange({ ...row, key: row.markerKey })) continue;
    const current = alternatives.get(primary);
    const sign = entry.direction === "low_is_bad" ? -1 : 1;
    const order = current ? (row.value - current.value!) * sign : 1;
    if (
      order > 0 ||
      (order === 0 && JSON.stringify(row.labName) < JSON.stringify(current!.labName))
    )
      alternatives.set(primary, row);
  }
  for (const [primary, row] of alternatives) {
    if (warnings.has(primary)) continue;
    const selected = { ...row, unit: primary.unit };
    picked.get(row.reportId)!.set(row.markerKey!, selected);
    replaced.set(selected, primary);
  }
  return picked;
}

/** Four decimals remove float noise while preserving changes such as 41.1 to 47.3 even for integer displays. */
export function computeChange(previous: number, latest: number) {
  const delta = latest - previous;
  return {
    absolute: Number(delta.toFixed(4)),
    percent: previous === 0 ? null : Number(((delta / Math.abs(previous)) * 100).toFixed(1)),
  };
}

/** Missing engine statuses cannot be ranked and count as unchanged. */
export function verdictChange(
  a: Status | null,
  b: Status | null,
  reading?: {
    markerKey: string;
    unit: string | null;
    from: number;
    to: number;
    calibratedLow: number | null;
    calibratedHigh: number | null;
  },
): "improved" | "worsened" | "same" | "new" | "gone" {
  if (a === null) return "new";
  if (b === null) return "gone";
  if (a === "unknown" || b === "unknown") return "same";
  if (reading) {
    const entry = catalog.get(reading.markerKey)?.entry;
    if (
      entry &&
      rowTrendDirection(entry, reading.from, reading.to, { ...reading, status: b }) === "worsening"
    )
      return "worsened";
  }
  if (a === b) return "same";
  return statusRank[b] < statusRank[a] ? "improved" : "worsened";
}

function statusOf(row: StoredRow): Status {
  return row.status ?? "unknown";
}

function textRank(row: StoredRow) {
  return isFlaggedOptimal(row) ? 0.5 : statusRank[statusOf(row)];
}

/** The engine converts only toward catalog units, so return null for incompatible comparisons. */
function valueInUnit(
  entry: Marker,
  row: StoredRow,
  unit: string | null,
  target: StoredRow | undefined,
) {
  if (row.value === null) return row.valueText;
  if (row.unit === unit || (target && fitsSeries(entry, row, target))) return row.value;
  return unit === entry.unit
    ? (toCanonical(entry, row.value, row.unit ?? undefined) ?? null)
    : null;
}

function readingDirection(
  entry: Marker,
  from: number,
  to: number,
  row: StoredRow,
  history?: { baseline: StoredRow; skipped: StoredRow[] },
) {
  const move = (low: number | null, high: number | null) =>
    rowTrendDirection(entry, from, to, row, { low, high }, history);
  const calibrated = move(row.calibratedLow ?? null, row.calibratedHigh ?? null);
  if (!isWhiteCell(entry.key) || row.status !== null) return calibrated;
  const unbounded = move(null, null);
  return calibrated === "worsening" || unbounded === "worsening" ? "worsening" : "stable";
}

/** Normalises a printed lab name, so case and spacing alone never read as another lab. */
function labKey(name: string | null) {
  return name?.trim().toLowerCase().replace(/\s+/g, " ") || null;
}

/** Unnamed labs neither signal change nor reset the last known comparison. */
function labChanges(labNames: (string | null)[]) {
  let last: string | null = null;
  return labNames.map((name) => {
    const key = labKey(name);
    const changed = last !== null && key !== null && key !== last;
    last = key ?? last;
    return changed;
  });
}

export function visitDate(report: Pick<StoredReport, "collectedAt" | "createdAt">) {
  return report.collectedAt ?? report.createdAt.toISOString().slice(0, 10);
}

function sameReportStudies(a: StoredRow, b: StoredRow) {
  return a.source === "study" && b.source === "study" && a.reportId === b.reportId;
}

function conflictReadings(
  participants: ReturnType<typeof dayConflict<StoredRow>>,
  display?: StoredRow,
) {
  const readingKey = ({ reportId, value, unit, status, labName }: StoredRow) =>
    JSON.stringify([reportId, value, unit, status, labKey(labName)]);
  const seen = new Set(display ? [readingKey(display)] : []);
  return participants.flatMap(({ row, value, status }) => {
    const key = readingKey(row);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ reportId: row.reportId, value, unit: row.unit, status, labName: row.labName }];
  });
}

function conflictEvidence(entry: Marker, primary: StoredRow, days: StoredRow[][]) {
  const conflicts = days.map((day) => dayConflict(entry, day));
  const participants = conflicts.flat();
  if (!participants.length) return undefined;

  const candidates = conflicts.find((set) => set.some(({ row }) => row === primary)) ?? [];
  const baseline = candidates.find(({ row }) => row === primary);
  const preferred =
    baseline &&
    candidates.reduce((kept, candidate) => {
      const { row, status } = candidate;
      return sameReportStudies(row, primary) &&
        preference(row) === preference(primary) &&
        fitsSeries(entry, row, primary) &&
        statusRank[status] > statusRank[kept.status]
        ? candidate
        : kept;
    }, baseline);
  const display = preferred?.row ?? primary;

  const selected = preferred && preferred !== baseline ? preferred : undefined;
  return {
    conflict: {
      unit: primary.unit,
      readings: conflictReadings(participants, display),
      ...(selected && {
        primary: {
          reportId: selected.row.reportId,
          value: selected.value,
          unit: selected.row.unit,
          status: selected.status,
          labName: selected.row.labName,
        },
      }),
    },
    displayLabName: display.labName,
  };
}

/**
 * Plot the newest value per collection day and keep alternatives for tooltips.
 *
 * @remarks
 * Use the latest reading to avoid mixing scales. Connect adjacent points only for linked reports or marker
 * repeats.
 */
function toSeries(
  entry: Marker,
  ordered: StoredReport[],
  picked: Map<string, Map<string, StoredRow>>,
  pairs: Set<string>,
  readings?: Map<string, StoredRow[]>,
  presentation?: {
    replaced: ReplacedRows;
    studyDays?: ReturnType<typeof studyReadingsByDay<StoredRow>>;
  },
) {
  const { replaced, studyDays } = presentation ?? {};
  const original = (row: StoredRow) => replaced?.get(row) ?? row;
  const typicalGap = typicalGapDays(ordered.map(visitDate));
  type Found = { report: StoredReport; row: StoredRow; value: number };
  const byDate = new Map<string, Found[]>();
  const texts = new Map<string, { report: StoredReport; row: StoredRow; value: string }>();
  for (const report of ordered) {
    const row = picked.get(report.id)?.get(entry.key);
    if (!row) continue;
    const date = visitDate(report);
    if (row.value === null) {
      if (!entry.textRules || !row.valueText) continue;
      const prior = texts.get(date);
      if (!prior || textRank(row) >= textRank(prior.row)) {
        texts.set(date, { report, row, value: row.valueText });
      }
      continue;
    }
    byDate.set(date, [...(byDate.get(date) ?? []), { report, row, value: row.value }]);
  }
  const groups = [...byDate.values()];
  const latest = groups.at(-1)?.at(-1)?.row;
  const latestOriginal = latest && original(latest);
  const days = groups.flatMap((found, index) => {
    const inUnit = found.filter(
      ({ row }) => latestOriginal && fitsSeries(entry, original(row), latestOriginal),
    );
    const kept = inUnit.at(-1);
    if (!kept) return [];
    const laterUploads = found.slice(found.indexOf(kept) + 1);
    const key = `${entry.key}:${visitDate(kept.report)}`;
    const day = readings?.get(key) ?? [];
    const studies = studyDays?.get(key)?.values() ?? [];
    const evidence = readings && conflictEvidence(entry, kept.row, [day, ...studies]);
    return [{ ...kept, index, laterUploads, evidence, sameDay: inUnit.slice(0, -1) }];
  });
  const last = days.at(-1);
  const previous = days.at(-2);
  const change = last && previous ? computeChange(previous.value, last.value) : null;
  const labNames = days.map(({ row }) => row.labName);
  const labChange = labChanges(labNames);
  const labCount = new Set(labNames.map(labKey).filter(Boolean)).size;
  const displayedLabNames =
    readings && days.map(({ row, evidence }) => (evidence ? evidence.displayLabName : row.labName));
  const displayedLabChange = displayedLabNames && labChanges(displayedLabNames);
  const displayLabCount = displayedLabNames
    ? new Set(displayedLabNames.map(labKey).filter(Boolean)).size
    : labCount;
  const mixedLabEvidence =
    displayedLabNames &&
    displayLabCount < 2 &&
    new Set(
      [
        ...displayedLabNames,
        ...days.flatMap(({ evidence }) =>
          (evidence?.conflict.readings ?? []).map(({ labName }) => labName),
        ),
      ]
        .map(labKey)
        .filter(Boolean),
    ).size > 1;
  const joined = days.map(({ report, row }, index) => {
    const next = days[index + 1]?.report;
    return (
      next !== undefined &&
      (pairs.has(`${report.id}:${next.id}`) ||
        repeatsMarker(
          daysBetween(visitDate(report), visitDate(next)),
          original(row).status,
          typicalGap,
        ))
    );
  });
  const optimal = { low: last?.row.calibratedLow ?? null, high: last?.row.calibratedHigh ?? null };
  const direction = () => {
    if (!last || !previous) return "stable" as const;
    const skipped = [
      ...previous.laterUploads,
      ...groups.slice(previous.index + 1, last.index).flat(),
    ].map(({ row }) => original(row));
    const move = readingDirection(entry, previous.value, last.value, last.row, {
      baseline: previous.row,
      skipped,
    });
    if (move === "worsening") return move;
    const baseline = original(previous.row);
    const current = original(last.row);
    if (baseline !== previous.row || current !== last.row) {
      if (
        readingDirection(entry, baseline.value!, current.value!, current, {
          baseline,
          skipped,
        }) === "worsening"
      )
        return "worsening" as const;
    }
    if (
      move === "improving" &&
      [previous.row, last.row].some(
        (row) =>
          replaced?.has(row) ||
          (entry.category === "studies" && row.status === null) ||
          isFlaggedOptimal(row),
      )
    ) {
      return "stable" as const;
    }
    return move;
  };
  return {
    markerKey: entry.key,
    name: entry.name,
    shortName: entry.shortName ?? null,
    category: entry.category,
    unit: latest?.unit ?? null,
    precision: entry.precision,
    ...(texts.size > 0 && {
      textPoints: [...texts].map(([date, { report, row, value }]) => ({
        reportId: report.id,
        date,
        value,
        status: statusOf(row),
        flagged: isFlaggedOptimal(row),
      })),
    }),
    points: days.map(({ report, row, value, sameDay, evidence }, index) => ({
      reportId: report.id,
      labName: row.labName,
      labChange: labChange[index] ?? false,
      labRange: toRange(row.labRangeLow, row.labRangeHigh),
      calibratedRange: row.status ? toRange(row.calibratedLow, row.calibratedHigh) : null,
      ...(isFlaggedOptimal(row) && { flagged: true }),
      collectedAt: report.collectedAt,
      createdAt: report.createdAt,
      value,
      status: statusOf(row),
      ...(evidence && { conflict: evidence.conflict }),
      ...(displayedLabNames &&
        (displayedLabNames[index] !== row.labName ||
          displayedLabChange?.[index] !== labChange[index]) && {
          displayLab: {
            name: displayedLabNames[index] ?? null,
            change: displayedLabChange?.[index] ?? false,
          },
        }),
      sameDay: sameDay.map((other) => ({
        reportId: other.report.id,
        labName: other.row.labName,
        collectedAt: other.report.collectedAt,
        createdAt: other.report.createdAt,
        value: other.value,
        status: statusOf(other.row),
      })),
      linked: joined[index] === true || joined[index - 1] === true,
      episode: report.episodeName ?? null,
    })),
    labCount,
    ...(displayLabCount !== labCount && { displayLabCount }),
    ...(mixedLabEvidence && { mixedLabEvidence: true as const }),
    latestStatus: last ? statusOf(last.row) : "unknown",
    change,
    ...(presentation &&
      last &&
      previous &&
      (isUncheckedPrintedReading(original(previous.row)) ||
        isUncheckedPrintedReading(original(last.row))) && { comparisonUnchecked: true as const }),
    direction: direction(),
    ...(last?.evidence && { conflicting: true as const }),
    ...(previous?.evidence && { conflictDirection: null }),
    calibratedRange: last?.row.status ? toRange(optimal.low, optimal.high) : null,
  };
}

type SeriesMode = boolean | "studies";

export async function loadSeries(userId: string, profileId: string, includeConflicts: SeriesMode) {
  await getOwnedProfile(userId, profileId);
  const [ordered, rows, pairs] = await Promise.all([
    repo.listDoneReports(userId, profileId),
    repo.listMarkerRows(userId, profileId),
    listLinkedPairs(profileId),
  ]);
  const replaced: ReplacedRows = new Map();
  const picked = includeConflicts === "studies" ? pickStudyRows(rows, replaced) : pickRows(rows);
  const uncheckedReadings = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!row.markerKey || !isUncheckedPrintedReading(row)) continue;
    const reportIds = uncheckedReadings.get(row.markerKey) ?? new Set<string>();
    reportIds.add(row.reportId);
    uncheckedReadings.set(row.markerKey, reportIds);
  }
  const linked = new Set(pairs);
  const dates = includeConflicts
    ? new Map(ordered.map((report) => [report.id, visitDate(report)]))
    : undefined;
  const readings = dates && readingsByDay(dates, rows);
  const studyDays = dates && studyReadingsByDay(dates, rows);
  const presentation = includeConflicts === "studies" ? { replaced, studyDays } : undefined;
  const keys = new Set([...picked.values()].flatMap((report) => [...report.keys()]));
  const series = [...keys].sort(byCatalogOrder).flatMap((key) => {
    const entry = catalog.get(key)?.entry;
    return entry ? [toSeries(entry, ordered, picked, linked, readings, presentation)] : [];
  });
  return { reports: ordered, series, readings, studyDays, uncheckedReadings };
}

export async function listSeries(userId: string, profileId: string) {
  const { reports, series, uncheckedReadings } = await loadSeries(userId, profileId, false);
  return { reports, series, uncheckedReadings };
}

type Series = ReturnType<typeof toSeries>;

export function hasTrendPoints({ points }: Pick<Series, "points">) {
  return points.length > 0;
}

type TextHistory = {
  latest: string;
  latestNumeric?: { date: string; day: StoredRow[] };
  conflicts: NonNullable<ReturnType<typeof watchConflict>>[];
};

function textHistory(days?: Map<string, StoredRow[]>) {
  const histories = new Map<string, TextHistory>();
  if (!days) return histories;
  for (const [key, day] of days) {
    const markerKey = day[0]?.markerKey;
    const hasNumber = day.some(({ value }) => Number.isFinite(value));
    const hasText = day.some(({ value, valueText }) => value === null && valueText?.trim());
    if (!markerKey || (!hasNumber && !hasText)) continue;
    const date = key.slice(markerKey.length + 1);
    const history: TextHistory = histories.get(markerKey) ?? { latest: date, conflicts: [] };
    if (date > history.latest) history.latest = date;
    if (hasNumber && (!history.latestNumeric || date > history.latestNumeric.date))
      history.latestNumeric = { date, day };
    if (day.length > 1 && hasText) {
      const conflict = watchConflict(days, markerKey, date);
      if (conflict?.textReadings) history.conflicts.push(conflict);
    }
    histories.set(markerKey, history);
  }
  return histories;
}

function disputedReading(day: StoredRow[]) {
  return day
    .flatMap((row) => {
      const { value } = row;
      return value !== null && Number.isFinite(value) ? [{ ...row, value }] : [];
    })
    .sort(
      (a, b) =>
        statusRank[statusOf(b)] - statusRank[statusOf(a)] ||
        a.value - b.value ||
        (b.calibratedLow ?? -Infinity) - (a.calibratedLow ?? -Infinity) ||
        (a.calibratedHigh ?? Infinity) - (b.calibratedHigh ?? Infinity),
    )[0];
}

function withSuggestion(series: Series, locale: TextLocale, history?: TextHistory) {
  const last = series.points.at(-1);
  const lastDate = last && visitDate(last);
  const prior = series.points.at(-2);
  const priorDate = prior && visitDate(prior);
  const textConflicts = history?.conflicts.length
    ? history.conflicts.toSorted((a, b) => a.date.localeCompare(b.date))
    : undefined;
  const latest = textConflicts?.some(({ date }) => date === history?.latest);
  const latestNumeric = history?.latestNumeric;
  const disputedValue =
    textConflicts?.some(({ date }) => date === lastDate || date === latestNumeric?.date) ?? false;
  const earlier =
    (!latest && disputedValue) || textConflicts?.some(({ date }) => date === priorDate);
  const disputed = latest || earlier;
  const conflicting = latest || series.conflicting;
  const direction = disputed && series.direction === "improving" ? "stable" : series.direction;
  const input = last && {
    markerKey: series.markerKey,
    value: last.value,
    status: series.latestStatus,
    direction,
    optimalLow: series.calibratedRange?.low ?? null,
    optimalHigh: series.calibratedRange?.high ?? null,
    disputedValue,
  };
  const reassuring = disputed && input?.status === "optimal" && direction !== "worsening";
  const suggestion = input && !reassuring ? trendSuggestion(input, locale) : null;
  const conflictDate =
    latest && history && lastDate && history.latest > lastDate ? "later" : conflicting === true;
  const fallback = !last && disputedValue && latestNumeric && disputedReading(latestNumeric.day);
  const conflictInput =
    input ||
    (fallback && {
      markerKey: series.markerKey,
      value: fallback.value,
      status: statusOf(fallback),
      direction,
      optimalLow: fallback.calibratedLow,
      optimalHigh: fallback.calibratedHigh,
      disputedValue,
    });
  const conflictSuggestion =
    conflictInput && (conflicting || earlier || series.conflictDirection === null)
      ? trendConflictSuggestion(conflictInput, locale, conflictDate)
      : undefined;
  const points = series.points.map((point) => {
    if (!point.flagged) return point;
    const visible = { ...point };
    delete visible.flagged;
    return visible;
  });
  const visible = {
    ...series,
    points,
    direction,
    suggestion,
    ...(latest && { conflicting: true as const }),
    ...(earlier && { conflictDirection: null }),
    ...(textConflicts && { textConflicts }),
    ...(conflictSuggestion && { conflictSuggestion }),
  };
  delete visible.textPoints;
  return visible;
}

export function watchConflict(
  days: Map<string, StoredRow[]>,
  markerKey: string,
  date: string,
  includeTextConflicts = true,
  studyGroups: Iterable<StoredRow[]> = [],
) {
  const day = days.get(`${markerKey}:${date}`) ?? [];
  const entry = catalog.get(markerKey)?.entry;
  if (!entry) return undefined;
  const mixed = includeTextConflicts ? dayTextConflict(day) : [];
  const numeric = mixed.flatMap(({ row, value, status }) =>
    value === null ? [] : [{ row, value, status }],
  );
  const seen = new Set<string>();
  const textReadings = mixed.flatMap(({ row: { reportId, labName }, valueText, status }) => {
    if (valueText === null) return [];
    const key = JSON.stringify([reportId, valueText, status, labKey(labName)]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ reportId, valueText, status, labName }];
  });
  const readings = [
    ...conflictReadings([...dayConflict(entry, day), ...numeric]),
    ...Array.from(studyGroups).flatMap((group) => conflictReadings(dayConflict(entry, group))),
  ];
  if (readings.length || textReadings.length)
    return { date, readings, ...(textReadings.length > 0 && { textReadings }) };
}

/** Home attention can include a single at-risk result even when no trend exists. */
export async function listTrends(userId: string, profileId: string, locale: TextLocale = "en") {
  const [{ reports, series: all, readings }, attention] = await Promise.all([
    loadSeries(userId, profileId, "studies"),
    listAttention(userId, profileId, false),
  ]);
  const histories = textHistory(readings);
  const presented = all.flatMap((item) => {
    const history = histories.get(item.markerKey);
    if (item.points.length < 2 && !item.conflicting && !history?.conflicts.length) return [];
    return [{ item: withSuggestion(item, locale, history), numericConflict: item.conflicting }];
  });
  const series = presented.flatMap(({ item }) => (item.points.length >= 2 ? [item] : []));
  const conflicts = presented.flatMap(({ item }) => (item.conflicting ? [item] : []));
  const conflictMarkers = presented.flatMap(({ item, numericConflict }) =>
    item.points.length < 2 && numericConflict ? [item] : [],
  );
  const textConflictMarkers = presented.flatMap(({ item, numericConflict }) =>
    item.points.length < 2 && !numericConflict ? [item] : [],
  );
  const watch = attention.flatMap((item) => {
    if (item.kind !== "marker") return [];
    const { markerKey, date, previous } = item;
    const current = readings && watchConflict(readings, markerKey, date);
    const earlier = readings && previous && watchConflict(readings, markerKey, previous.date);
    const disputed = current?.textReadings || earlier?.textReadings;
    const direction = disputed && item.direction === "improving" ? "stable" : item.direction;
    return [
      {
        item: { ...item, direction },
        conflict: (current || earlier) && {
          markerKey,
          ...(current && { current }),
          ...(earlier && { previous: earlier }),
        },
      },
    ];
  });
  const attentionConflicts = watch.flatMap(({ conflict }) => (conflict ? [conflict] : []));
  const attentionConflictKeys = attentionConflicts.map(({ markerKey }) => markerKey);
  const present = new Set(series.map((item) => item.category));
  const extra = new Set(
    [...conflictMarkers, ...textConflictMarkers]
      .map((item) => item.category)
      .filter((key) => !present.has(key)),
  );
  const labels = (keys: Set<string>) =>
    categories
      .filter(({ key }) => keys.has(key))
      .map(({ key }) => ({ key, label: categoryLabel(key, locale) }));
  return {
    reportCount: reports.length,
    ...reportChecks(reports),
    categories: labels(present),
    markers: series,
    ...(extra.size > 0 && { conflictCategories: labels(extra) }),
    ...(conflictMarkers.length > 0 && { conflictMarkers }),
    ...(textConflictMarkers.length > 0 && { textConflictMarkers }),
    ...(conflicts.length > 0 && {
      latestConflictKeys: conflicts.map(({ markerKey }) => markerKey),
    }),
    ...(attentionConflictKeys.length > 0 && { attentionConflictKeys }),
    ...(attentionConflicts.length > 0 && { attentionConflicts }),
    attention: watch.map(({ item }) => item),
  };
}

export async function getTrend(
  userId: string,
  profileId: string,
  markerKey: string,
  locale: TextLocale = "en",
  includeTextConflicts = false,
) {
  const known = catalog.get(markerKey);
  const notFound = new AppError(404, "This profile has no value for this marker");
  if (!known) throw notFound;
  await getOwnedProfile(userId, profileId);
  const [ordered, rows, pairs] = await Promise.all([
    repo.listDoneReports(userId, profileId),
    repo.listMarkerRows(userId, profileId, markerKey),
    listLinkedPairs(profileId),
  ]);
  const dates = new Map(ordered.map((report) => [report.id, visitDate(report)]));
  const replaced: ReplacedRows = new Map();
  const readings = readingsByDay(dates, rows);
  const series = toSeries(
    known.entry,
    ordered,
    pickStudyRows(rows, replaced),
    new Set(pairs),
    readings,
    { replaced, studyDays: studyReadingsByDay(dates, rows) },
  );
  const history = textHistory(readings).get(markerKey);
  if (!hasTrendPoints(series) && !(includeTextConflicts && history?.conflicts.length))
    throw notFound;
  return withSuggestion(series, locale, history);
}

/** Look back separately per marker so narrow panels cannot obscure older values and exclude same-day visits. */
export async function listEarlierValues(userId: string, reportId: string) {
  const notFound = new AppError(404, "We could not find this report");
  const profileId = await repo.findReportProfileId(userId, reportId);
  if (!profileId) throw notFound;
  const [ordered, rows] = await Promise.all([
    repo.listDoneReports(userId, profileId),
    repo.listMarkerRows(userId, profileId),
  ]);
  const current = ordered.find((report) => report.id === reportId);
  if (!current) throw notFound;
  const picked = pickRows(rows);
  const earlier = ordered.filter((report) => visitDate(report) < visitDate(current)).reverse();
  return [...(picked.get(reportId) ?? [])].flatMap(([markerKey, row]) => {
    const entry = catalog.get(markerKey)!.entry;
    for (const report of earlier) {
      const found = picked.get(report.id)?.get(markerKey);
      const value = found ? valueInUnit(entry, found, row.unit, row) : null;
      if (found && value !== null) {
        const { id, collectedAt, createdAt } = report;
        return [
          {
            markerKey,
            value,
            reportId: id,
            labName: found.labName,
            collectedAt,
            createdAt,
            ...(typeof value === "number" &&
              row.value !== null &&
              (isUncheckedPrintedReading(found) || isUncheckedPrintedReading(row)) && {
                comparisonUnchecked: true as const,
              }),
          },
        ];
      }
    }
    return [];
  });
}

function toHeader(report: StoredReport) {
  const { id, title, labName, collectedAt, createdAt, score, tier, fileName } = report;
  return { id, title, labName, collectedAt, createdAt, score, tier, fileName };
}

function comparisonVerdict(
  entry: Marker,
  rowA: StoredRow | undefined,
  rowB: StoredRow | undefined,
  valueA: number | string | null,
): ReturnType<typeof verdictChange> {
  const warningBaseline =
    valueA ?? (rowA && sameScale(entry, rowA.unit, rowB?.unit ?? rowA.unit) ? rowA.value : null);
  if (
    typeof warningBaseline === "number" &&
    typeof rowB?.value === "number" &&
    readingDirection(entry, warningBaseline, rowB.value, rowB) === "worsening"
  )
    return "worsened";
  return verdictChange(
    rowA ? (isFlaggedOptimal(rowA) ? "optimal" : statusOf(rowA)) : null,
    rowB ? statusOf(rowB) : null,
  );
}

/**
 * Compare forward in time regardless of selection order or distance.
 *
 * @remarks
 * Default to the latest report and the newest earlier date. Return 404 outside the profile's completed
 * reports to hide foreign IDs.
 */
export async function compareReports(
  userId: string,
  query: CompareQuery,
  locale: TextLocale = "en",
) {
  const profileId = query.b
    ? await repo.findReportProfileId(userId, query.b)
    : (await getOwnedProfile(userId, query.profileId ?? "")).id;
  const notFound = new AppError(404, "We could not find this report");
  if (!profileId) throw notFound;
  const [ordered, rows] = await Promise.all([
    repo.listDoneReports(userId, profileId),
    repo.listMarkerRows(userId, profileId),
  ]);
  const chosenB = query.b ? ordered.find((r) => r.id === query.b) : ordered.at(-1);
  const chosenA = query.a
    ? ordered.find((r) => r.id === query.a)
    : chosenB && ordered.findLast((r) => visitDate(r) < visitDate(chosenB));
  if ((query.b && !chosenB) || (query.a && !chosenA)) throw notFound;
  const [a, b] =
    chosenA && chosenB && ordered.indexOf(chosenA) > ordered.indexOf(chosenB)
      ? [chosenB, chosenA]
      : [chosenA, chosenB];

  const replaced: ReplacedRows = new Map();
  const picked = pickStudyRows(rows, replaced);
  const rowsA = a ? picked.get(a.id) : undefined;
  const rowsB = b ? picked.get(b.id) : undefined;
  const keys = a && b ? new Set([...(rowsA?.keys() ?? []), ...(rowsB?.keys() ?? [])]) : [];
  const compared = [...keys].sort(byCatalogOrder).flatMap((key) => {
    const entry = catalog.get(key)?.entry;
    if (!entry) return [];
    const rowA = rowsA?.get(key);
    const rowB = rowsB?.get(key);
    const statusA = rowA ? statusOf(rowA) : null;
    const statusB = rowB ? statusOf(rowB) : null;
    const unit = rowB?.unit ?? rowA?.unit ?? null;
    const valueA = rowA ? valueInUnit(entry, rowA, unit, rowB) : null;
    const originalA = rowA && (replaced.get(rowA) ?? rowA);
    const originalB = rowB && (replaced.get(rowB) ?? rowB);
    let verdict = comparisonVerdict(entry, rowA, rowB, valueA);
    if (verdict !== "worsened" && (originalA !== rowA || originalB !== rowB)) {
      const originalValueA = originalA ? valueInUnit(entry, originalA, unit, originalB) : null;
      if (comparisonVerdict(entry, originalA, originalB, originalValueA) === "worsened")
        verdict = "worsened";
    }
    return [
      {
        markerKey: key,
        name: entry.name,
        category: entry.category,
        unit,
        precision: entry.precision,
        valueA,
        valueB: rowB ? (rowB.value ?? rowB.valueText) : null,
        statusA,
        statusB,
        change:
          typeof valueA === "number" && rowB && rowB.value !== null
            ? computeChange(valueA, rowB.value)
            : null,
        verdictChange: verdict,
        ...(originalA &&
          originalB &&
          originalA.value !== null &&
          originalB.value !== null &&
          (typeof valueA === "number" ||
            sameScale(entry, originalA.unit, originalB.unit ?? originalA.unit)) &&
          (isUncheckedPrintedReading(originalA) || isUncheckedPrintedReading(originalB)) && {
            comparisonUnchecked: true as const,
          }),
      },
    ];
  });

  const summary = { improved: 0, worsened: 0, same: 0, new: 0, gone: 0 };
  for (const row of compared) summary[row.verdictChange] += 1;

  const checks = reportChecks(a && b ? [a, b] : []);
  return {
    profileId,
    ...(checks.unchecked && checks),
    reports: ordered.map(toHeader),
    a: a ? toHeader(a) : null,
    b: b ? toHeader(b) : null,
    summary,
    groups: categories.flatMap(({ key }) => {
      const label = categoryLabel(key, locale);
      const items = compared.filter((row) => row.category === key);
      return items.length > 0 ? [{ key, label, rows: items }] : [];
    }),
  };
}
