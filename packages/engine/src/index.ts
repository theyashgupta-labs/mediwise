import { computeDerived, countsInScore, derived } from "./catalog/index.js";
import { adultAge } from "./catalog/range.js";
import { deriveMarkers } from "./derived.js";
import { buildFollowUps, findUnmeasured } from "./follow-ups.js";
import { type Normalised, normaliseValues, round } from "./normalise.js";
import { buildDoctorQuestions, runPatterns } from "./patterns/run-patterns.js";
import { rankMoveFirst, toMoveFirst } from "./rank.js";
import { scorePanel } from "./score.js";
import { assess } from "./status.js";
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

export function assessReport(input: EngineInput) {
  const { normalised, unmapped, repeats } = normaliseValues(input.values);
  const assessed = normalised.map((item) => assess(item, input.profile));
  const derivedResults = deriveMarkers(assessed, input.profile);
  const patterns = runPatterns({
    markers: assessed.map(({ result }) => result),
    derived: derivedResults,
  });
  for (const [i, kept] of assessed.entries()) {
    if (!kept.unreadableLabRange || kept.result.status !== "unknown") continue;
    for (const [j, repeat] of repeats.entries()) {
      if (repeat.entry.key !== kept.entry.key) continue;
      const candidate = assess(repeat, input.profile);
      if (candidate.result.status !== "risk") continue;
      assessed[i] = candidate;
      repeats[j] = normalised[i]!;
      normalised[i] = repeat;
      break;
    }
  }
  const scored = assessed.filter(({ entry }) => countsInScore(entry));
  const moveFirst = rankMoveFirst(scored);
  const unmeasured = input.profile.ageYears < adultAge ? [] : findUnmeasured(assessed);
  const results = assessed.map(({ result }) => result);
  const studies = normaliseValues(input.measurements ?? []);
  const extra = [...repeats, ...studies.normalised, ...studies.repeats];
  const bodyMass = bmiReadings([...normalised, ...extra], input.profile);
  const readings = extra
    .filter(({ entry }) => !countsInScore(entry) && entry.ranges.length > 0)
    .map((item) => assess(item, input.profile).result);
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
      extra
        .filter(
          ({ entry, unreadableLabRange }) =>
            unreadableLabRange ||
            countsInScore(entry) ||
            "formula" in entry ||
            /\bratio\b/i.test(entry.name),
        )
        .map((item) => assess(item, input.profile)),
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
  return values.map((value) => {
    const { normalised } = normaliseValues([value]);
    const [item] = normalised;
    return item && value.markerKey === item.entry.key ? assess(item, profile).result : undefined;
  });
}

export * from "./catalog/index.js";
export { mergeEcg, otherEcgReadings } from "./ecg.js";
export * from "./printed-check.js";
export { isPopulationRow, joinWrappedNames } from "./printed-names.js";
export { isReversedRange, normaliseUnit, toCanonical } from "./normalise.js";
export {
  hasUncheckedPages,
  hasUnreadableLabRanges,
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
export { deviation, matchRange, storedDeviation, trendDirection } from "./status.js";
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
