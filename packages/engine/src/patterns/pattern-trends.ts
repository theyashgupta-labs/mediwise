import {
  attentionForMarker,
  type AttentionGap,
  type AttentionVisit,
  gapBetween,
  isFlaggedOptimal,
  seriesOf,
} from "../attention.js";
import {
  bloodSugarKeys,
  catalogByKey,
  patternText,
  withFerritinWarning,
  withFreeT4Warning,
} from "../catalog/index.js";
import { heldCountKey, round, sameScale } from "../normalise.js";
import { roundsToNoChange, rowTrendDirection, storedDeviation, trendDirection } from "../status.js";
import type {
  MarkerResult,
  MatchedCondition,
  PatternMatch,
  TrendDirection,
  VisitMarker,
} from "../types.js";
import { patterns } from "./catalog.js";
import { evaluateCondition, evaluatePatterns } from "./run-patterns.js";

export type PatternChange = "new" | TrendDirection | "cleared";

export type PatternTrend = Omit<PatternMatch, "matched"> & {
  change: PatternChange | null;
  bloodSugarRisk?: boolean;
  crossedRange?: boolean;
  matched: (PatternMatch["matched"][number] & { reportId: string })[];
};

type Latest = Map<
  string,
  {
    reportId: string;
    row: VisitMarker & { value: number };
    flagged: boolean;
    assessedRatioMove?: boolean;
  }
>;

function latestOf(
  series: ReturnType<typeof seriesOf>,
  before?: string,
  preferAssessed = false,
): Latest {
  const latest: Latest = new Map();
  for (const [markerKey, points] of series) {
    const assessed = preferAssessed
      ? points.findLast(({ date, flagged }) => !flagged && (!before || date < before))
      : undefined;
    const last = assessed ?? points.findLast(({ date }) => !before || date < before);
    if (last) {
      latest.set(markerKey, {
        reportId: last.reportId,
        row: last.row,
        flagged: last.flagged || "labFlagged" in last.row,
      });
    }
  }
  return latest;
}

type OnClearance = (key: string, readings: { reportId: string; row: VisitMarker }[]) => void;

function clearanceReadings(key: string, previous: Latest, latest: Latest) {
  const definition = patterns.find((pattern) => pattern.key === key);
  return [previous, latest].flatMap((state) => {
    const results = new Map(resultsOf(state).map((result) => [result.markerKey, result]));
    const participating = definition?.conditions.filter(
      (condition) => evaluateCondition(condition, results) !== null,
    );
    const keys = new Set(
      participating?.flatMap((condition) =>
        condition.comparator === "ratio_above"
          ? [condition.markerKey, condition.denominatorKey]
          : [condition.markerKey],
      ),
    );
    return [...keys].map((markerKey) => state.get(markerKey)!);
  });
}

function resultsOf(latest: Latest): MarkerResult[] {
  return [...latest].map(([markerKey, { row }]) => ({
    markerKey,
    value: row.value,
    unit: row.unit ?? "",
    status: row.status ?? "unknown",
    calibrated: null,
    deviation: storedDeviation(row, row.value),
  }));
}

function evaluate(latest: Latest) {
  return evaluatePatterns({ markers: resultsOf(latest), derived: [] });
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
  if (!earlier || !row || !sameScale(entry, earlier.unit, row.unit)) return undefined;
  return { entry, from: earlier.value, to: row.value, row };
}

function directionOf(comparison: ReturnType<typeof comparisonOf>) {
  if (!comparison) return undefined;
  const { entry, from, to, row } = comparison;
  return row
    ? rowTrendDirection(entry, from, to, row)
    : trendDirection(entry.direction, from, to, entry.precision, { low: null, high: null });
}

function flaggedMove(condition: MatchedCondition, previous: Latest, latest: Latest) {
  const moved = (key: string) => {
    const point = latest.get(key);
    return point?.flagged && point.row.value !== previous.get(key)?.row.value;
  };
  if (moved(condition.markerKey)) return true;
  if (condition.unit !== "ratio") return false;
  const before = previous.get("hdl_cholesterol");
  const after = latest.get("hdl_cholesterol");
  return (before?.flagged || after?.flagged) && !before?.assessedRatioMove;
}

/** Would the pattern still hold if only the assessed readings had changed? */
function matchesWithoutNewFlags(previous: Latest, latest: Latest) {
  let assessed: Latest | undefined;
  for (const [marker, point] of latest) {
    const prior = previous.get(marker);
    if (!point.flagged || point.row === prior?.row) continue;
    assessed ??= new Map(latest);
    if (prior) assessed.set(marker, prior);
    else assessed.delete(marker);
  }
  return assessed && new Set(evaluate(assessed).matches.map((match) => match.key));
}

