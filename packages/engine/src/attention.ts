import { catalogWithStudiesByKey, type Marker } from "./catalog/index.js";
import {
  fitsSeries,
  heldCountKey,
  isReversedRange,
  isUncheckedPrintedReading,
  sameScale,
} from "./normalise.js";
import { findTextRule, rowTrendDirection, storedDeviation, whiteCellRank } from "./status.js";
import type { FindingSeverity, Settlement, TrendDirection, Visit, VisitMarker } from "./types.js";

export type AttentionVisit = Pick<Visit, "date" | "markers"> & { reportId: string };

export type AttentionAlert = {
  reportId: string;
  date: string;
  title: string;
  settlement?: Pick<Settlement, "state" | "reportId">;
};

export type AttentionGroup = "risk" | "worsening" | "watch";

export type AttentionMarker = {
  kind: "marker";
  group: AttentionGroup;
  markerKey: string;
  reportId: string;
  date: string;
  value: number;
  unit: string | null;
  status: FindingSeverity;
  deviation: number;
  unreadableLabRange?: boolean;
  direction: TrendDirection;
  precision: number;
  previous: { reportId: string; date: string; value: number } | null;
  comparisonUnchecked?: true;
};

export type AttentionItem =
  AttentionMarker | { kind: "alert"; group: "risk"; reportId: string; date: string; title: string };

/**
 * Withheld text results have no bounds, so only a matching optimal rule identifies them.
 *
 * @remarks
 * No column stores the flag. Lab-only ranges can also leave calibrated bounds with a null status.
 */
export function isFlaggedOptimal(
  row: Pick<VisitMarker, "value" | "valueText" | "status" | "calibratedLow" | "calibratedHigh"> & {
    markerKey: string | null;
  },
) {
  if (row.status !== null) return false;
  if (typeof row.value === "number") return row.calibratedLow != null || row.calibratedHigh != null;
  if (row.value !== null || !row.valueText || !row.markerKey) return false;
  const entry = catalogWithStudiesByKey.get(row.markerKey);
  return !!entry && findTextRule(entry, row.valueText)?.status === "optimal";
}

type DayRow = { reportId: string; markerKey: string | null; performedAt?: string | null };

export function readingsByDay<Row extends DayRow>(dates: ReadonlyMap<string, string>, rows: Row[]) {
  const readings = new Map<string, Row[]>();
  for (const row of rows) {
    const date = dates.get(row.reportId);
    if (!date || !row.markerKey || (row.performedAt != null && row.performedAt !== date)) continue;
    const key = `${row.markerKey}:${date}`;
    const day = readings.get(key) ?? [];
    day.push(row);
    readings.set(key, day);
  }
  return readings;
}

export function studyReadingsByDay<Row extends DayRow & { source: string }>(
  dates: ReadonlyMap<string, string>,
  rows: Row[],
) {
  const readings = new Map<string, Map<string, Row[]>>();
  for (const row of rows) {
    const { reportId, markerKey, source, performedAt } = row;
    const date = dates.get(reportId);
    if (source !== "study" || !markerKey || !date || !performedAt || performedAt === date) continue;
    const key = `${markerKey}:${date}`;
    const groups = readings.get(key) ?? new Map<string, Row[]>();
    const group = `${reportId}:${performedAt}`;
    const day = groups.get(group) ?? [];
    day.push(row);
    groups.set(group, day);
    readings.set(key, groups);
  }
  return readings;
}

export function dayConflict<Row extends Pick<VisitMarker, "value" | "status" | "unit">>(
  entry: Marker,
  day: Row[],
) {
  const assessed = day.flatMap((row) =>
    row.status != null && row.value != null && Number.isFinite(row.value)
      ? [{ row, status: row.status, value: row.value }]
      : [],
  );
  return assessed.filter(({ row, status }) =>
    assessed.some((other) => other.status !== status && fitsSeries(entry, row, other.row)),
  );
}

