import { roundedTrendChange } from "@mediwise/shared";
import { getT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import { markersMessages } from "@/config/messages/markers";
import { formatValue, roundedDelta } from "@/modules/markers";
import { uniqueLabels } from "@/modules/reports";
import type {
  Change,
  ReportHeader,
  TrendDetail,
  TrendItem,
  TrendSearch,
  TrendSort,
} from "../types";

/** Returns the unit to print, or nothing for a ratio. */
export function displayUnit(unit: string | null) {
  return unit && unit !== "ratio" ? unit : undefined;
}

export function roundedChange(change: Change, precision: number) {
  return roundedTrendChange(change?.absolute ?? 0, precision);
}

export function roundsToNoChange(delta: number, precision: number) {
  return roundedDelta(delta, 0, precision) === 0;
}

export function displayDirection({
  change,
  precision,
  direction,
  conflicting,
  conflictDirection,
  textConflicts,
  category,
  points,
}: TrendItem | TrendDetail) {
  if (conflicting || conflictDirection === null || (!change && textConflicts?.length)) {
    return direction === "worsening" ? direction : null;
  }
  return change &&
    roundsToNoChange(change.absolute, precision) &&
    !(
      category === "studies" &&
      direction === "worsening" &&
      points.slice(-2).some(({ status }) => status === "unknown")
    )
    ? "stable"
    : direction;
}

/**
 * Formats a change with its unit and percent, omitting signs for stable trends.
 *
 * @remarks
 * The change keeps at least 2 decimals, so 41.1 to 47.3 reads +6.2 even when the marker shows whole numbers.
 * The short form uses the percent when it has one.
 */
export function formatChange(
  change: Change,
  precision: number,
  unit: string | null,
  stable = false,
  short = false,
) {
  const { digits, absolute: rounded } = roundedChange(change, precision);
  if (!change || (stable ? roundsToNoChange(change.absolute, precision) : rounded === 0)) {
    return markersMessages(getT()).noChange;
  }
  const { percent } = change;
  const shortPercent = short && percent !== null && Number(percent.toFixed(1)) !== 0;
  const delta = shortPercent ? percent : rounded;
  const sign = stable ? "" : delta > 0 ? "+" : "−";
  const shown = displayUnit(unit);
  const absolute = `${sign}${formatValue(Math.abs(change.absolute), digits)}${shown ? ` ${shown}` : ""}`;
  const relative = percent === null ? null : `${sign}${formatValue(Math.abs(percent), 1)}%`;
  const text = relative === null ? absolute : shortPercent ? relative : `${absolute} (${relative})`;
  return stable ? trendsMessages(getT()).changedBy(text) : text;
}

const collator = new Intl.Collator();

/**
 * Sorts trend rows by name, or by the size of the last change.
 *
 * @remarks
 * The change is compared in percent, so markers in different units rank fairly. A change without a percent sorts last.
 */
export function sortTrends(items: TrendItem[], sort: TrendSort) {
  const byName = (a: TrendItem, b: TrendItem) => collator.compare(a.name, b.name);
  if (sort === "name") return items.toSorted(byName);
  const size = ({ change }: TrendItem) => (change?.percent == null ? -1 : Math.abs(change.percent));
  return items.toSorted((a, b) => size(b) - size(a) || byName(a, b));
}

/**
 * Places values on a sparkline inside a width by height box.
 *
 * @remarks
 * The vertical span is at least half the largest value, so a small change on a stable marker draws a gentle slope, not
 * a full-height one. A flat series sits in the middle of the box.
 */
export function sparklinePoints(values: number[], width: number, height: number) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(max - min, Math.max(Math.abs(min), Math.abs(max)) / 2);
  const top = (max + min) / 2 + span / 2;
  const pad = 2;
  const step = values.length > 1 ? (width - pad * 2) / (values.length - 1) : 0;
  const y = (value: number) =>
    span === 0 ? height / 2 : pad + ((top - value) / span) * (height - pad * 2);
  return values.map((value, i) => ({ x: pad + i * step, y: y(value) }));
}

export function conflictReadings(point: TrendItem["points"][number], earlier: boolean) {
  const { conflict, reportId, value, status, labName } = point;
  if (!conflict) return [];
  if (!earlier) return conflict.readings;
  const primary =
    conflict.primary ??
    (status === "unknown" ? null : { reportId, value, unit: conflict.unit, status, labName });
  return primary ? [primary, ...conflict.readings] : conflict.readings;
}

export function matchesTrend(item: TrendItem, { category, direction, status }: TrendSearch) {
  const latest = item.points.at(-1);
  return (
    (!category || item.category === category) &&
    (!direction || displayDirection(item) === direction) &&
    (!status ||
      (latest?.conflict?.primary?.status ?? item.latestStatus) === status ||
      item.textConflicts?.some(({ readings, textReadings }) =>
        [...readings, ...(textReadings ?? [])].some((reading) => reading.status === status),
      ) ||
      item.points
        .slice(-2)
        .some((point) =>
          conflictReadings(point, point !== latest).some((reading) => reading.status === status),
        ))
  );
}

export function readingKey({
  reportId,
  value,
  unit,
  status,
  labName,
}: Pick<TrendItem["points"][number], "reportId" | "value" | "status" | "labName"> & {
  unit: TrendItem["unit"];
}) {
  return JSON.stringify([
    reportId,
    value,
    unit,
    status,
    labName?.trim().toLowerCase().replace(/\s+/g, " ") || null,
  ]);
}

export function displayedValueCount({ points, unit, textConflicts }: TrendItem) {
  if (!textConflicts?.length) return points.length;
  const numeric = points.flatMap((point) => [
    readingKey(point.conflict?.primary ?? { ...point, unit }),
    ...point.sameDay.map((reading) => readingKey({ ...reading, unit })),
    ...(point.conflict?.readings ?? []).map(readingKey),
  ]);
  const disputed = textConflicts.flatMap(({ readings, textReadings }) => [
    ...readings.map(readingKey),
    ...(textReadings ?? []),
  ]);
  return new Set([...numeric, ...disputed]).size;
}

export function reportLabels(reports: ReportHeader[]) {
  return uniqueLabels(reports, "compare");
}
