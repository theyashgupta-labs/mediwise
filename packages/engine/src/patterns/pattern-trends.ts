import { type AttentionVisit, isFlaggedOptimal, seriesOf } from "../attention.js";
import { catalogByKey } from "../catalog/index.js";
import { round } from "../normalise.js";
import { roundsToNoChange, storedDeviation, trendDirection } from "../status.js";
import type {
  MarkerResult,
  MatchedCondition,
  PatternMatch,
  TrendDirection,
  VisitMarker,
} from "../types.js";
import { runPatterns } from "./run-patterns.js";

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
  return runPatterns({ markers: results, derived: [] });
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
    return { entry, from, to, optimal: { low: null, high: null } };
  }
  const earlier = previous.get(markerKey)?.row;
  const row = latest.get(markerKey)?.row;
  if (!earlier || !row || earlier.unit !== row.unit) return undefined;
  const optimal = { low: row.calibratedLow, high: row.calibratedHigh };
  return { entry, from: earlier.value, to: row.value, optimal };
}

/** Excludes changes that round to zero from both counts before comparing shared conditions. */
function changeOf(now: PatternMatch, before: PatternMatch, latest: Latest, previous: Latest) {
  const moves = new Set<TrendDirection>();
  const left = new Map(before.matched.map((condition) => [condition.name, condition]));
  const entered: MatchedCondition[] = [];
  for (const condition of now.matched) {
    if (left.delete(condition.name)) {
      const comparison = comparisonOf(condition, previous, latest);
      if (!comparison) continue;
      const { entry, from, to, optimal } = comparison;
      moves.add(trendDirection(entry.direction, from, to, entry.precision, optimal));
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
  const removed = [...left.values()].filter(counts).length;
  if (added !== removed) return added > removed ? "worsening" : "improving";
  if (moves.has("worsening") && !moves.has("improving")) return "worsening";
  if (moves.has("improving") && !moves.has("worsening")) return "improving";
  return "stable";
}

/**
 * Prefers matches from the full history and keeps the source of each match.
 *
 * @remarks
 * A flag must neither clear an earlier pattern nor hide one that depends on the printed value.
 */
function matchesOf(histories: ReturnType<typeof seriesOf>[], before?: string) {
  const matches = new Map<string, { match: PatternMatch; latest: Latest; fallback: boolean }>();
  for (const history of histories) {
    const latest = latestOf(history, before);
    const fallback = history !== histories[0];
    for (const match of evaluate(latest)) {
      if (!matches.has(match.key)) matches.set(match.key, { match, latest, fallback });
    }
  }
  return matches;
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
 * Checks the catalog patterns on the latest value of each marker across every visit, against the evaluation before the
 * newest visit date.
 *
 * @remarks
 * `visits` must be oldest first, as the attention list needs. With one visit date there is no previous evaluation, so
 * `change` is null. A pattern that matched before and not now comes last as `cleared`.
 */
export function buildPatternTrends(visits: AttentionVisit[]): PatternTrend[] {
  const histories = [seriesOf(visits)];
  if (visits.some(({ markers }) => markers.some(isFlaggedOptimal))) {
    const restored = visits.map((visit) => ({
      ...visit,
      markers: visit.markers.map((row) =>
        isFlaggedOptimal(row) ? { ...row, status: "optimal" as const } : row,
      ),
    }));
    histories.unshift(seriesOf(restored));
  }
  const newest = visits.at(-1)?.date ?? "";
  const hasPrevious = visits.some(({ date }) => date < newest);
  const before = matchesOf(histories, newest);
  const now = matchesOf(histories);
  const current = [...now.values()].map(({ match, latest, fallback }): PatternTrend => {
    const prior = before.get(match.key);
    const earlier = fallback || !prior?.fallback ? prior?.match : undefined;
    const change = !hasPrevious
      ? null
      : earlier
        ? changeOf(match, earlier, latest, prior!.latest)
        : "new";
    return { ...withReports(match, latest), change };
  });
  current.sort((a, b) => Number(b.severity === "risk") - Number(a.severity === "risk"));
  const cleared = [...before.values()]
    .filter(({ match }) => !now.has(match.key))
    .map(({ match, latest }): PatternTrend => ({
      ...withReports(match, latest),
      change: "cleared",
    }));
  return [...current, ...cleared];
}
