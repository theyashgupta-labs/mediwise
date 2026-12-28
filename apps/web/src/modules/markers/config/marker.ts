import { getIntlTag, getT } from "@/common/hooks/use-locale";
import { markersMessages } from "@/config/messages/markers";
import type { Status } from "@/common/utils/status";
import type { Bounds } from "../types";

export function formatValue(value: number, precision: number) {
  return value.toLocaleString(getIntlTag(), { maximumFractionDigits: precision });
}

/**
 * Writes a marker name for the middle of a sentence.
 *
 * @remarks
 * Only a plain capital first letter goes, so names such as "HbA1c" and "LDL" keep their case.
 */
export function nameInSentence(name: string) {
  const [first = ""] = name.split(" ");
  return /^\p{Lu}[^\p{Lu}\d]*$/u.test(first) ? name.charAt(0).toLowerCase() + name.slice(1) : name;
}

/**
 * Writes the one sentence that says where the value sits for this person.
 *
 * @remarks
 * Text rules and urgent limits can flag a result even when the lab supplied no range.
 */
export function statusSentence(
  name: string,
  status: Status,
  deviation: number | null,
  hasWatch: boolean,
  range: "available" | "urgent" | "missing" = "available",
  scoredUnknown = false,
  withheld = false,
) {
  const t = markersMessages(getT());
  const side = t.side[!deviation ? "outside" : deviation > 0 ? "above" : "below"];
  const inSentence = nameInSentence(name);
  switch (status) {
    case "optimal":
      return t.sentence.optimal(inSentence);
    case "watch":
      return t.sentence.watch(inSentence, side);
    case "risk":
      return range === "available"
        ? t.sentence.risk(inSentence, side, t.rangeName[hasWatch ? "watch" : "lab"])
        : t.sentence[range];
    case "unknown":
      if (withheld) return t.sentence.withheld;
      return scoredUnknown ? t.sentence.scoredUnknown : t.sentence.unknown;
  }
}

export function roundedDelta(current: number, previous: number, precision: number) {
  const delta = Number((current - previous).toFixed(4));
  return Number(delta.toFixed(precision));
}

export function formatDelta(current: number, previous: number, precision: number) {
  const delta = roundedDelta(current, previous, precision);
  if (delta === 0) return markersMessages(getT()).noChange;
  return `${delta > 0 ? "+" : "−"}${formatValue(Math.abs(delta), precision)}`;
}

export type BandSegment = {
  kind: "optimal" | "watch" | "risk" | "none";
  low: number | undefined;
  high: number | undefined;
};

const inside = (bounds: Bounds | null, n: number) =>
  !!bounds &&
  (bounds.low === null || n >= bounds.low) &&
  (bounds.high === null || n <= bounds.high);

/**
 * Splits the number line into the optimal, watch and risk bands, left to right.
 *
 * @remarks
 * The catalog watch range includes the optimal range, so a band takes the first range that holds its middle.
 * Without a watch range the engine scored against the lab range, so the bands outside optimal stay unnamed.
 */
export function bandSegments(optimal: Bounds | null, watch: Bounds | null): BandSegment[] {
  const cuts = [optimal?.low, optimal?.high, watch?.low, watch?.high].filter(
    (n): n is number => n !== null && n !== undefined,
  );
  const edges = [undefined, ...[...new Set(cuts)].sort((a, b) => a - b), undefined];
  const segments: BandSegment[] = [];
  for (const [index, low] of edges.slice(0, -1).entries()) {
    const high = edges[index + 1];
    const middle =
      low === undefined ? (high ?? 0) - 1 : high === undefined ? low + 1 : (low + high) / 2;
    const kind = inside(optimal, middle)
      ? "optimal"
      : !watch
        ? "none"
        : inside(watch, middle)
          ? "watch"
          : "risk";
    const last = segments.at(-1);
    if (last?.kind === kind) last.high = high;
    else segments.push({ kind, low, high });
  }
  return segments;
}

/** Removes the catalog text that the page already shows from a follow-up sentence. */
export function withoutRepeats(text: string, shown: string[]) {
  return shown
    .reduce((rest, repeat) => (repeat ? rest.replace(repeat, "") : rest), text)
    .replace(/\s+/g, " ")
    .trim();
}
