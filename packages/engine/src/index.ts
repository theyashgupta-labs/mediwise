import { computeDerived, countsInScore, derived } from "./catalog/index.js";
import { adultAge } from "./catalog/range.js";
import { deriveMarkers } from "./derived.js";
import { buildFollowUps, findUnmeasured } from "./follow-ups.js";
import { type Normalised, normaliseValues, round } from "./normalise.js";
import { buildDoctorQuestions, runPatterns } from "./patterns/run-patterns.js";
import { rankMoveFirst, toMoveFirst } from "./rank.js";
import { scorePanel } from "./score.js";
import { assess, type Assessed, whiteCellRank } from "./status.js";
import type {
  EngineInput,
  EngineOutput,
  EngineProfile,
  EngineValue,
  MarkerResult,
} from "./types.js";
import { doctorAdvice, writeVerdict } from "./verdict.js";

const bmi = derived.find(({ key }) => key === "bmi")!;

function bmiReadings(items: Normalised[], profile: EngineProfile) {
  const heights = new Set<number>();
  const weights = new Set<number>();
  let heightCount = 0;
  let weightCount = 0;
  const printed: number[] = [];
  let unchecked = false;
  const results: MarkerResult[] = [];
  for (const { entry, value, canonical } of items) {
    if (entry.key === "bmi" && canonical && typeof value === "number" && Number.isFinite(value)) {
      printed.push(value);
    }
    if (entry.key !== "height" && entry.key !== "weight") continue;
    if (!String(value).trim()) continue;
    if (!canonical || typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      unchecked = true;
    } else {
      const values = entry.key === "height" ? heights : weights;
      if (values.has(value)) continue;
      values.add(value);
    }
    if (entry.key === "height") heightCount++;
    else weightCount++;
  }
  const singlePair = heightCount === 1 && weightCount === 1;
  if (!heightCount || !weightCount || (singlePair && printed.length && unchecked)) {
    return { results, unchecked: false };
  }
  if (heights.size > 1 && Math.max(...weights) - Math.min(...weights) > 0.5) {
    return { results, unchecked: true };
  }
  for (const height of heights) {
    for (const weight of weights) {
      const raw = computeDerived(bmi, { height, weight });
      if (raw === undefined || !Number.isFinite(raw)) {
        unchecked = true;
        continue;
      }
      const value = round(raw, bmi.precision);
      if (singlePair && printed.some((reading) => Math.abs(reading - value) <= 0.5)) continue;
      results.push(assess({ entry: bmi, value, unit: bmi.unit, canonical: true }, profile).result);
    }
  }
  return { results, unchecked };
}

/**
 * Turns a profile and extracted values into statuses, score, ranking, follow-ups and the unmeasured list.
 *
 * @remarks
 * Pure: no I/O and no clock, so the same input always gives the same output.
 */
export function runEngine(input: EngineInput): EngineOutput {
  return assessReport(input).output;
}

function uncheck(result: MarkerResult) {
  result.status = "unknown";
  result.calibrated = null;
  result.deviation = 0;
}

function guardPrinted(rows: Assessed[], nonOptimal = new Set<string>()) {
  const printedKeys = new Set<string>();
  for (const { result, printed } of rows) {
    if (printed) printedKeys.add(result.markerKey);
    if (result.status !== "optimal") nonOptimal.add(result.markerKey);
  }
  for (const { result, printed } of rows) {
    if (printed && result.status === "optimal" && nonOptimal.has(result.markerKey)) uncheck(result);
  }
  return printedKeys;
}

