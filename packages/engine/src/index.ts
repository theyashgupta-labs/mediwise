import { computeDerived, countsInScore, derived, withFreeT4Warning } from "./catalog/index.js";
import { adultAge } from "./catalog/range.js";
import { withFerritinWarning } from "./catalog/text.js";
import { deriveMarkers } from "./derived.js";
import { buildFollowUps, findUnmeasured } from "./follow-ups.js";
import {
  isBloodSample,
  isCountMarker,
  type Normalised,
  normaliseValues,
  round,
} from "./normalise.js";
import { buildDoctorQuestions, runPatterns } from "./patterns/run-patterns.js";
import { rankMoveFirst, toMoveFirst } from "./rank.js";
import { scorePanel } from "./score.js";
import { assess, type Assessed, urgentLimit, whiteCellRank } from "./status.js";
import type {
  EngineInput,
  EngineOutput,
  EngineProfile,
  EngineValue,
  MarkerResult,
} from "./types.js";
import { doctorAdvice, urgentWithoutRange, writeVerdict } from "./verdict.js";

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

/**
 * Withholds an optimal status when the lab flagged the marker.
 *
 * @remarks
 * Changing only the status preserves the stored bounds and the direction of the trend.
 */
function applyLabFlag(result: MarkerResult, flaggedKeys: Set<string>) {
  if (result.status === "optimal" && flaggedKeys.has(result.markerKey)) result.status = "unknown";
}

function abnormal(result: MarkerResult) {
  return result.status === "watch" || result.status === "risk";
}

function normaliseForProfile(
  values: EngineValue[],
  profile: EngineProfile,
  omitted?: ReadonlySet<number>,
) {
  return normaliseValues(values, (item) => abnormal(assess(item, profile).result), omitted);
}

function sameReading(a: MarkerResult, b: MarkerResult) {
  return typeof a.value === "number" && a.value === b.value && a.unit === b.unit;
}

function urgentDistance({ entry, result }: Assessed) {
  const limit = urgentLimit(result, entry);
  return limit && typeof result.value === "number" ? Math.abs(result.value - limit.value) : 0;
}

const severity = { unknown: 0, optimal: 1, watch: 2, risk: 3 };

function calculate(rows: Assessed[], profile: EngineProfile, readings: MarkerResult[]) {
  const derivedResults = deriveMarkers(rows, profile);
  const patterns = runPatterns(
    { markers: rows.map(({ result }) => result), derived: derivedResults },
    readings,
  );
  return { derivedResults, patterns };
}

/**
 * Keeps the worse derived status and all matched patterns.
 *
 * @remarks
 * Promoting a repeat can reveal a warning or hide one from the first reading.
 */
function mergeCalculations(
  first: ReturnType<typeof calculate>,
  listed: ReturnType<typeof calculate>,
  afterTakeover = false,
) {
  const results = new Map(first.derivedResults.map((result) => [result.markerKey, result]));
  for (const result of listed.derivedResults) {
    const previous = results.get(result.markerKey);
    if (
      !previous ||
      severity[result.status] > severity[previous.status] ||
      (afterTakeover &&
        severity[result.status] === severity[previous.status] &&
        Math.abs(result.deviation) > Math.abs(previous.deviation))
    ) {
      results.set(result.markerKey, result);
    }
  }
  const matches = new Map(first.patterns.map((pattern) => [pattern.key, pattern]));
  for (const pattern of listed.patterns) {
    if (!matches.has(pattern.key)) matches.set(pattern.key, pattern);
  }
  return {
    derivedResults: [...results.values()],
    patterns: [...matches.values()].sort((a, b) => severity[b.severity] - severity[a.severity]),
  };
}

const repeatPanels = new Set([
  "biochemistry",
  "clinical chemistry",
  "clinical biochemistry",
  "chemistry",
  "serum chemistry",
  "special chemistry",
  "immunochemistry",
  "immunoassays",
  "haematology",
  "hematology",
  "complete blood count",
  "cbc",
  "blood count",
  "haemogram",
  "hemogram",
  "differential count",
  "differential",
  "red cell indices",
  "lipid profile",
  "iron studies",
  "liver function test",
  "liver function tests",
  "liver enzymes",
  "hepatic enzymes",
  "renal profile",
  "renal panel",
  "renal function",
  "renal function test",
  "kidney function test",
  "mineral profile",
  "minerals",
  "vitamin profile",
  "electrolytes",
  "serum electrolytes",
  "metabolic panel",
  "basic metabolic panel",
  "thyroid profile",
  "hormones",
  "sugar tests",
  "blood sugar",
  "blood",
  "serum",
  "cardiac markers",
  "glycaemic markers",
  "bone health",
]);

