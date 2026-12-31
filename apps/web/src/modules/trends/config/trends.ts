import { roundedTrendChange } from "@mediwise/shared";
import { getT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import { markersMessages } from "@/config/messages/markers";
import { formatValue, roundedDelta } from "@/modules/markers";
import { uniqueLabels } from "@/modules/reports";
import type {
  Change,
  Comparison,
  CompareRow,
  Direction,
  ReportHeader,
  TrendDetail,
  TrendItem,
  TrendSearch,
  TrendSort,
} from "../types";

export const directionStyles: Record<Direction, { text: string; badge: string }> = {
  improving: { text: "text-optimal", badge: "bg-optimal-soft text-optimal" },
  worsening: { text: "text-risk", badge: "bg-risk-soft text-risk" },
  stable: { text: "text-muted-foreground", badge: "bg-muted text-muted-foreground" },
};

export const verdictStyles: Record<CompareRow["verdictChange"], string> = {
  improved: "text-optimal",
  worsened: "text-risk",
  same: "text-muted-foreground",
  new: "text-foreground",
  gone: "text-muted-foreground",
};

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
  category,
  points,
}: TrendItem | TrendDetail) {
  if (conflicting || conflictDirection === null) {
    return direction === "worsening" ? direction : null;
  }
  if (
    category === "studies" &&
    direction === "worsening" &&
    points.slice(-2).some(({ status }) => status === "unknown")
  )
    return direction;
  return change && roundsToNoChange(change.absolute, precision) ? "stable" : direction;
}

/**
 * Formats a change with its unit and percent, omitting signs for stable trends.
 *
 * @remarks
 * The change keeps at least 2 decimals, so 41.1 to 47.3 reads +6.2 even when the marker shows whole numbers.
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
  const size = (item: TrendItem) => Math.abs(item.change?.percent ?? -1);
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

/** Writes a change as its percent when it has one, else as the full change. */
export function formatShortChange(
  change: Change,
  precision: number,
  unit: string | null,
  stable = false,
) {
  return formatChange(change, precision, unit, stable, true);
}

/** Counts the active Trends filters, without the category when the category row is on screen. */
export function activeFilterCount(search: TrendSearch, withCategory: boolean) {
  return [withCategory && search.category, search.direction, search.status].filter(Boolean).length;
}

export function summaryLine(summary: Comparison["summary"]) {
  const t = trendsMessages(getT()).summary;
  const parts = [
    t.improved(summary.improved),
    t.worsened(summary.worsened),
    t.same(summary.same),
    t.new(summary.new),
  ];
  if (summary.gone > 0) parts.push(t.gone(summary.gone));
  return parts.join(", ");
}

export function conflictReadings(point: TrendItem["points"][number], earlier: boolean) {
  const { conflict, reportId, value, status, labName } = point;
  if (!conflict) return [];
  if (!earlier) return conflict.readings;
  const primary = conflict.primary;
  if (primary) return [primary, ...conflict.readings];
  if (status === "unknown") return conflict.readings;
  return [{ reportId, value, unit: conflict.unit, status, labName }, ...conflict.readings];
}

export function matchesTrend(item: TrendItem, { category, direction, status }: TrendSearch) {
  const latest = item.points.at(-1);
  return (
    (!category || item.category === category) &&
    (!direction || displayDirection(item) === direction) &&
    (!status ||
      (latest?.conflict?.primary?.status ?? item.latestStatus) === status ||
      item.points.slice(-2).some((point) => {
        const readings = conflictReadings(point, point !== latest);
        return readings.some((reading) => reading.status === status);
      }))
  );
}

export function reportLabels(reports: ReportHeader[]) {
  return uniqueLabels(reports, "compare");
}