export function dayTextConflict<Row extends Pick<VisitMarker, "value" | "valueText" | "status">>(
  day: Row[],
) {
  type Assessed = {
    row: Row;
    status: FindingSeverity;
    value: number | null;
    valueText: string | null;
  };
  const assessed = day.flatMap<Assessed>((row) => {
    const { status, value, valueText } = row;
    if (status !== "optimal" && status !== "watch" && status !== "risk") return [];
    if (value === null) return valueText?.trim() ? [{ row, status, value, valueText }] : [];
    return Number.isFinite(value) ? [{ row, status, value, valueText: null }] : [];
  });
  return assessed.filter(({ status, value }) =>
    assessed.some((other) => status !== other.status && (value === null || other.value === null)),
  );
}

type Point = {
  baseline?: Point;
  flagged: boolean;
  unchecked?: true;
  reportId: string;
  date: string;
  row: VisitMarker & { value: number; status: FindingSeverity };
};

const groupOrder: AttentionGroup[] = ["risk", "worsening", "watch"];

/**
 * Collects the scored values of each marker, one per visit date, oldest first.
 *
 * @remarks
 * Flagged readings can establish a baseline without displacing same-day or earlier warnings.
 */
export function seriesOf(visits: AttentionVisit[], includeComparisonUnchecked = false) {
  const series = new Map<string, Point[]>();
  for (const { reportId, date, markers: rows } of visits) {
    for (const row of rows) {
      const flagged = isFlaggedOptimal(row);
      if (row.value === null || (!flagged && row.status === null)) continue;
      const points = series.get(row.markerKey) ?? [];
      const last = points.at(-1);
      const point: Point = {
        reportId,
        date,
        flagged,
        ...(includeComparisonUnchecked && isUncheckedPrintedReading(row) && { unchecked: true }),
        row: { ...row, value: row.value, status: row.status ?? "optimal" },
      };
      if (last?.date === date) {
        if (flagged && !last.flagged) {
          last.baseline = point;
          continue;
        }
        if (
          !last.flagged &&
          last.reportId === reportId &&
          whiteCellRank(row.markerKey, last.row) > whiteCellRank(row.markerKey, row)
        )
          continue;
        if (!flagged) point.baseline = last.flagged ? last : last.baseline;
        points.pop();
      }
      points.push(point);
      series.set(row.markerKey, points);
    }
  }
  for (const points of series.values()) {
    const lastAssessed = points.findLastIndex((point) => !point.flagged);
    if (lastAssessed >= 0) points.length = lastAssessed + 1;
  }
  return series;
}

export function attentionForMarker(markerKey: string, all: Point[]) {
  const last = all.at(-1)!;
  const entry = catalogWithStudiesByKey.get(markerKey);
  const prior = all.filter(({ row }) => sameScale(entry, row.unit, last.row.unit)).at(-2);
  const optimal = { low: last.row.calibratedLow, high: last.row.calibratedHigh };
  const move = (point?: Point) =>
    entry && point ? rowTrendDirection(entry, point.row.value, last.row.value, last.row) : "stable";
  const baseline = prior?.baseline;
  const previous =
    baseline && sameScale(entry, baseline.row.unit, last.row.unit) && move(baseline) === "worsening"
      ? baseline
      : prior;
  const trend = move(previous);
  const direction = trend === "improving" && (previous?.flagged || last.flagged) ? "stable" : trend;
  const group =
    last.row.status === "risk"
      ? "risk"
      : direction === "worsening"
        ? "worsening"
        : last.row.status === "watch"
          ? "watch"
          : undefined;
  if (!group) return [];
  const item: AttentionMarker = {
    kind: "marker",
    group,
    markerKey,
    reportId: last.reportId,
    date: last.date,
    value: last.row.value,
    unit: last.row.unit,
    status: last.row.status,
    deviation: storedDeviation(last.row, last.row.value),
    ...(isReversedRange(optimal.low, optimal.high) && { unreadableLabRange: true }),
    direction,
    precision: entry?.precision ?? 2,
    previous: previous
      ? { reportId: previous.reportId, date: previous.date, value: previous.row.value }
      : null,
    ...(previous && (last.unchecked || previous.unchecked) && { comparisonUnchecked: true }),
  };
  return [{ item, distance: Math.abs(item.deviation) }];
}

