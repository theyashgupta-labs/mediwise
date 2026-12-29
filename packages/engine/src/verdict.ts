import { catalogByKey, countsInScore, hindiSentences } from "./catalog/index.js";
import { sameScale } from "./normalise.js";
import type { Assessed } from "./status.js";
import type { DerivedResult, MarkerResult } from "./types.js";

export const doctorAdvice = "Ask your doctor about each other value outside its calibrated range.";
export const partialCheckWarning = "We could not check every value on this report.";
const fullReportAdvice = "Ask your doctor to read the full report.";
const noneChecked = "We could not check any marker on this report against a calibrated range.";

export const unreadableRangeWarning = /^Lab ranges that we could not read: (\d+)\.$/;
export const urgentRepeatWarning = /^See a doctor today about (.+)\.$/;
export const studyPageWarning = /^We could not check (\d+) (?:study )?pages?\.$/;

function pageWarning(count: number) {
  return count ? ` We could not check ${count} page${count === 1 ? "" : "s"}.` : "";
}

export function withPageWarning(verdict: string, count: number) {
  if (!count) return verdict;
  const sentences = hindiSentences(verdict);
  const previous = studyPageWarning.exec(sentences.at(-1) ?? "");
  if (previous) sentences.pop();
  const saved = Number(previous?.[1] ?? 0);
  const total = Math.max(saved, count);
  const base = sentences
    .join(" ")
    .replace(
      /^All (\d+) markers sit in your calibrated ranges\. Nothing needs to move first\.$/,
      "$1 of $1 markers sit in your calibrated ranges.",
    );
  return (base + pageWarning(total)).trim();
}

export function uncheckedVerdict(uncheckedStudyPages = 0, outside = false) {
  return noneChecked + (outside ? ` ${doctorAdvice}` : "") + pageWarning(uncheckedStudyPages);
}

/** Returns the exact verdict sentences that the narrative headline must keep. */
export function verdictCaveats(verdict: string): string[] {
  return hindiSentences(verdict).filter(
    (sentence) =>
      sentence === noneChecked ||
      sentence === partialCheckWarning ||
      sentence === doctorAdvice ||
      urgentRepeatWarning.test(sentence) ||
      (sentence === fullReportAdvice && verdict.startsWith(noneChecked)) ||
      unreadableRangeWarning.test(sentence) ||
      studyPageWarning.test(sentence) ||
      /^Markers that we could not check: \d+\.$/.test(sentence),
  );
}

export function hasUncheckedPages(verdict: string) {
  return verdictCaveats(verdict).some(
    (sentence) =>
      sentence === noneChecked ||
      sentence === partialCheckWarning ||
      unreadableRangeWarning.test(sentence) ||
      studyPageWarning.test(sentence),
  );
}

export function hasUnreadableLabRanges(verdict: string) {
  return hindiSentences(verdict).some((sentence) => unreadableRangeWarning.test(sentence));
}

function outsideRange({ status }: MarkerResult) {
  return status === "watch" || status === "risk";
}

export function urgentWithoutRange({ status, calibrated, value }: MarkerResult) {
  return status === "risk" && calibrated === null && typeof value === "number";
}

