import { countsInScore, hindiSentences } from "./catalog/index.js";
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
): string {
  const labs = assessed.filter(({ entry }) => countsInScore(entry));
  const statusOnly = labs.length === 0 && unmappedCount === 0;
  const markers = statusOnly ? assessed : labs;
  const checked = markers.filter(({ result }) => result.status !== "unknown");
  if (checked.length === 0) return noneChecked;
  const optimal = checked.filter(({ result }) => result.status === "optimal").length;
  const unknown = markers.length - checked.length + unmappedCount;
  const unchecked = unknown ? ` Markers that we could not check: ${unknown}.` : "";
  if (statusOnly) {
    return `Markers in your calibrated ranges: ${optimal} of ${checked.length}. Ask your doctor to read the full report.${unchecked}`;
  }
  const summary = `${optimal} of ${checked.length} markers sit in your calibrated ranges.`;
  if (top) return `${summary} ${top.entry.name} is the one to move first.${unchecked}`;
  if (assessed.some(({ result }) => outsideRange(result)) || derived.some(outsideRange)) {
    return `${summary} ${doctorAdvice}${unchecked}`;
  }
  if (!unknown)
    return `All ${checked.length} markers sit in your calibrated ranges. Nothing needs to move first.`;
  return `${summary}${unchecked}`;
}