function canTakeOver(current: EngineValue, repeat: EngineValue) {
  const name = (row: EngineValue) => row.rawName.trim().toLowerCase().replace(/\s+/g, " ");
  if (name(current) !== name(repeat) || !isBloodSample(repeat.rawName, repeat.panel)) return false;
  const panel = repeat.panel?.trim();
  if (!panel) return true;
  return repeatPanels.has(labelWords(panel.replace(/\([^()]*\)$/, "")));
}

const labelWords = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const fluidLabel =
  /^(?:(?:pleural|ascitic|peritoneal|pericardial|synovial|amniotic|cerebro ?spinal|body) fluid|fluid (?:pleural|ascitic|peritoneal|pericardial|synovial|amniotic|cerebro ?spinal|body)|csf|ascites)(?: (?:fluid|analysis|routine|examination|exam|study|report|test|hematocrit|hb))*$/;
const bloodOrUrine =
  /\b(?:blood|cbc|cbp|serum|plasma|ha?emogram|[av]bg|urine|urinary|urinalysis)\b/;

function knownFluid({ panel, rawName }: EngineValue, { name, aliases }: Assessed["entry"]) {
  const label = (text: string) => labelWords(text).replace(/\bc s f\b/g, "csf");
  const heading = label(panel ?? "");
  if (bloodOrUrine.test(heading)) return false;
  const raw = label(rawName);
  return [name, ...aliases]
    .map(labelWords)
    .some(
      (alias) =>
        !bloodOrUrine.test(alias) &&
        ((raw === alias && fluidLabel.test(heading)) ||
          (raw.startsWith(alias + " ") && fluidLabel.test(raw.slice(alias.length + 1))) ||
          (raw.endsWith(" " + alias) && fluidLabel.test(raw.slice(0, -alias.length - 1)))),
    );
}