/** Writes the verdict from the assessed markers, derived results and top move-first marker. */
export function writeVerdict(
  assessed: Assessed[],
  derived: DerivedResult[],
  top: Assessed | undefined,
  unmappedCount: number,
  readings: MarkerResult[],
  labAndRatioReadings: Assessed[],
  promotedUrgent: ReadonlySet<MarkerResult>,
  bodyMass: { results: MarkerResult[]; unchecked: boolean },
  uncheckedStudyPages = 0,
  hasUrgentPrintedRepeat = false,
  urgentRepeats: ReadonlySet<string> = new Set(),
): string {
  const statusOnly = unmappedCount === 0 && !assessed.some(({ entry }) => countsInScore(entry));
  const calculated = derived.filter(({ markerKey, status, calibrated }) => {
    if (status === "unknown" && calibrated) return true;
    const entry = catalogByKey.get(markerKey);
    return entry && !countsInScore(entry) && entry.ranges.length > 0;
  });
  const checked = new Map<string, MarkerResult>();
  const uncheckedKeys = new Set<string>();
  const unreadableKeys = new Set<string>();
  if (bodyMass.unchecked) uncheckedKeys.add("bmi");
  for (const { entry, result, unreadableLabRange, flagged } of assessed) {
    if (unreadableLabRange) unreadableKeys.add(entry.key);
    const lab = countsInScore(entry);
    if (!flagged && !lab && !String(result.value).trim()) continue;
    if (result.status === "unknown") {
      if (!flagged && !lab && !entry.ranges.length && !unreadableLabRange) continue;
      uncheckedKeys.add(entry.key);
    } else if (lab || statusOnly) {
      checked.set(entry.key, result);
    } else if (urgentWithoutRange(result)) {
      uncheckedKeys.add(entry.key);
    }
  }
  for (const result of [...readings, ...calculated]) {
    if (!String(result.value).trim()) continue;
    if (result.status === "unknown" || (!statusOnly && urgentWithoutRange(result))) {
      uncheckedKeys.add(result.markerKey);
    } else if (statusOnly && (outsideRange(result) || !checked.has(result.markerKey))) {
      checked.set(result.markerKey, result);
    }
  }
  for (const { entry, result, unreadableLabRange, flagged } of labAndRatioReadings) {
    if (unreadableLabRange) unreadableKeys.add(entry.key);
    if (result.status !== "unknown" && !urgentWithoutRange(result)) continue;
    const printed = String(result.value).trim();
    const inReadings = !countsInScore(entry) && entry.ranges.length > 0 && printed.length > 0;
    if (!flagged && !inReadings && !/\d/.test(printed)) continue;
    uncheckedKeys.add(result.markerKey);
  }
  const compareReadings = promotedUrgent.size > 0 || hasUrgentPrintedRepeat;
  function needsAdvice(result: MarkerResult) {
    if (!outsideRange(result)) return false;
    if (!top || result.markerKey !== top.result.markerKey) return true;
    if (result.value === top.result.value && sameScale(top.entry, result.unit, top.result.unit)) {
      return false;
    }
    return compareReadings || !top.printed;
  }
  const outside =
    labAndRatioReadings.some(({ result }) => needsAdvice(result)) ||
    readings.some(needsAdvice) ||
    assessed.some(({ result }) => needsAdvice(result)) ||
    derived.some(needsAdvice);
  const rangeWarning = unreadableKeys.size
    ? ` Lab ranges that we could not read: ${unreadableKeys.size}.`
    : "";
  const urgent = [...urgentRepeats].map((row) => ` See a doctor today about ${row}.`).join("");
  const warnings = rangeWarning + urgent + pageWarning(uncheckedStudyPages);
  if (checked.size === 0) {
    const withheldBmi = [...bodyMass.results, ...calculated].some(
      (result) => result.markerKey === "bmi" && result.status === "unknown" && result.calibrated,
    );
    const printedBmi =
      uncheckedKeys.size === 1 &&
      !readings.length &&
      assessed.some(({ entry, flagged }) => entry.key === "bmi" && flagged);
    const advice = statusOnly && (withheldBmi || printedBmi) ? ` ${fullReportAdvice}` : "";
    return uncheckedVerdict(0, outside) + advice + warnings;
  }
  const judged = [...checked.values()];
  const optimal = judged.filter((result) => result.status === "optimal").length;
  const unknown = unmappedCount + uncheckedKeys.size;
  const markerWarning = unknown ? ` Markers that we could not check: ${unknown}.` : "";
  const unread = (result: MarkerResult) =>
    result.status === "unknown" && uncheckedKeys.has(result.markerKey);
  const hasUnread =
    unmappedCount > 0 ||
    bodyMass.unchecked ||
    assessed.some(({ result }) => unread(result)) ||
    labAndRatioReadings.some(({ result }) => unread(result)) ||
    readings.some(unread) ||
    derived.some(unread);
  const partial =
    hasUnread && judged.every((row) => urgentWithoutRange(row) || promotedUrgent.has(row));
  const unchecked = (partial ? ` ${partialCheckWarning}` : "") + markerWarning + warnings;
  if (statusOnly) {
    return `Markers in your calibrated ranges: ${optimal} of ${checked.size}. ${fullReportAdvice}${unchecked}`;
  }
  const summary = `${optimal} of ${checked.size} markers sit in your calibrated ranges.`;
  if (top) {
    const advice = (top.printed || compareReadings) && outside ? " " + doctorAdvice : "";
    return `${summary} ${top.entry.name} is the one to move first.${advice}${unchecked}`;
  }
  if (outside) return `${summary} ${doctorAdvice}${unchecked}`;
  if (!unchecked)
    return `All ${checked.size} markers sit in your calibrated ranges. Nothing needs to move first.`;
  return `${summary}${unchecked}`;
}