/**
 * Keeps the study alert lines that no later report settles, one per line, newest first.
 *
 * @remarks
 * A confirmed alert drops out when the confirming report has its own alert, because that report prints the line again.
 */
function openAlerts(alerts: AttentionAlert[]) {
  const alerted = new Set(alerts.map(({ reportId }) => reportId));
  const seen = new Set<string>();
  return alerts
    .filter(({ settlement }) => settlement?.state !== "settled")
    .filter(({ settlement }) => !(settlement && alerted.has(settlement.reportId)))
    .toSorted((a, b) => b.date.localeCompare(a.date))
    .filter(({ title }) => {
      if (seen.has(title)) return false;
      seen.add(title);
      return true;
    })
    .map(({ reportId, date, title }) => ({
      kind: "alert" as const,
      group: "risk" as const,
      reportId,
      date,
      title,
    }));
}

export type AttentionGap = { markerKey: string; reportId: string; slot: number };

/** Checks whether an unchecked reading falls between the compared reports. */
export function gapBetween(visits: AttentionVisit[], gaps?: readonly AttentionGap[]) {
  if (!gaps?.length) return () => false;
  const visitOrder = new Map(visits.map(({ reportId }, index) => [reportId, index]));
  return (key: string, previousId: string, latestId: string) => {
    const first = visitOrder.get(previousId)!;
    const last = visitOrder.get(latestId)!;
    return gaps.some(({ markerKey, reportId, slot }) => {
      const index = visitOrder.get(reportId) ?? slot - 0.5;
      return markerKey === key && first < index && index < last;
    });
  };
}

/**
 * Lists what needs attention across every report of a profile: risk, then worsening, then watch.
 *
 * @remarks
 * Each marker is judged on its latest value, whatever report it came from, and on its direction from the value before.
 * A newer unchecked count keeps the last warning, even after a normal repeat.
 * Open study alert lines lead the risk group. `visits` must be in date order, oldest first.
 */
export function buildAttention(
  visits: AttentionVisit[],
  alerts: AttentionAlert[] = [],
  gaps?: readonly AttentionGap[],
  includeComparisonUnchecked = false,
): AttentionItem[] {
  const held = new Set<string>();
  for (const { markers } of visits) {
    for (const row of markers) {
      const key = heldCountKey(row);
      if (key) held.add(key);
    }
    for (const row of markers) {
      if (row.status !== null && row.value !== null) held.delete(row.markerKey);
    }
  }
  const items = [...seriesOf(visits, includeComparisonUnchecked)].flatMap(([key, points]) => {
    if (!held.has(key)) return attentionForMarker(key, points);
    const warning = points.findLastIndex(({ row }) => row.status !== "optimal");
    if (warning < 0) return attentionForMarker(key, points);
    const warnings = attentionForMarker(key, points.slice(0, warning + 1));
    for (const { item } of warnings) {
      if (item.direction === "improving") item.direction = "stable";
    }
    return warnings;
  });
  const hasGap = gapBetween(visits, gaps);
  for (const { item } of items) {
    if (item.direction !== "improving" || !item.previous) continue;
    if (hasGap(item.markerKey, item.previous.reportId, item.reportId)) item.direction = "stable";
  }
  const ranked = groupOrder.flatMap((group) =>
    items
      .filter(({ item }) => item.group === group)
      .sort((a, b) => b.distance - a.distance)
      .map(({ item }) => item),
  );
  return [...openAlerts(alerts), ...ranked];
}
