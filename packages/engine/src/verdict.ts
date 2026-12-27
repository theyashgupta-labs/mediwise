import { catalogByKey, countsInScore, hindiSentences } from "./catalog/index.js";
import type { Assessed } from "./status.js";
import type { DerivedResult, MarkerResult } from "./types.js";

const doctorAdvice = "Ask your doctor about each other value outside its calibrated range.";
const noneChecked = "We could not check any marker on this report against a calibrated range.";

/** Returns the exact verdict sentences that the narrative headline must keep. */
export function verdictCaveats(verdict: string): string[] {
  return hindiSentences(verdict).filter(
    (sentence) =>
      sentence === noneChecked ||
      sentence === doctorAdvice ||
      /^Markers that we could not check: \d+\.$/.test(sentence),
  );
}

function outsideRange({ status }: MarkerResult) {
  return status === "watch" || status === "risk";
}

/** Writes the verdict from the assessed markers, derived results and top move-first marker. */
export function writeVerdict(
  assessed: Assessed[],
  derived: DerivedResult[],
  top: Assessed | undefined,
  unmappedCount: number,
  readings: MarkerResult[],
): string {
  const statusOnly = unmappedCount === 0 && !assessed.some(({ entry }) => countsInScore(entry));
  const calculated = derived.filter(({ markerKey }) => {
    const entry = catalogByKey.get(markerKey);
    return entry && !countsInScore(entry) && entry.ranges.length > 0;
  });
  const checked = new Map<string, MarkerResult>();
  const uncheckedKeys = new Set<string>();
  for (const { entry, result } of assessed) {
    const lab = countsInScore(entry);
    if (!lab && (!entry.ranges.length || !String(result.value).trim())) continue;
    if (result.status === "unknown") {
      uncheckedKeys.add(entry.key);
    } else if (lab || statusOnly) {
      checked.set(entry.key, result);
    }
  }
  for (const result of [...readings, ...calculated]) {
    if (!String(result.value).trim()) continue;
    if (result.status === "unknown") uncheckedKeys.add(result.markerKey);
    else if (statusOnly && (outsideRange(result) || !checked.has(result.markerKey))) {
      checked.set(result.markerKey, result);
    }
  }
  if (statusOnly) {
    for (const key of uncheckedKeys) {
      const result = checked.get(key);
      if (!result) continue;
      if (outsideRange(result)) uncheckedKeys.delete(key);
      else checked.delete(key);
    }
  }
  const outside =
    readings.some(outsideRange) ||
    assessed.some(({ result }) => outsideRange(result)) ||
    derived.some(outsideRange);
  if (checked.size === 0) return outside ? `${noneChecked} ${doctorAdvice}` : noneChecked;
  const optimal = [...checked.values()].filter((result) => result.status === "optimal").length;
  const unknown = unmappedCount + uncheckedKeys.size;
  const unchecked = unknown ? ` Markers that we could not check: ${unknown}.` : "";
  if (statusOnly) {
    return `Markers in your calibrated ranges: ${optimal} of ${checked.size}. Ask your doctor to read the full report.${unchecked}`;
  }
  const summary = `${optimal} of ${checked.size} markers sit in your calibrated ranges.`;
  if (top) return `${summary} ${top.entry.name} is the one to move first.${unchecked}`;
  if (outside) return `${summary} ${doctorAdvice}${unchecked}`;
  if (!unknown)
    return `All ${checked.size} markers sit in your calibrated ranges. Nothing needs to move first.`;
  return `${summary}${unchecked}`;
}
