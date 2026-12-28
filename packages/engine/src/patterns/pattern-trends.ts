import { type AttentionVisit, seriesOf } from "../attention.js";
import { catalogByKey } from "../catalog/index.js";
import { round } from "../normalise.js";
import { roundsToNoChange, rowTrendDirection, storedDeviation, trendDirection } from "../status.js";
import type {
  MarkerResult,
  MatchedCondition,
  PatternMatch,
  TrendDirection,
  VisitMarker,
} from "../types.js";
import { evaluatePatterns } from "./run-patterns.js";

export type PatternChange = "new" | TrendDirection | "cleared";

export type PatternTrend = Omit<PatternMatch, "matched"> & {
  change: PatternChange | null;
  matched: (PatternMatch["matched"][number] & { reportId: string })[];
};

type Latest = Map<string, { reportId: string; row: VisitMarker & { value: number } }>;

/** Keeps the last point of each marker, or the last one dated before `before` when it is given. */
function latestOf(series: ReturnType<typeof seriesOf>, before?: string): Latest {
  const latest: Latest = new Map();
  for (const [markerKey, points] of series) {
    const last = points.findLast(({ date }) => !before || date < before);
    if (last) latest.set(markerKey, { reportId: last.reportId, row: last.row });
  }
  return latest;
}

function evaluate(latest: Latest) {
  const results = [...latest].map(([markerKey, { row }]): MarkerResult => ({
    markerKey,
    value: row.value,
    unit: row.unit ?? "",
    status: row.status ?? "unknown",
    calibrated: null,
    deviation: storedDeviation(row, row.value),
  }));
  return evaluatePatterns({ markers: results, derived: [] });
}

function ratio(points: Latest, precision: number) {
  const tg = points.get("triglycerides")?.row;
  const hdl = points.get("hdl_cholesterol")?.row;
  if (tg?.unit !== "mg/dL" || hdl?.unit !== "mg/dL" || !hdl.value) return undefined;
  return round(tg.value / hdl.value, precision);
}

function comparisonOf({ markerKey, unit }: MatchedCondition, previous: Latest, latest: Latest) {
  const entry = catalogByKey.get(unit === "ratio" ? "tg_hdl_ratio" : markerKey);
  if (!entry) return undefined;
  if (unit === "ratio") {
    const from = ratio(previous, entry.precision);
    const to = ratio(latest, entry.precision);
    if (from === undefined || to === undefined) return undefined;
    return { entry, from, to, row: undefined };
  }
  const earlier = previous.get(markerKey)?.row;
  const row = latest.get(markerKey)?.row;
  if (!earlier || !row || earlier.unit !== row.unit) return undefined;
  return { entry, from: earlier.value, to: row.value, row };
}

function directionOf(comparison: ReturnType<typeof comparisonOf>) {
  if (!comparison) return undefined;
  const { entry, from, to, row } = comparison;
  return row
    ? rowTrendDirection(entry, from, to, row)
    : trendDirection(entry.direction, from, to, entry.precision, { low: null, high: null });
}

function exitDirection(condition: MatchedCondition, previous: Latest, latest: Latest) {
  const comparison = comparisonOf(condition, previous, latest);
  const move = directionOf(comparison);
  if (!comparison?.row || move === "worsening") return move;
  if (roundsToNoChange(comparison.from, comparison.to, comparison.entry.precision)) return move;
  const from = previous.get(condition.markerKey)!.row.status;
  const to = comparison.row.status;
  return from !== to && (from === "optimal" || to === "risk") ? "worsening" : move;
}

function changeOf(now: PatternMatch, before: PatternMatch, latest: Latest, previous: Latest) {
  const moves = new Set<TrendDirection>();
  const left = new Map(before.matched.map((condition) => [condition.name, condition]));
  const entered: MatchedCondition[] = [];
  for (const condition of now.matched) {
    if (left.delete(condition.name)) {
      const move = directionOf(comparisonOf(condition, previous, latest));
      if (move) moves.add(move);
    } else {
      entered.push(condition);
    }
  }
  const counts = (condition: MatchedCondition) => {
    const comparison = comparisonOf(condition, previous, latest);
    if (!comparison) return true;
    const { from, to, entry } = comparison;
    return !roundsToNoChange(from, to, entry.precision);
  };
  const added = entered.filter(counts).length;
  let removed = 0;
  for (const condition of left.values()) {
    const move = exitDirection(condition, previous, latest);
    if (move === "worsening") return "worsening";
    if (move === "improving") removed++;
  }
  if (added > removed) return "worsening";
  if (removed > added) return moves.has("worsening") ? "stable" : "improving";
  if (moves.has("worsening") && !moves.has("improving")) return "worsening";
  if (moves.has("improving") && !moves.has("worsening")) return "improving";
  return "stable";
}

function withReports(match: PatternMatch, latest: Latest) {
  return {
    ...match,
    matched: match.matched.map((condition) => ({
      ...condition,
      reportId: latest.get(condition.markerKey)!.reportId,
    })),
  };
}

/**
 * Compares the latest marker values with those before the newest visit date.
 *
 * @remarks
 * Visits must be oldest first, and a single visit date gives a null change.
 * A pattern that stops matching normally comes last as `cleared`.
 * It reads `worsening` if a marker leaves the pattern and worsens on the same non-optimal side.
 */
export function buildPatternTrends(visits: AttentionVisit[]): PatternTrend[] {
  const series = seriesOf(visits);
  const newest = visits.at(-1)?.date ?? "";
  const hasPrevious = visits.some(({ date }) => date < newest);
  const latest = latestOf(series);
  const previous = latestOf(series, newest);
  const before = new Map(evaluate(previous).matches.map((match) => [match.key, match]));
  const { matches: now, partial } = evaluate(latest);
  const current = now.map((match): PatternTrend => {
    const earlier = before.get(match.key);
    before.delete(match.key);
    const change = !hasPrevious
      ? null
      : earlier
        ? changeOf(match, earlier, latest, previous)
        : "new";
    return { ...withReports(match, latest), change };
  });
  const cleared: PatternTrend[] = [];
  for (const match of before.values()) {
    const held = new Set(partial.get(match.key)?.map(({ name }) => name));
    const matched = match.matched
      .filter((item) => {
        if (held.has(item.name)) return false;
        const from = previous.get(item.markerKey)!.row;
        const to = latest.get(item.markerKey)!.row;
        if (from.status === "optimal" || to.status === "optimal") return false;
        return (
          storedDeviation(from, from.value) < 0 === storedDeviation(to, to.value) < 0 &&
          exitDirection(item, previous, latest) === "worsening"
        );
      })
      .map((item) => ({ ...item, value: latest.get(item.markerKey)!.row.value }));
    if (matched.length) {
      current.push({ ...withReports({ ...match, matched }, latest), change: "worsening" });
    } else {
      cleared.push({ ...withReports(match, previous), change: "cleared" });
    }
  }
  return [...current, ...cleared];
}
