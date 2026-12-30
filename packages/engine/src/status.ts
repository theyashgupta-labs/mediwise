import { urgentLimits } from "./catalog/advice.js";
import type { Direction, Marker, Range, TextRule } from "./catalog/index.js";
import {
  assessed,
  heldCountKey,
  isCountMarker,
  isPrintedSpelling,
  isReversedRange,
  isWhiteCell,
  type Normalised,
  round,
  sameScale,
} from "./normalise.js";
import type {
  CalibratedRange,
  EngineProfile,
  LabRange,
  MarkerResult,
  MarkerStatus,
  TrendDirection,
  VisitMarker,
} from "./types.js";

export type Assessed = {
  entry: Marker;
  result: MarkerResult;
  printed?: boolean;
  flagged?: boolean;
  unreadableLabRange?: boolean;
};

function specificity(range: Range): number {
  const aged = range.ageMin !== undefined || range.ageMax !== undefined;
  return (range.ancestry ? 4 : 0) + (range.sex ? 2 : 0) + (aged ? 1 : 0);
}

/**
 * Picks the most specific range that applies to the profile.
 *
 * @remarks
 * Ancestry outranks sex, and sex outranks age, so a South Asian range replaces the general one.
 */
export function selectRange(entry: Marker, profile: EngineProfile): Range | undefined {
  let best: Range | undefined;
  for (const range of entry.ranges) {
    const applies =
      (range.sex === undefined || range.sex === profile.sex) &&
      (range.ancestry === undefined || range.ancestry === profile.ancestry) &&
      (range.ageMin ?? 0) <= profile.ageYears &&
      profile.ageYears < (range.ageMax ?? Infinity);
    if (applies && (!best || specificity(range) > specificity(best))) best = range;
  }
  return best;
}

/**
 * Finds the catalog range that produced a stored row, so a page can show its watch band and source.
 *
 * @remarks
 * Ranges are matched on the stored optimal band and status, because age is not stored and the profile can change after the report.
 */
export function matchRange(
  entry: Marker,
  profile: Pick<EngineProfile, "sex" | "ancestry">,
  stored: { value: number; status: MarkerStatus; optimal: [number | null, number | null] },
): Range | undefined {
  const rank = (range: Range) =>
    ((range.sex === undefined || range.sex === profile.sex) &&
    (range.ancestry === undefined || range.ancestry === profile.ancestry)
      ? 8
      : 0) + specificity(range);
  let best: Range | undefined;
  for (const range of entry.ranges) {
    const [optimalLow, optimalHigh] = range.optimal;
    const [watchLow, watchHigh] = range.watch;
    const fits =
      optimalLow === stored.optimal[0] &&
      optimalHigh === stored.optimal[1] &&
      classify(stored.value, { optimalLow, optimalHigh, watchLow, watchHigh }) === stored.status;
    if (fits && (!best || rank(range) > rank(best))) best = range;
  }
  return best;
}

/**
 * Returns the calibrated range for a profile, falling back to the lab range.
 *
 * @remarks
 * The lab range has no watch band, so a value outside it is risk. A child or a profile with sex "other" often has no calibrated range.
 */
export function calibrate(
  entry: Marker,
  profile: EngineProfile,
  labRange?: LabRange,
): CalibratedRange | null {
  const range = selectRange(entry, profile);
  if (range) {
    const [optimalLow, optimalHigh] = range.optimal;
    const [watchLow, watchHigh] = range.watch;
    return { optimalLow, optimalHigh, watchLow, watchHigh, source: range.source };
  }
  if (labRange && (labRange.low !== null || labRange.high !== null)) {
    const { low, high } = labRange;
    return { optimalLow: low, optimalHigh: high, watchLow: low, watchHigh: high, source: "lab" };
  }
  return null;
}

function within(value: number, low: number | null, high: number | null): boolean {
  return (low === null || value >= low) && (high === null || value <= high);
}

/**
 * Rounds the signed distance to three decimals with an optional magnitude floor.
 *
 * @remarks
 * Equal bounds retain the original quotient.
 */