/** Check printed flags across the entire lab panel before choosing one result per marker. */
function assessLabs(input: EngineInput, omitted?: ReadonlySet<number>) {
  const { normalised, unmapped, repeats, doubtfulUnmapped, flaggedUnmapped } = normaliseForProfile(
    input.values,
    input.profile,
    omitted,
  );
  const flaggedKeys = new Set<string>();
  const evaluate = (
    item: Normalised,
    primary?: { whiteCell: Normalised["whiteCell"]; result: MarkerResult },
  ) => {
    const row = assess(item, input.profile);
    if (item.heldFrom) flaggedKeys.add(item.heldFrom);
    if (item.flagged) {
      flaggedKeys.add(item.entry.key);
      row.flagged = true;
    }
    const qualifiedRepeat = item.whiteCell?.qualified && primary?.whiteCell?.qualified === false;
    const canPromote =
      item.whiteCell?.qualified === false && primary?.whiteCell?.qualified === false;
    const hiddenFlag = abnormal(row.result)
      ? (item.doubtfulRange && urgentWithoutRange(row.result)) ||
        (primary && !abnormal(primary.result) && !canPromote)
      : item.doubtfulRange ||
        (row.result.status === "optimal" && row.result.calibrated?.source === "lab");
    return {
      ...row,
      whiteCell: item.whiteCell,
      hiddenFlag: item.whiteCell?.qualified || (item.printed ? item.doubtfulRange : hiddenFlag),
      qualifiedRepeat,
    };
  };
  const assessed = normalised.map((item) => evaluate(item));
  const positions = new Map(assessed.map(({ entry }, index) => [entry.key, index]));
  const repeated = repeats.map((item) => evaluate(item, assessed[positions.get(item.entry.key)!]));
  const whiteCells = new Map<number, MarkerResult>();
  const all = [...assessed, ...repeated];
  const printedRisks = new Map<MarkerResult, MarkerResult>();
  for (const { entry, printed, result } of repeated) {
    if (printed && urgentLimit(result, entry)) printedRisks.set(result, { ...result });
    if (printed && isCountMarker(entry.key)) uncheck(result);
    const primary = assessed[positions.get(entry.key)!]!;
    if (result.status === "optimal" && (!printed || sameReading(primary.result, result))) continue;
    if (!primary.printed) continue;
    if (isCountMarker(entry.key)) {
      if (primary.result.status === "optimal") primary.result.status = "unknown";
      continue;
    }
    const conflictingLabReading =
      primary.result.status === "unknown" &&
      primary.result.calibrated?.source === "lab" &&
      !sameReading(primary.result, result);
    if (primary.result.status === "optimal" || conflictingLabReading) uncheck(primary.result);
  }
  const firstUnmoved = new Map<string, Assessed>();
  for (const row of all) {
    const { whiteCell, result } = row;
    if (!whiteCell || whiteCell.moved || firstUnmoved.has(result.markerKey)) continue;
    firstUnmoved.set(result.markerKey, row);
  }
  const printedFlag =
    flaggedUnmapped ||
    all.some(
      ({ flagged, printed, result }) =>
        flagged && (printed || !abnormal(result) || urgentWithoutRange(result)),
    );
  const flagged =
    doubtfulUnmapped ||
    all.some(({ hiddenFlag }) => hiddenFlag) ||
    input.measurements?.some(({ doubtfulRange }) => doubtfulRange);
  for (const { whiteCell, result, qualifiedRepeat } of all) {
    if (!whiteCell) continue;
    const guardOptimal = result.status === "optimal" && !flaggedKeys.has(result.markerKey);
    const first = firstUnmoved.get(result.markerKey);
    if (
      guardOptimal &&
      first?.result.status === "unknown" &&
      (whiteCell.qualified || !first.unreadableLabRange || !sameReading(first.result, result))
    ) {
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
      guardOptimal &&
      (flagged || !result.labRange || result.calibrated?.source === "lab")
    ) {
      uncheck(result);
    } else if (whiteCell.moved && printedFlag && guardOptimal) {
      result.status = "unknown";
    }
    whiteCells.set(whiteCell.index, result);
  }
  const promotedPrints = new Map<string, number>();
  function promote(position: number, index: number) {
    const candidate = repeated[index]!;
    repeated[index] = assessed[position]!;
    assessed[position] = candidate;
    const original = normalised[position]!;
    const selected = repeats[index]!;
    if (selected.printedIndex !== undefined) {
      promotedPrints.set(selected.entry.key, selected.printedIndex);
    }
    normalised[position] = selected;
    repeats[index] = original;
    if (candidate.whiteCell) whiteCells.set(candidate.whiteCell.index, candidate.result);
  }
  for (const [index, row] of repeated.entries()) {
    if (!row.whiteCell || row.whiteCell.qualified) continue;
    const key = row.entry.key;
    const position = positions.get(key)!;
    const kept = assessed[position]!;
    if (kept.whiteCell?.qualified) continue;
    if (whiteCellRank(key, row.result) > whiteCellRank(key, kept.result)) {
      promote(position, index);
    }
  }
  function bestRepeat(kept: Assessed, includePrinted = true) {
    let best = -1;
    for (const [j, repeat] of repeated.entries()) {
      if (repeat.entry.key !== kept.entry.key || (!includePrinted && repeat.printed)) continue;
      const { status } = repeat.result;
      if (status === "unknown" || (repeat.printed && status !== "risk")) continue;
      if (
        status === "optimal" &&
        (repeat.whiteCell?.qualified || !sameReading(kept.result, repeat.result))
      ) {
        continue;
      }
      if (best < 0 || severity[status] > severity[repeated[best]!.result.status]) best = j;
      if (status === "risk") break;
    }
    return best;
  }
  const readings = all.map(({ result }) => result);
  const first = calculate(assessed, input.profile, readings);
  let promoted = false;
  const promotedUrgent = new Set<MarkerResult>();
  const displaced: MarkerResult[] = [];
  for (const [i, kept] of assessed.entries()) {
    if (!kept.unreadableLabRange || kept.result.status !== "unknown") continue;
    const best = bestRepeat(kept);
    if (best < 0) continue;
    const selected = repeated[best]!;
    if (selected.printed && urgentLimit(selected.result, selected.entry)) {
      promotedUrgent.add(selected.result);
      if (countsInScore(kept.entry)) {
        const other = repeated[bestRepeat(kept, false)];
        if (other && abnormal(other.result)) displaced.push(other.result);
      }
    }
    promote(i, best);
    promoted = true;
  }
  for (const { printed, result } of repeated) {
    if (printed && !isCountMarker(result.markerKey)) uncheck(result);
  }
  let calculations = promoted
    ? mergeCalculations(first, calculate(assessed, input.profile, readings))
    : first;
  for (const [index, row] of repeated.entries()) {
    if (row.whiteCell) continue;
    const position = positions.get(row.entry.key)!;
    const kept = assessed[position]!;
    const risk = printedRisks.get(row.result);
    if (!risk && !urgentLimit(row.result, row.entry)) continue;
    const candidate = repeats[index]!.index;
    const current = normalised[position]!.index;
    if (!canTakeOver(input.values[current]!, input.values[candidate]!)) continue;
    if (risk) Object.assign(row.result, risk);
    if (urgentDistance(row) <= urgentDistance(kept)) continue;
    promotedPrints.set(row.entry.key, candidate);
    if (countsInScore(kept.entry) && abnormal(kept.result)) displaced.push(kept.result);
    promote(position, index);
    promotedUrgent.add(row.result);
  }
  if (promotedUrgent.size) {
    calculations = mergeCalculations(
      calculations,
      calculate(assessed, input.profile, readings),
      true,
    );
  }
  const affected = new Set(flaggedKeys);
  for (const result of calculations.derivedResults) {
    if (result.inputs.some((key) => affected.has(key))) affected.add(result.markerKey);
    applyLabFlag(result, affected);
  }
  for (const { result } of all) applyLabFlag(result, flaggedKeys);
  for (const result of whiteCells.values()) applyLabFlag(result, flaggedKeys);
  const uncheckedFerritin =
    assessed.some(({ result }) => result.markerKey === "ferritin" && result.status === "unknown") &&
    [...normalised, ...repeats].some(
      ({ entry, flag }) => entry.key === "ferritin" && (flag === "low" || flag === "abnormal"),
    );
  return {
    ...calculations,
    promotedUrgent,
    displaced,
    assessed,
    repeated,
    whiteCells,
    promotedPrints,
    flaggedKeys,
    normalised,
    repeats,
    unmapped,
    patterns: calculations.patterns.map((match) => {
      const thyroid = flaggedKeys.has("free_t4") ? withFreeT4Warning(match) : match;
      return uncheckedFerritin ? withFerritinWarning(thyroid) : thyroid;
    }),
  };
}