/** Check printed flags across the entire lab panel before choosing one result per marker. */
function assessLabs(input: EngineInput, studyReadings: Assessed[]) {
  const { normalised, unmapped, repeats, doubtfulUnmapped } = normaliseValues(input.values);
  const abnormal = (result: MarkerResult) => result.status === "watch" || result.status === "risk";
  const evaluate = (
    item: Normalised,
    primary?: { whiteCell: Normalised["whiteCell"]; result: MarkerResult },
  ) => {
    const row = assess(item, input.profile);
    const qualifiedRepeat = item.whiteCell?.qualified && primary?.whiteCell?.qualified === false;
    const canPromote =
      !item.printed &&
      item.whiteCell?.qualified === false &&
      primary?.whiteCell?.qualified === false;
    const hiddenFlag = abnormal(row.result)
      ? primary && !abnormal(primary.result) && !canPromote
      : item.doubtfulRange ||
        (row.result.status === "optimal" && row.result.calibrated?.source === "lab");
    return {
      ...row,
      whiteCell: item.whiteCell,
      hiddenFlag: item.whiteCell?.qualified || hiddenFlag,
      qualifiedRepeat,
    };
  };
  const assessed = normalised.map((item) => evaluate(item));
  const positions = new Map(assessed.map(({ entry }, index) => [entry.key, index]));
  const repeated = repeats.map((item) => evaluate(item, assessed[positions.get(item.entry.key)!]));
  const whiteCells = new Map<number, MarkerResult>();
  const all = [...assessed, ...repeated];
  const unconfirmedCounts = new Set<string>();
  const firstUnmoved = new Map<string, MarkerResult["status"]>();
  for (const { whiteCell, result } of all) {
    if (whiteCell?.unconfirmedCount) unconfirmedCounts.add(whiteCell.unconfirmedCount);
    if (!whiteCell || whiteCell.moved || firstUnmoved.has(result.markerKey)) continue;
    firstUnmoved.set(result.markerKey, result.status);
  }
  const flagged =
    doubtfulUnmapped ||
    all.some(({ hiddenFlag }) => hiddenFlag) ||
    input.measurements?.some(({ doubtfulRange }) => doubtfulRange);
  for (const { whiteCell, result, qualifiedRepeat } of all) {
    if (!whiteCell) continue;
    if (result.status === "optimal" && firstUnmoved.get(result.markerKey) === "unknown") {
      uncheck(result);
    }
    if (qualifiedRepeat) {
      const stored = { ...result };
      uncheck(stored);
      whiteCells.set(whiteCell.index, stored);
      continue;
    }
    if (
      whiteCell.moved &&
      result.status === "optimal" &&
      (flagged ||
        unconfirmedCounts.has(result.markerKey) ||
        !result.labRange ||
        result.calibrated?.source === "lab")
    ) {
      uncheck(result);
    }
    whiteCells.set(whiteCell.index, result);
  }
  function promote(position: number, index: number) {
    const candidate = repeated[index]!;
    repeated[index] = assessed[position]!;
    assessed[position] = candidate;
    const original = normalised[position]!;
    normalised[position] = repeats[index]!;
    repeats[index] = original;
    if (candidate.whiteCell) whiteCells.set(candidate.whiteCell.index, candidate.result);
  }
  for (const [index, row] of repeated.entries()) {
    if (!row.whiteCell || row.whiteCell.qualified || row.printed) continue;
    const key = row.entry.key;
    const position = positions.get(key)!;
    const kept = assessed[position]!;
    if (kept.whiteCell?.qualified) continue;
    if (whiteCellRank(key, row.result) > whiteCellRank(key, kept.result)) {
      promote(position, index);
    }
  }
  for (const result of whiteCells.values()) {
    if (result.status !== "optimal") unconfirmedCounts.add(result.markerKey);
  }
  const printedKeys = guardPrinted([...all, ...studyReadings], unconfirmedCounts);
  /** Keep derived values and patterns based on the readings selected before risk promotion. */
  const derivedResults = deriveMarkers(assessed, input.profile, printedKeys);
  const patterns = runPatterns({
    markers: assessed.map(({ result }) => result),
    derived: derivedResults,
  });
  for (const [i, kept] of assessed.entries()) {
    if (!kept.unreadableLabRange || kept.result.status !== "unknown") continue;
    for (const [j, repeat] of repeated.entries()) {
      if (repeat.printed || repeat.entry.key !== kept.entry.key || repeat.result.status !== "risk")
        continue;
      promote(i, j);
      break;
    }
  }
  return {
    assessed,
    repeated,
    whiteCells,
    normalised,
    repeats,
    unmapped,
    derivedResults,
    patterns,
  };
}