function exitDirection(condition: MatchedCondition, previous: Latest, latest: Latest) {
  const comparison = comparisonOf(condition, previous, latest);
  const move = directionOf(comparison);
  if (move === "worsening") return move;
  // The restored status is for pattern matching only. It cannot establish recovery.
  if (flaggedMove(condition, previous, latest)) return "stable";
  if (!comparison?.row) return move;
  if (roundsToNoChange(comparison.from, comparison.to, comparison.entry.precision)) return move;
  const from = previous.get(condition.markerKey)!.row.status;
  const to = comparison.row.status;
  return from !== to && (from === "optimal" || to === "risk") ? "worsening" : move;
}

function crossedReadings(
  patternKey: string,
  item: MatchedCondition,
  previous: Latest,
  latest: Latest,
  partial: boolean,
): MatchedCondition[] {
  const isRatio = item.unit === "ratio";
  const keys = isRatio ? [item.markerKey, "hdl_cholesterol"] : [item.markerKey];
  return keys.flatMap((markerKey) => {
    const from = previous.get(markerKey)!.row;
    const to = latest.get(markerKey)!.row;
    if (from.status === "optimal") return [];
    const { calibratedLow, calibratedHigh } = to;
    const crossesMissingSide =
      !isRatio &&
      to.status !== null &&
      ((calibratedHigh === null &&
        calibratedLow !== null &&
        from.value < calibratedLow &&
        to.value > calibratedLow) ||
        (calibratedLow === null &&
          calibratedHigh !== null &&
          from.value > calibratedHigh &&
          to.value < calibratedHigh)) &&
      directionOf(comparisonOf(item, previous, latest)) === "worsening";
    if (!crossesMissingSide) {
      if (to.status !== "risk" && (isRatio || !partial)) return [];
      if (to.status === "optimal") return [];
      if (storedDeviation(from, from.value) * storedDeviation(to, to.value) >= 0) return [];
    }
    const existingWarning =
      !isRatio &&
      (partial || patternKey === "metabolic_lipid_triad" || patternKey === "vitamin_d_bone");
    if (!existingWarning) {
      const direction = catalogByKey.get(markerKey)?.direction;
      const low = crossesMissingSide ? to.value < from.value : storedDeviation(to, to.value) < 0;
      if (direction === (low ? "high_is_bad" : "low_is_bad")) return [];
      const hct = latest.get("hematocrit");
      if (
        patternKey === "haemoconcentration" &&
        (markerKey === "bun" || markerKey === "blood_urea") &&
        low &&
        hct?.row.status === "optimal" &&
        !hct.flagged
      ) {
        return [];
      }
    }
    if (!isRatio) return [item];
    const name = catalogByKey.get(markerKey)!.name;
    return [{ markerKey, name, value: to.value, unit: to.unit ?? "" }];
  });
}

function improvedOnExit(condition: MatchedCondition, previous: Latest, latest: Latest) {
  const comparison = comparisonOf(condition, previous, latest);
  if (!comparison || flaggedMove(condition, previous, latest)) return false;
  if (comparison.row?.status === "optimal" && directionOf(comparison) === "worsening") return false;
  const { from, to, entry, row } = comparison;
  if (roundsToNoChange(from, to, entry.precision)) return false;
  if (!row) return true;
  const earlier = previous.get(condition.markerKey)!.row;
  const side = storedDeviation(earlier, from);
  return side === 0 || (side > 0 ? to < from : to > from);
}