const isHemoglobin = ({ entry }: Normalised) => entry.key === "hemoglobin";

function assessReportLabs(input: EngineInput) {
  const main = assessLabs(input);
  const selected = main.normalised.find(isHemoglobin);
  if (!selected || !knownFluid(input.values[selected.index]!, selected.entry)) return main;

  const omitted = new Set<number>();
  for (const { entry, index } of [...main.normalised, ...main.repeats]) {
    if (entry.key === "hemoglobin" && knownFluid(input.values[index]!, entry)) omitted.add(index);
  }
  const filtered = assessLabs(input, omitted);
  const position = filtered.normalised.findIndex(isHemoglobin);
  const replacement = filtered.normalised[position];
  const status = filtered.assessed[position]?.result.status;
  if (!replacement?.canonical || !status || status === "unknown") return main;
  const row = input.values[replacement.index]!;
  if (!row.panel?.trim() || !Number.isFinite(row.value) || !canTakeOver(row, row)) return main;
  filtered.promotedPrints.set("hemoglobin", replacement.index);
  return filtered;
}

export function assessReport(input: EngineInput) {
  const {
    assessed,
    repeated,
    whiteCells,
    promotedPrints,
    flaggedKeys,
    normalised,
    repeats,
    unmapped,
    derivedResults,
    patterns,
    promotedUrgent,
    displaced,
  } = assessReportLabs(input);
  const scored = assessed.filter(({ entry }) => countsInScore(entry));
  const moveFirst = rankMoveFirst(scored);
  const unmeasured = input.profile.ageYears < adultAge ? [] : findUnmeasured(assessed);
  const results = assessed.map(({ result }) => result);
  const studies = normaliseForProfile(input.measurements ?? [], input.profile);
  const measurements = [...studies.normalised, ...studies.repeats];
  const rows = [...normalised, ...repeats, ...measurements];
  const bodyMass = bmiReadings(rows, input.profile);
  const flaggedBmi = rows.some(
    ({ entry, flagged }) => flagged && ["height", "weight", "bmi"].includes(entry.key),
  );
  if (flaggedBmi) {
    const affected = new Set(["bmi"]);
    for (const result of [...bodyMass.results, ...derivedResults]) applyLabFlag(result, affected);
  }
  const reversedKeys = new Set(
    rows.filter((item) => item.unreadableLabRange).map((item) => item.entry.key),
  );
  const extra = [...repeated, ...measurements.map((item) => assess(item, input.profile))];
  for (const { result } of extra) applyLabFlag(result, flaggedKeys);
  const readings = extra
    .filter(({ entry }) => !countsInScore(entry) && entry.ranges.length > 0)
    .map(({ result }) => result);
  const uncheckedText = extra
    .filter(
      ({ entry, result }) =>
        result.status === "unknown" &&
        typeof result.value === "string" &&
        (countsInScore(entry) || reversedKeys.has(entry.key)),
    )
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
      [...additional, ...uncheckedText],
      extra.filter(
        ({ entry, result, unreadableLabRange, flagged }) =>
          flagged ||
          abnormal(result) ||
          unreadableLabRange ||
          countsInScore(entry) ||
          "formula" in entry ||
          /\bratio\b/i.test(entry.name),
      ),
      promotedUrgent,
      bodyMass,
      input.uncheckedStudyPages,
      repeated.some((row) => row.printed && urgentLimit(row.result, row.entry)),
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
  if (
    output.verdict.includes(doctorAdvice) ||
    results.some(urgentWithoutRange) ||
    promotedUrgent.size
  ) {
    for (const { entry, result } of assessed) {
      if (!countsInScore(entry) && result.status === "watch") additional.push(result);
    }
  }
  additional.push(...displaced);
  const derivedBmi = derivedResults.find(({ markerKey }) => markerKey === "bmi");
  return {
    output,
    whiteCells,
    promotedPrints,
    flaggedKeys,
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
    const { normalised } = normaliseForProfile([value], profile);
    const [item] = normalised;
    return item && value.markerKey === item.entry.key ? assess(item, profile).result : undefined;
  });
}