function roundedDistance(
  value: number,
  calibrated: Pick<CalibratedRange, "optimalLow" | "optimalHigh">,
  minMagnitude = 0,
): number {
  const { optimalLow: low, optimalHigh: high } = calibrated;
  const width = low !== null && high !== null ? high - low : Math.abs(low ?? high ?? 0) || 1;
  if (low !== null && value < low) {
    const distance = round((value - low) / width, 3);
    return width > 0 ? Math.min(-minMagnitude, distance) : distance;
  }
  if (high !== null && value > high) {
    const distance = round((value - high) / width, 3);
    return width > 0 ? Math.max(minMagnitude, distance) : distance;
  }
  return 0;
}

/**
 * Signed distance from the nearest optimal bound as a fraction of the optimal width.
 *
 * @remarks
 * A one-sided range has no width, so the distance is a fraction of the bound itself, or of 1 when that bound is 0.
 * For ordered or one-sided ranges, an out-of-range result has a magnitude of at least 0.001
 * so rounding preserves the sign that tells callers which side of the range the value is on.
 */
export function deviation(
  value: number,
  calibrated: Pick<CalibratedRange, "optimalLow" | "optimalHigh">,
): number {
  const distance = roundedDistance(value, calibrated, 0.001);
  const { optimalLow, optimalHigh } = calibrated;
  if (isReversedRange(optimalLow, optimalHigh)) {
    if (value < optimalHigh!) return -Math.max(0.001, Math.abs(distance));
    if (value > optimalLow!) return Math.max(0.001, Math.abs(distance));
  }
  return distance;
}

/**
 * Returns the urgent limit that a marker value crosses.
 *
 * @remarks
 * Urgent limits use the catalog scale, so only risk values in that unit or an equivalent printed spelling count.
 */
export function urgentLimit(
  item: { value: number | string | null; unit: string | null; status: MarkerStatus },
  entry: Marker,
) {
  const { value, unit, status } = item;
  if (typeof value !== "number" || status !== "risk") return;
  if (unit !== entry.unit && !isPrintedSpelling(entry, unit)) return;
  const limit = urgentLimits[entry.key];
  if (limit?.below && value < limit.below.value) return limit.below;
  if (limit?.above && value > limit.above.value) return limit.above;
}

/** Urgent values without a range must rank first. A finite magnitude survives JSON serialization. */
function urgentDeviation(markerKey: string, value: number): number {
  const limit = urgentLimits[markerKey];
  if (!limit) return 0;
  const distance = deviation(value, {
    optimalLow: limit.below?.value ?? null,
    optimalHigh: limit.above?.value ?? null,
  });
  return Math.sign(distance) * Number.MAX_SAFE_INTEGER;
}

type StoredRange = Pick<VisitMarker, "status" | "calibratedLow" | "calibratedHigh"> & {
  markerKey: string | null;
};

export function storedDeviation(row: StoredRange, value: number): number {
  const { calibratedLow: optimalLow, calibratedHigh: optimalHigh } = row;
  if (row.status === "risk" && isReversedRange(optimalLow, optimalHigh)) {
    if (value === optimalHigh) return -1;
    if (value === optimalLow) return 1;
  }
  if (row.markerKey && row.status === "risk" && optimalLow === null && optimalHigh === null) {
    return urgentDeviation(row.markerKey, value);
  }
  return deviation(value, { optimalLow, optimalHigh });
}

export function showExtraWhiteCell(row: {
  markerKey: string | null;
  status: MarkerStatus | null;
  value: number | null;
  labRangeLow: number | null;
  labRangeHigh: number | null;
}) {
  if (!row.markerKey || !isWhiteCell(row.markerKey) || typeof row.value !== "number") return false;
  if (row.status !== "optimal") return true;
  if (isReversedRange(row.labRangeLow, row.labRangeHigh)) return false;
  return (
    (row.labRangeLow != null && row.value < row.labRangeLow) ||
    (row.labRangeHigh != null && row.value > row.labRangeHigh)
  );
}