export function assessReport(input: EngineInput) {
  const studies = normaliseValues(input.measurements ?? []);
  const measurements = [...studies.normalised, ...studies.repeats];
  const studyReadings = measurements.map((item) => assess(item, input.profile));
  const {
    assessed,
    repeated,
    whiteCells,
    normalised,
    repeats,
    unmapped,
    derivedResults,
    patterns,
  } = assessLabs(input, studyReadings);
  const scored = assessed.filter(({ entry }) => countsInScore(entry));
  const moveFirst = rankMoveFirst(scored);
  const unmeasured = input.profile.ageYears < adultAge ? [] : findUnmeasured(assessed);
  const results = assessed.map(({ result }) => result);
  const bodyMass = bmiReadings([...normalised, ...repeats, ...measurements], input.profile);
  const extra = [...repeated, ...studyReadings];
  const readings = extra
    .filter(({ entry }) => !countsInScore(entry) && entry.ranges.length > 0)
    .map(({ result }) => result);
  const additional = [...readings, ...bodyMass.results];
  const output: EngineOutput = {
    markers: results,
    derived: derivedResults,
    unmapped,
    score: scorePanel(scored),
    verdict: writeVerdict(
      assessed,
      derivedResults,
      moveFirst[0],
      unmapped.length,
      additional,
      extra.filter(
        ({ entry, unreadableLabRange }) =>
          unreadableLabRange ||
          countsInScore(entry) ||
          "formula" in entry ||
          /\bratio\b/i.test(entry.name),
      ),
      bodyMass.unchecked,
      input.uncheckedStudyPages,
    ),
    moveFirst: moveFirst.map(toMoveFirst),
    followUps: buildFollowUps(scored, unmeasured),
    unmeasured: unmeasured.map(({ key, name, description }) => ({
      markerKey: key,
      name,
      description,
    })),
    patterns,
    doctorQuestions: buildDoctorQuestions(results, patterns),
  };
  if (output.verdict.includes(doctorAdvice)) {
    for (const { entry, result } of assessed) {
      if (!countsInScore(entry) && result.status === "watch") additional.push(result);
    }
  }
  const derivedBmi = derivedResults.find(({ markerKey }) => markerKey === "bmi");
  return {
    output,
    whiteCells,
    readings: additional.filter(
      (result) =>
        result.markerKey !== "bmi" ||
        result.value !== derivedBmi?.value ||
        result.status !== derivedBmi?.status,
    ),
  };
}

/**
 * Gives keyed measurements, such as ECG values or scan sizes, a status from the catalog or the printed range.
 *
 * @remarks
 * Pure like `runEngine`. A key the catalog does not hold, or a unit it cannot convert, comes back with no result.
 */
export function assessMeasurements(values: EngineValue[], profile: EngineProfile) {
  const rows = values.map((value) => {
    const { normalised } = normaliseValues([value]);
    const [item] = normalised;
    return item && value.markerKey === item.entry.key ? assess(item, profile) : undefined;
  });
  guardPrinted(rows.filter((row) => row !== undefined));
  return rows.map((row) => row?.result);
}

export * from "./catalog/index.js";
export { mergeEcg, otherEcgReadings } from "./ecg.js";
export * from "./printed-check.js";
export { isPopulationRow, joinWrappedNames } from "./printed-names.js";
export {
  fitUnit,
  isReversedRange,
  isWhiteCell,
  normaliseUnit,
  round,
  toCanonical,
  toCanonicalPrinted,
} from "./normalise.js";
export {
  hasUncheckedPages,
  hasUnreadableLabRanges,
  studyPageWarning,
  uncheckedVerdict,
  verdictCaveats,
  withPageWarning,
} from "./verdict.js";
export { rankMoveFirst } from "./rank.js";
export {
  type AttentionAlert,
  type AttentionGroup,
  type AttentionItem,
  type AttentionMarker,
  type AttentionVisit,
  buildAttention,
} from "./attention.js";
export { retestDueDate } from "./retest.js";
export { doctorLine, type TrendSuggestionInput, trendSuggestion } from "./suggestion.js";
export { buildSuggestions } from "./suggestions.js";
export { coverageCap, sameScoreScale, scoreFormula } from "./score.js";
export {
  deviation,
  matchRange,
  showExtraWhiteCell,
  storedDeviation,
  trendDirection,
  whiteCellRank,
} from "./status.js";
export type * from "./types.js";
export {
  alertHeadline,
  alertHeadlineStart,
  buildFindings,
  maxDoctorQuestions,
  rankReportFindings,
  openFindingFallback,
  reopenedAlert,
  restoreMissingRisks,
  restoreStoredRepeats,
  restoreReportFindings,
  restoreStudyAlerts,
  reviewStoredAlert,
  storedFindingQuestion,
} from "./findings.js";
export { hedgeStoredFinding, hedgeStoredQuestion, scanClaim } from "./stored-links.js";
export {
  daysBetween,
  modality,
  modalityWords,
  openQuestions,
  repeatMarkerDays,
  repeatStudyDays,
  repeatsMarker,
  repeatGap,
  sameStudy,
  settleFinding,
  typicalGapDays,
} from "./sequence.js";
export {
  buildEpisode,
  type Episode,
  episodeMinVisits,
  episodeWindowDays,
  type EpisodeVisit,
  proposeEpisode,
} from "./episode.js";
export { patterns } from "./patterns/catalog.js";
export {
  buildPatternTrends,
  type PatternChange,
  type PatternTrend,
} from "./patterns/pattern-trends.js";
export { alertKeys } from "./patterns/study-alerts.js";
export { side, sites } from "./patterns/study-sites.js";
export {
  categoryLabel,
  localizeAlertText,
  localizeFollowUp,
  localizeSharedText,
  localizeVerdict,
  noMarkersChecked,
  reportVerdict,
} from "./localize.js";
export { hindiReviewMarkdown } from "./catalog/review.js";