export * from "./catalog/index.js";
export { mergeEcg, otherEcgReadings } from "./ecg.js";
export * from "./printed-check.js";
export { isPopulationRow, joinWrappedNames } from "./printed-names.js";
export {
  fitsSeries,
  fitUnit,
  heldCountKey,
  isBloodSample,
  isCountMarker,
  isPrintedCountUnit,
  isPrintedSpelling,
  isReversedRange,
  isUncheckedPrintedReading,
  isWhiteCell,
  labRangeUnitChanged,
  normaliseUnit,
  round,
  sameScale,
  toCanonical,
} from "./normalise.js";
export {
  hasUncheckedPages,
  hasUnreadableLabRanges,
  partialCheckWarning,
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
  dayConflict,
  isFlaggedOptimal,
  readingsByDay,
  seriesOf,
  studyReadingsByDay,
} from "./attention.js";
export { retestDueDate } from "./retest.js";
export {
  doctorLine,
  type TrendSuggestionInput,
  trendConflictSuggestion,
  trendSuggestion,
} from "./suggestion.js";
export { buildSuggestions } from "./suggestions.js";
export { coverageCap, hindiScoreFormula, sameScoreScale, scoreFormula } from "./score.js";
export {
  deviation,
  matchRange,
  rowTrendDirection,
  showExtraWhiteCell,
  storedDeviation,
  trendDirection,
  urgentLimit,
  whiteCellRank,
} from "./status.js";
export type * from "./types.js";
export {
  alertHeadline,
  alertHeadlineStart,
  buildFindings,
  isExtraWatch,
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
export { repeatReadings } from "./readings.js";
