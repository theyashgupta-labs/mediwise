import { countsInScore } from "./catalog/index.js";
import type { Assessed } from "./status.js";

/** Writes the verdict from the assessed markers and the top move-first marker. */
export function writeVerdict(
  assessed: Assessed[],
  top: Assessed | undefined,
  unmappedCount: number,
): string {
  const labs = assessed.filter(({ entry }) => countsInScore(entry));
  const statusOnly = labs.length === 0 && unmappedCount === 0;
  const markers = statusOnly ? assessed : labs;
  const checked = markers.filter(({ result }) => result.status !== "unknown");
  if (checked.length === 0) {
    return "We could not check any marker on this report against a calibrated range.";
  }
  const optimal = checked.filter(({ result }) => result.status === "optimal").length;
  const unknown = markers.length - checked.length + unmappedCount;
  const unchecked = unknown ? ` Markers that we could not check: ${unknown}.` : "";
  if (statusOnly) {
    return `Markers in your calibrated ranges: ${optimal} of ${checked.length}. Ask your doctor to read the full report.${unchecked}`;
  }
  if (!top && !unknown)
    return `All ${checked.length} markers sit in your calibrated ranges. Nothing needs to move first.`;
  const first = top ? ` ${top.entry.name} is the one to move first.` : "";
  return `${optimal} of ${checked.length} markers sit in your calibrated ranges.${first}${unchecked}`;
}
