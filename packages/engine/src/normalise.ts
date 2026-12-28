import { catalogWithStudiesByKey, findMarker, fitsName, type Marker } from "./catalog/index.js";
import type { EngineValue, LabRange, UnmappedValue } from "./types.js";

export type Normalised = {
  entry: Marker;
  value: number | string;
  unit: string;
  canonical: boolean;
  labRange?: LabRange;
  unreadableLabRange?: boolean;
  outsideLabRange?: { low: number; high: number; value: number };
};

export function isReversedRange(low?: number | null, high?: number | null) {
  return low != null && high != null && low > high;
}

const unitlessUnits = new Set(["ratio", "grade", "pH", "index"]);

export function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Folds a unit's spelling so "gm/dl", "μIU/ml" and "g/dL" compare by meaning.
 *
 * @remarks
 * Only spelling is folded. Two units with different meanings never become equal, so a wrong conversion is impossible.
 */
export function normaliseUnit(unit: string): string {
  return unit
    .toLowerCase()
    .replace(/[µμ]/g, "u")
    .replace(/mcg/g, "ug")
    .replace(/gms?(?=\/|$)/g, "g")
    .replace(/³/g, "^3")
    .replace(/²|\^2/g, "2")
    .replace(/\s+/g, "")
    .replace(/\/lt$/, "/l")
    .replace(/\/cu\.mm$/, "/cumm")
    .replace(/^[x×](?=10\^)/, "")
    .replace(/^g(?:ms?)?%$/, "g/dl")
    .replace(/^mm\/(?:h|hour|1sthr|1sthour)$/, "mm/hr");
}

/**
 * Converts a value to the marker's canonical unit, or returns `undefined` for a unit the catalog does not list.
 *
 * @remarks
 * A missing unit counts as canonical only for unitless markers such as ratios and urine grades. Anywhere else it is a guess.
 */
export function toCanonical(entry: Marker, value: number, unit?: string): number | undefined {
  return convert(entry, value, unit, true);
}

function convert(entry: Marker, value: number, unit: string | undefined, rounded: boolean) {
  if (!unit) return unitlessUnits.has(entry.unit) ? value : undefined;
  const key = normaliseUnit(unit);
  if (key === normaliseUnit(entry.unit)) return value;
  const conversion = entry.conversions.find((c) => normaliseUnit(c.from) === key);
  if (!conversion) return undefined;
  const converted = value * conversion.factor + (conversion.offset ?? 0);
  return rounded ? round(converted, entry.precision) : converted;
}

function convertLabBound(entry: Marker, bound: number | undefined, unit?: string): number | null {
  return bound === undefined ? null : (toCanonical(entry, bound, unit) ?? null);
}

/** Keep full precision if rounding would erase the reversed pair used to identify stored readings. */
function outsideReading(entry: Marker, input: EngineValue, value: number) {
  const { labLow, labHigh, unit } = input;
  if (labLow === undefined || labHigh === undefined || typeof input.value !== "number") return;
  if (input.value >= labHigh && input.value <= labLow) return;
  const low = toCanonical(entry, labLow, unit)!;
  const high = toCanonical(entry, labHigh, unit)!;
  if (low !== high) return { low, high, value };
  return {
    low: convert(entry, labLow, unit, false)!,
    high: convert(entry, labHigh, unit, false)!,
    value: convert(entry, input.value, unit, false)!,
  };
}

/**
 * Maps each extracted value to a catalog entry and converts it to the canonical unit.
 *
 * @remarks
 * Labs often echo a result in a summary table, but repeated vitals can differ and affect the verdict.
 * A repeat in a unit the catalog converts replaces a first value it cannot convert, so a misprinted unit loses no status.
 */
export function normaliseValues(values: EngineValue[]): {
  normalised: Normalised[];
  unmapped: UnmappedValue[];
  repeats: Normalised[];
} {
  const normalised: Normalised[] = [];
  const repeats: Normalised[] = [];
  const unmapped: UnmappedValue[] = [];
  const seen = new Map<string, number>();
  for (const input of values) {
    const entry =
      (input.markerKey &&
        fitsName(input.markerKey, input.rawName) &&
        catalogWithStudiesByKey.get(input.markerKey)) ||
      findMarker(input.rawName, input.panel, input.value);
    if (!entry) {
      unmapped.push({ rawName: input.rawName, value: input.value, unit: input.unit ?? "" });
      continue;
    }
    const value =
      typeof input.value === "number" ? toCanonical(entry, input.value, input.unit) : undefined;
    const earlier = seen.get(entry.key);
    const { labLow, labHigh } = input;
    const unreadableLabRange = isReversedRange(labLow, labHigh);
    const hasLabRange = !unreadableLabRange && (labLow !== undefined || labHigh !== undefined);
    const item: Normalised =
      value === undefined
        ? {
            entry,
            value: input.value,
            unit: input.unit ?? "",
            canonical: false,
            ...(hasLabRange && {
              labRange: { low: input.labLow ?? null, high: input.labHigh ?? null },
            }),
          }
        : {
            entry,
            value,
            unit: entry.unit,
            canonical: true,
            ...(hasLabRange && {
              labRange: {
                low: convertLabBound(entry, input.labLow, input.unit),
                high: convertLabBound(entry, input.labHigh, input.unit),
              },
            }),
          };
    if (unreadableLabRange) {
      item.unreadableLabRange = true;
      if (value !== undefined) item.outsideLabRange = outsideReading(entry, input, value);
    }
    if (earlier === undefined) {
      seen.set(entry.key, normalised.length);
      normalised.push(item);
    } else if (item.canonical && !normalised[earlier]!.canonical) {
      repeats.push(normalised[earlier]!);
      normalised[earlier] = item;
    } else {
      repeats.push(item);
    }
  }
  return { normalised, unmapped, repeats };
}