function changeOf(
  now: PatternMatch,
  before: PatternMatch,
  latest: Latest,
  previous: Latest,
  hasGap: ReturnType<typeof gapBetween>,
) {
  let uninterruptedImprovement = false;
  const moves = new Set<TrendDirection>();
  const left = new Map(before.matched.map((condition) => [condition.name, condition]));
  const entered: MatchedCondition[] = [];
  for (const condition of now.matched) {
    if (left.delete(condition.name)) {
      const move = directionOf(comparisonOf(condition, previous, latest));
      if (move === "improving") {
        if (flaggedMove(condition, previous, latest)) continue;
        const { markerKey } = condition;
        const first = previous.get(markerKey)!.reportId;
        const last = latest.get(markerKey)!.reportId;
        uninterruptedImprovement ||= !hasGap(markerKey, first, last);
      }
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
  if (uninterruptedImprovement && !moves.has("worsening")) return "improving";
  return "stable";
}

/** Keep partial matches and both sets of rows together for exits in this history. */
function matchesOf(history: ReturnType<typeof seriesOf>, newest: string) {
  const previous = latestOf(history, newest);
  const latest = latestOf(history);
  const before = new Map(evaluate(previous).matches.map((match) => [match.key, match]));
  const { matches, partial } = evaluate(latest);
  return { previous, latest, before, matches, partial, warningsOnly: false };
}

function withReports(match: PatternMatch, latest: Latest) {
  const pattern = latest.get("free_t4")?.flagged ? withFreeT4Warning(match) : match;
  return {
    ...pattern,
    matched: match.matched.map((condition) => ({
      ...condition,
      reportId: latest.get(condition.markerKey)!.reportId,
    })),
  };
}

/** A lab flag can change a match but cannot replace the risk reading shown in attention. */
function applyBloodSugarRisk(trend: PatternTrend, history: ReturnType<typeof seriesOf>) {
  const risks = bloodSugarKeys.flatMap((key) => {
    const points = history.get(key);
    if (points?.at(-1)?.row.status !== "risk") return [];
    return attentionForMarker(key, points).map(({ item }) => item);
  });
  if (!risks.length) return;
  trend.bloodSugarRisk = true;
  trend.severity = "risk";
  if (trend.change === "cleared") trend.matched = [];
  const matched = new Map(trend.matched.map((item) => [item.markerKey, item]));
  for (const { markerKey, value, unit, reportId } of risks) {
    const name = catalogByKey.get(markerKey)!.name;
    matched.set(markerKey, { markerKey, name, value, unit: unit ?? "", reportId });
  }
  trend.matched = [...matched.values()];
  trend.change =
    trend.change === "worsening" || risks.some(({ direction }) => direction === "worsening")
      ? "worsening"
      : null;
}

/**
 * Compares the latest marker values with those before the newest visit date.
 *
 * @remarks
 * Visits must be oldest first, and a single visit date gives a null change.
 * A pattern that stops matching normally comes last as `cleared`.
 * A full exit can still signal risk when the marker crosses to a harmful side.
 */
export function buildPatternTrends(
  visits: AttentionVisit[],
  onClearance?: OnClearance,
  gaps?: readonly AttentionGap[],
): PatternTrend[] {
  const readable = visits.filter(
    ({ markers }) => !markers.length || !markers.every((row) => heldCountKey(row)),
  );
  const hasGap = gapBetween(visits, gaps);
  const fallback = readable.length < visits.length ? comparePatterns(readable, hasGap) : [];
  return comparePatterns(visits, hasGap, fallback, onClearance);
}

function comparePatterns(
  visits: AttentionVisit[],
  hasGap: ReturnType<typeof gapBetween>,
  priorTrends: PatternTrend[] = [],
  onClearance?: OnClearance,
): PatternTrend[] {
  const assessed = seriesOf(visits);
  const histories = [assessed];
  if (visits.some(({ markers }) => markers.some(isFlaggedOptimal))) {
    const restored = visits.map((visit) => ({
      ...visit,
      markers: visit.markers.map((row) =>
        isFlaggedOptimal(row) ? { ...row, status: "optimal" as const, labFlagged: true } : row,
      ),
    }));
    histories.unshift(seriesOf(restored));
  }
  const newest = visits.at(-1)?.date ?? "";
  const hasPrevious = visits.some(({ date }) => date < newest);
  const sources = histories.map((history) => matchesOf(history, newest));
  // An intervening flag is a valid baseline, but cannot hide a worsening assessed exit.
  const fallback = sources[1];
  if (fallback && [...fallback.previous.values()].some((point) => point.flagged)) {
    const previous = latestOf(histories[1]!, newest, true);
    const before = new Map(evaluate(previous).matches.map((match) => [match.key, match]));
    sources.push({ ...fallback, previous, before, warningsOnly: true });
  }
  const full = sources[0]!;
  const hdl = full.previous.get("hdl_cholesterol");
  if (fallback && hdl?.flagged && hdl.row === full.latest.get("hdl_cholesterol")?.row) {
    const prior = fallback.before.get("insulin_resistance");
    const condition = prior?.matched.find(({ unit }) => unit === "ratio");
    if (condition && !flaggedMove(condition, fallback.previous, fallback.latest)) {
      const comparison = comparisonOf(condition, fallback.previous, fallback.latest);
      hdl.assessedRatioMove = directionOf(comparison) === "improving";
    }
  }
  const current = new Map<string, PatternTrend>();
  const cleared = new Map<string, PatternTrend>();
  const clearance = new Map<string, ReturnType<typeof clearanceReadings>>();

  // Prefer full-history matches, but preserve worsening detected within either history.
  for (const source of sources) {
    const { matches, before, latest, previous } = source;
    for (const match of matches) {
      const selected = current.get(match.key);
      const prior = before.get(match.key);
      const ownChange = prior ? changeOf(match, prior, latest, previous, hasGap) : "new";
      if (selected) {
        if (ownChange === "worsening") selected.change = "worsening";
        continue;
      }
      const earlier = full.before.get(match.key);
      let change: PatternChange | null = hasPrevious ? ownChange : null;
      if (source !== full && earlier && change !== "worsening") {
        change = changeOf(match, earlier, latest, full.previous, hasGap);
      }
      current.set(match.key, { ...withReports(match, latest), change });
    }
  }

  const continuing = new Set(current.keys());
  for (const { before, latest, previous, partial, warningsOnly, matches } of sources) {
    const withoutFlags = warningsOnly ? undefined : matchesWithoutNewFlags(previous, latest);
    for (const match of before.values()) {
      const selected = current.get(match.key);
      const stillMatches = continuing.has(match.key);
      if (!stillMatches && selected?.change === "worsening") continue;
      const activeMatch = matches.find(({ key }) => key === match.key);
      if (activeMatch && selected?.change !== "worsening") continue;
      const remaining = activeMatch?.matched ?? partial.get(match.key);
      if (!remaining) continue;
      const held = new Set(remaining.map(({ name }) => name));
      const exited = match.matched.filter((item) => !held.has(item.name));
      const crossed = new Set(
        exited.flatMap((item) =>
          crossedReadings(match.key, item, previous, latest, remaining.length > 0),
        ),
      );
      const improved = exited.some(
        (item) => !crossed.has(item) && improvedOnExit(item, previous, latest),
      );
      const matched = [...new Set([...exited, ...crossed])]
        .filter((item) => {
          if (crossed.has(item)) return true;
          const from = previous.get(item.markerKey)!.row;
          const to = latest.get(item.markerKey)!.row;
          if (from.status === "optimal" || to.status === "optimal") return false;
          return (
            (stillMatches ||
              storedDeviation(from, from.value) < 0 === storedDeviation(to, to.value) < 0) &&
            exitDirection(item, previous, latest) === "worsening"
          );
        })
        .map((item) => ({ ...item, value: latest.get(item.markerKey)!.row.value }));
      if (matched.length) {
        const warning = withReports({ ...match, matched }, latest);
        if (selected && stillMatches) {
          selected.change = "worsening";
          for (const item of warning.matched) {
            if (!selected.matched.some(({ name }) => name === item.name)) {
              selected.matched.push(item);
            }
          }
        } else {
          current.set(match.key, {
            ...warning,
            change: "worsening",
            ...(crossed.size && { crossedRange: true }),
          });
        }
      } else if (selected || warningsOnly) {
        continue;
      } else if (withoutFlags?.has(match.key) || !improved) {
        current.set(match.key, { ...withReports(match, previous), change: "stable" });
      } else if (!cleared.has(match.key)) {
        const trend = { ...withReports(match, previous), change: "cleared" as const };
        const prior = previous.get("ferritin")?.flagged ? withFerritinWarning(trend) : trend;
        cleared.set(match.key, prior);
        if (onClearance) clearance.set(match.key, clearanceReadings(match.key, previous, latest));
      }
    }
  }
  const sugar = current.get("prediabetes") ?? cleared.get("prediabetes");
  if (sugar) {
    applyBloodSugarRisk(sugar, assessed);
    if (sugar.bloodSugarRisk) current.set(sugar.key, sugar);
  }
  for (const trend of priorTrends) {
    if (trend.change === "improving" || trend.change === "cleared") continue;
    if (trend.change !== "worsening" && current.get(trend.key)?.change === "worsening") continue;
    current.set(trend.key, trend);
  }
  const active = [...current.values()];
  const withheldFreeT4 = full.latest.get("free_t4")?.flagged;
  const withheldFerritin = full.latest.get("ferritin")?.flagged;
  for (const trend of active) {
    if (trend.crossedRange || trend.bloodSugarRisk || withheldFreeT4 || withheldFerritin) {
      Object.assign(trend, patternText(trend, "en", [], withheldFreeT4, withheldFerritin));
    }
  }
  active.sort((a, b) => Number(b.severity === "risk") - Number(a.severity === "risk"));
  const finalClearances = [...cleared.values()].filter(({ key }) => !current.has(key));
  for (const { key } of finalClearances) onClearance?.(key, clearance.get(key)!);
  return [...active, ...finalClearances];
}