/** Keep distance within a single status band so even a large deviation cannot outrank a risk. */
export function whiteCellRank(
  key: string | null,
  row: {
    status: MarkerStatus | null;
    value: number | string | null;
    deviation?: number;
    calibratedLow?: number | null;
    calibratedHigh?: number | null;
  },
) {
  if (!key || !isWhiteCell(key) || !row.status || row.status === "unknown") return 0;
  const band = row.status === "risk" ? 3 : row.status === "watch" ? 2 : 1;
  const distance =
    row.deviation ??
    (typeof row.value === "number"
      ? storedDeviation(
          {
            markerKey: key,
            status: row.status,
            calibratedLow: row.calibratedLow ?? null,
            calibratedHigh: row.calibratedHigh ?? null,
          },
          row.value,
        )
      : 0);
  return band - 1 / (2 + Math.abs(distance));
}

/** Checks whether the displayed values agree or their difference rounds to zero. */
export function roundsToNoChange(previous: number, latest: number, precision: number) {
  if (previous.toFixed(precision) === latest.toFixed(precision)) return true;
  const delta = Number((latest - previous).toFixed(4));
  return Number(delta.toFixed(precision)) === 0;
}

/**
 * Tells whether the last move of a marker is good, bad or none, from the catalog direction.
 *
 * @remarks
 * A marker improves when it moves closer to its optimal range, so a move inside the range is stable. The catalog direction decides only when there is no optimal range.
 * A change that rounds to zero at the marker precision is stable.
 */
export function trendDirection(
  direction: Direction,
  previous: number,
  latest: number,
  precision: number,
  optimal: { low: number | null; high: number | null },
): TrendDirection {
  if (roundsToNoChange(previous, latest, precision)) return "stable";
  const unbounded = optimal.low === null && optimal.high === null;
  if (unbounded && direction === "high_is_bad")
    return latest < previous ? "improving" : "worsening";
  if (unbounded && direction === "low_is_bad") return latest > previous ? "improving" : "worsening";
  if (unbounded) return "stable";
  const range = { optimalLow: optimal.low, optimalHigh: optimal.high };
  const before = Math.abs(roundedDistance(previous, range));
  const after = Math.abs(roundedDistance(latest, range));
  if (isReversedRange(optimal.low, optimal.high)) return after > before ? "worsening" : "stable";
  if (
    optimal.low !== null &&
    optimal.high !== null &&
    ((previous < optimal.low && latest > optimal.high) ||
      (previous > optimal.high && latest < optimal.low))
  )
    return "worsening";
  if (after === before) return "stable";
  return after < before ? "improving" : "worsening";
}

/** A one-sided range can miss an urgent limit on the other side on the catalog scale. */
export function rowTrendDirection(
  entry: Marker,
  previous: number,
  latest: number,
  row: Pick<VisitMarker, "unit" | "calibratedLow" | "calibratedHigh"> & {
    status: MarkerStatus | null;
  },
  optimal = { low: row.calibratedLow, high: row.calibratedHigh },
  history?: { baseline: typeof row; skipped: (typeof row)[] },
): TrendDirection {
  if (row.status === "risk" && sameScale(entry, row.unit, entry.unit)) {
    const limit = urgentLimits[entry.key];
    if (limit && !roundsToNoChange(previous, latest, entry.precision)) {
      const low = limit.below?.value ?? -Infinity;
      const high = limit.above?.value ?? Infinity;
      if ((latest < low && latest < previous) || (latest > high && latest > previous))
        return "worsening";
    }
  }
  const direction = trendDirection(entry.direction, previous, latest, entry.precision, optimal);
  if (direction !== "improving") return direction;
  if (sameScale(entry, row.unit, entry.unit)) {
    const sexes = new Set(entry.ranges.map(({ sex }) => sex));
    const shared = sexes.has(undefined) || (sexes.has("male") && sexes.has("female"));
    if (latest > previous && optimal.high === null && shared) {
      const highs = entry.ranges.flatMap(({ watch }) => watch[1] ?? []);
      if (highs.length && latest > Math.max(...highs)) return "worsening";
    }
    if (latest < previous) {
      const lows = entry.ranges.flatMap(({ watch }) => watch[0] ?? []);
      const hasLow = optimal.low !== null && optimal.low > 0;
      const floor = hasLow
        ? urgentLimits[entry.key]?.below?.value
        : shared
          ? Math.min(...lows)
          : undefined;
      if (lows.length && floor !== undefined && latest < floor) return "worsening";
    }
  }
  const status = row.status === "unknown" ? null : row.status;
  if (heldCountKey({ ...row, status, markerKey: entry.key, value: latest })) return "stable";
  if (
    entry.category === "vitals" &&
    (row.status === null || row.status === "unknown") &&
    row.calibratedLow === null &&
    row.calibratedHigh === null &&
    optimal.low === null &&
    optimal.high === null &&
    entry.ranges.length > 0
  )
    return "stable";
  if (isPrintedSpelling(entry, row.unit) && !assessed(row)) return "stable";
  if (!history) return direction;
  const { baseline, skipped } = history;
  if (isPrintedSpelling(entry, baseline.unit) && !assessed(baseline) && assessed(row)) {
    return "stable";
  }
  if (
    skipped.some(
      (point) =>
        !assessed(point) &&
        sameScale(entry, point.unit, row.unit) &&
        (isPrintedSpelling(entry, point.unit) || isPrintedSpelling(entry, row.unit)),
    )
  ) {
    return "stable";
  }
  return direction;
}

/** Finds the first catalog text rule that matches a printed text result. */
export function findTextRule(entry: Marker, text: string): TextRule | undefined {
  return entry.textRules?.find(({ pattern }) => new RegExp(pattern, "i").test(text.trim()));
}

/**
 * Reads a text result's status from the marker's text rules.
 *
 * @remarks
 * Text that no rule matches is unknown, so a printed word never adds to the score by accident.
 */
function textStatus(entry: Marker, text: string): MarkerStatus {
  return findTextRule(entry, text)?.status ?? "unknown";
}

function classify(
  value: number,
  bands: Pick<CalibratedRange, "optimalLow" | "optimalHigh" | "watchLow" | "watchHigh">,
): MarkerStatus {
  if (within(value, bands.optimalLow, bands.optimalHigh)) return "optimal";
  return within(value, bands.watchLow, bands.watchHigh) ? "watch" : "risk";
}

/** Gives a normalised value its calibrated range, status and deviation. */
export function assess(item: Normalised, profile: EngineProfile): Assessed {
  const { entry, unit, labRange, outsideLabRange } = item;
  let { value } = item;
  let calibrated = item.canonical ? calibrate(entry, profile, labRange) : null;
  if (
    item.whiteCell?.moved &&
    unit === "10^3/µL" &&
    calibrated?.source === "lab" &&
    ((calibrated.optimalLow ?? 0) > 100 || (calibrated.optimalHigh ?? 0) > 100)
  ) {
    calibrated = null;
  }
  const unreadable =
    item.unreadableLabRange && !(item.canonical ? calibrated : selectRange(entry, profile));
  let status: MarkerStatus = typeof value === "string" ? textStatus(entry, value) : "unknown";
  let offset = 0;
  if (calibrated && typeof value === "number") {
    status = classify(value, calibrated);
    if (item.outsidePrintedRange && status === "optimal") {
      status = "unknown";
      calibrated = null;
    } else if (item.printed && status === "optimal") {
      const count = isCountMarker(entry.key);
      if (
        !labRange ||
        (count && calibrated.source === "lab") ||
        (item.doubtfulRange && !item.flagged)
      ) {
        status = "unknown";
        if (calibrated.source === "lab" || !count) calibrated = null;
      } else if (item.flagged || calibrated.source === "lab") {
        status = "unknown";
      }
    }
    if (calibrated) offset = deviation(value, calibrated);
  } else if (item.canonical && typeof value === "number") {
    offset = urgentDeviation(entry.key, value);
    if (offset !== 0) {
      status = "risk";
    } else if (outsideLabRange) {
      const { low, high } = outsideLabRange;
      value = outsideLabRange.value;
      status = "risk";
      calibrated = {
        optimalLow: low,
        optimalHigh: high,
        watchLow: low,
        watchHigh: high,
        source: "lab",
      };
      offset = storedDeviation(
        { markerKey: entry.key, status, calibratedLow: low, calibratedHigh: high },
        value,
      );
    }
  }
  return {
    entry,
    ...(item.printed && { printed: true }),
    ...(unreadable && { unreadableLabRange: true }),
    result: {
      markerKey: entry.key,
      value,
      unit,
      status,
      calibrated,
      ...(labRange && { labRange }),
      deviation: offset,
    },
  };
}
