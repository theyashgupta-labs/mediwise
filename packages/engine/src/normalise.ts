import { catalogWithStudiesByKey, findMarker, fitsName, type Marker } from "./catalog/index.js";
import { specimen } from "./printed-sections.js";
import type { EngineValue, LabRange, MarkerStatus, UnmappedValue, VisitMarker } from "./types.js";

export type Normalised = {
  entry: Marker;
  value: number | string;
  unit: string;
  canonical: boolean;
  printed?: boolean;
  printedIndex?: number;
  heldFrom?: string;
  labRange?: LabRange;
  flagged?: boolean;
  flag?: EngineValue["flag"];
  doubtfulRange?: boolean;
  outsidePrintedRange?: boolean;
  whiteCell?: { index: number; moved: boolean; qualified: boolean };
  unreadableLabRange?: boolean;
  outsideLabRange?: { low: number; high: number; value: number };
};

export function isReversedRange(low?: number | null, high?: number | null) {
  return low != null && high != null && low > high;
}

type PrintedValue = Normalised & { index: number };

const unitlessUnits = new Set(["ratio", "grade", "pH", "index"]);
const printedUnits = new Map([
  ["hemoglobin", /^g(?:ms?)?%$/],
  ["esr", /^mm\/(?:h|hour|1sthr|1sthour)$/],
]);
const whiteCellKey = /^(neutrophils|lymphocytes|monocytes|eosinophils|basophils)_(pct|abs)$/;
const bloodAnchors = new Set(
  (
    "blood cbc cbp haematology hematology haemogram hemogram leucocyte leukocyte " +
    "platelet platelets"
  ).split(" "),
);
const bloodPanelWords = new Set([
  ...bloodAnchors,
  ...(
    "complete count counts differential dlc tlc indices rbc wbc red white cell cells absolute " +
    "with and report profile test picture total esr erythrocyte sedimentation rate department of full"
  ).split(" "),
]);
const qualifiedCell =
  /\b(?:atypical|reactive|bands?|immature|variant|abnormal|large|plasmacytoid)\b/i;

export function labRangeUnitChanged(row: {
  printedUnit: string | null;
  printedValue: number | null;
  unit: string | null;
}) {
  if (row.printedUnit) {
    const spelling = (unit: string) => normaliseUnit(unit).replace(/^[x×](?=10\^)/, "");
    return spelling(row.printedUnit) !== spelling(row.unit ?? "");
  }
  return row.printedValue != null && !!row.unit && !unitlessUnits.has(row.unit);
}

export function isWhiteCell(key: string) {
  return whiteCellKey.test(key);
}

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
    .replace(/\/lt$/, "/l");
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

export function isPrintedSpelling(entry: Marker, unit?: string | null): boolean {
  return printedUnits.get(entry.key)?.test(normaliseUnit(unit ?? "")) ?? false;
}

export function sameScale(entry: Marker | undefined, a: string | null, b: string | null) {
  const scale = (unit: string | null) =>
    entry && isPrintedSpelling(entry, unit) ? entry.unit : unit;
  return scale(a) === scale(b);
}

type SeriesRow = Pick<VisitMarker, "unit"> &
  Partial<Pick<VisitMarker, "calibratedLow" | "calibratedHigh">> & {
    status: MarkerStatus | null;
  };

export function assessed(point: SeriesRow) {
  return (
    (point.status != null && point.status !== "unknown") ||
    point.calibratedLow != null ||
    point.calibratedHigh != null
  );
}

export function isUncheckedPrintedReading(
  row: SeriesRow & { markerKey: string | null; value: number | null },
) {
  const { markerKey: key, value } = row;
  return !!key && printedUnits.has(key) && Number.isFinite(value) && !assessed(row);
}

/** An unchecked spelling can belong to another specimen, such as pleural fluid. */
export function fitsSeries(entry: Marker, row: SeriesRow, latest: SeriesRow) {
  if (row.unit === latest.unit) return true;
  return assessed(row) && assessed(latest) && sameScale(entry, row.unit, latest.unit);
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

export function isBloodSample(rawName: string, panel?: string) {
  const nonBlood =
    /\b(?:lavage|bal|ascites|pericardial|effusion|aspirate|marrow|joint|drain|c\.s\.f|dialysis|dialysate|pus|paracentesis|thoracentesis|drainage|wound|abscess|swab|exudate|transudate|amniotic|cyst)\b/i;
  for (const label of [panel ?? "", rawName]) {
    if (specimen(label) !== "blood" || nonBlood.test(label)) return false;
  }
  return true;
}

export function isCountMarker(key: string) {
  return (
    key === "wbc_count" ||
    key === "rbc_count" ||
    key === "platelet_count" ||
    (isWhiteCell(key) && key.endsWith("_abs"))
  );
}

export function heldCountKey({
  markerKey,
  unit,
  value,
  status,
}: Pick<VisitMarker, "markerKey" | "unit" | "value" | "status">) {
  if (value === null || status !== null) return;
  if (isCountMarker(markerKey)) return markerKey;
  if (isWhiteCell(markerKey) && unit !== "%") return markerKey.replace(/_pct$/, "_abs");
}

export function isPrintedCountUnit(unit?: string | null) {
  return /^[x×]10\^|\/cu\.mm$/.test(normaliseUnit(unit ?? ""));
}

function countTwin(entry: Marker, unit?: string | null) {
  if (!unit || !isCountMarker(entry.key) || !isPrintedCountUnit(unit)) return;
  const spelling = normaliseUnit(unit);
  const twin = spelling.replace(/^[x×](?=10\^)/, "").replace(/\/cu\.mm$/, "/cumm");
  if (toCanonical(entry, 1, twin) === undefined) return;
  return twin;
}

type PrintedBounds = Pick<EngineValue, "labLow" | "labHigh">;

/**
 * Accepts a count spelling only for a blood sample.
 *
 * @remarks
 * An unknown heading word can name a body fluid, so only known blood panel words are trusted.
 */
function countUnit(
  entry: Marker,
  rawName: string,
  unit?: string,
  panel?: string,
  { labLow, labHigh }: PrintedBounds = {},
) {
  const twin = countTwin(entry, unit);
  if (!twin || !isBloodSample(rawName, panel)) return;
  if (twin === "/cumm" || twin === "cells/cumm") {
    const bound = labHigh ?? labLow;
    if (bound !== undefined && bound < 10) return;
    if (entry.key === "wbc_count" && labLow !== undefined && labLow > 0 && labLow < 10) return;
  }
  if (panel) {
    const words = panel.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu);
    if (!words?.every((word) => bloodPanelWords.has(word))) return;
    if (!words.some((word) => bloodAnchors.has(word))) return;
  }
  return twin;
}

/** Labs can print the same white cell name for a percentage and an absolute blood count. */
export function fitUnit(
  entry: Marker,
  rawName: string,
  unit?: string,
  panel?: string,
  bounds?: PrintedBounds,
): Marker {
  if (!unit) return entry;
  const match = whiteCellKey.exec(entry.key);
  if (!match || qualifiedCell.test(rawName)) return entry;
  if (!isBloodSample(rawName, panel)) return entry;
  const [, cell, kind] = match;
  if (kind === "pct" && !/%|percent|(?:\b|_)pct\b|\brelative\b/i.test(rawName)) {
    const count = catalogWithStudiesByKey.get(`${cell}_abs`);
    if (
      count &&
      (toCanonical(count, 1, unit) !== undefined || countUnit(count, rawName, unit, panel, bounds))
    ) {
      return count;
    }
  }
  if (kind === "abs" && unit === "%" && !/abs/i.test(rawName)) {
    const percent = findMarker(rawName.replace(/\bcount\s*(?:\(%\)|%)?\s*$/i, ""));
    if (percent?.key === `${cell}_pct`) return percent;
  }
  return entry;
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

function normaliseValue(
  input: EngineValue,
  index: number,
  resolved: Marker,
  doubtfulRange: boolean,
  trustCount: boolean,
): Normalised {
  let entry = trustCount
    ? fitUnit(resolved, input.rawName, input.unit, input.panel, input)
    : resolved;
  const cell = whiteCellKey.exec(entry.key);
  let whiteCell: Normalised["whiteCell"];
  if (cell) {
    const named =
      trustCount && input.markerKey
        ? findMarker(input.rawName, input.panel, input.value)
        : resolved;
    const qualified = qualifiedCell.test(input.rawName);
    const sibling = `${cell[1]}_${cell[2] === "pct" ? "abs" : "pct"}`;
    if (qualified && named?.key === sibling) entry = named;
    whiteCell = { index, moved: !qualified && named?.key === sibling, qualified };
  }
  const conversion = whiteCell?.moved ? { ...entry, precision: 6 } : entry;
  const keepUnit = isPrintedSpelling(entry, input.unit);
  const twin = trustCount
    ? countUnit(entry, input.rawName, input.unit, input.panel, input)
    : undefined;
  const printed = keepUnit || twin !== undefined;
  const unit =
    keepUnit && isBloodSample(input.rawName, input.panel) ? entry.unit : (twin ?? input.unit);
  const value =
    typeof input.value === "number" ? toCanonical(conversion, input.value, unit) : undefined;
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
          unit: keepUnit ? input.unit! : entry.unit,
          canonical: true,
          ...(hasLabRange && {
            labRange: {
              low: convertLabBound(conversion, input.labLow, unit),
              high: convertLabBound(conversion, input.labHigh, unit),
            },
          }),
        };
  if (printed) item.printed = true;
  if (keepUnit) item.printedIndex = index;
  if (input.flag) {
    item.flagged = true;
    item.flag = input.flag;
  }
  item.doubtfulRange = doubtfulRange;
  if (input.outsidePrintedRange) item.outsidePrintedRange = true;
  if (whiteCell) item.whiteCell = whiteCell;
  if (unreadableLabRange) {
    item.unreadableLabRange = true;
    if (value !== undefined) {
      item.outsideLabRange = outsideReading(conversion, { ...input, unit }, value);
    }
  }
  return item;
}

/**
 * Maps each extracted value to a catalog entry and converts it to the canonical unit.
 *
 * @remarks
 * Labs often echo a result in a summary table, but repeated vitals can differ and affect the verdict.
 * A repeat in a unit the catalog converts replaces a first value it cannot convert, so a misprinted unit loses no status.
 */
export function normaliseValues(
  values: EngineValue[],
  alarms?: (item: Normalised) => boolean,
  omitted?: ReadonlySet<number>,
): {
  normalised: PrintedValue[];
  unmapped: UnmappedValue[];
  repeats: PrintedValue[];
  doubtfulUnmapped: boolean;
  flaggedUnmapped: boolean;
} {
  const normalised: PrintedValue[] = [];
  const repeats: PrintedValue[] = [];
  const unmapped: UnmappedValue[] = [];
  const seen = new Map<string, number>();
  let doubtfulUnmapped = false;
  let flaggedUnmapped = false;
  for (const [index, input] of values.entries()) {
    if (omitted?.has(index)) continue;
    const doubtfulRange =
      input.doubtfulRange === true ||
      (typeof input.value === "number" &&
        ((input.labLow !== undefined && input.value < input.labLow) ||
          (input.labHigh !== undefined && input.value > input.labHigh)));
    const resolved =
      (input.markerKey &&
        fitsName(input.markerKey, input.rawName) &&
        catalogWithStudiesByKey.get(input.markerKey)) ||
      findMarker(input.rawName, input.panel, input.value);
    if (!resolved) {
      doubtfulUnmapped ||= doubtfulRange;
      flaggedUnmapped ||= !!input.flag;
      unmapped.push({ rawName: input.rawName, value: input.value, unit: input.unit ?? "" });
      continue;
    }
    let item = normaliseValue(input, index, resolved, doubtfulRange, true);
    if (
      item.printed &&
      isCountMarker(item.entry.key) &&
      item.labRange &&
      typeof input.value === "number" &&
      (input.labLow === undefined || input.value >= input.labLow) &&
      (input.labHigh === undefined || input.value <= input.labHigh) &&
      alarms?.(item)
    ) {
      const named = findMarker(input.rawName, input.panel, input.value);
      const heldFrom = item.entry.key;
      item = normaliseValue(input, index, named ?? resolved, doubtfulRange, false);
      item.heldFrom = heldFrom;
    }
    const row: PrintedValue = { ...item, index };
    const { entry, printed } = row;
    const earlier = seen.get(entry.key);
    if (earlier === undefined) {
      seen.set(entry.key, normalised.length);
      normalised.push(row);
    } else if (
      row.canonical &&
      !printed &&
      (!normalised[earlier]!.canonical || normalised[earlier]!.printed)
    ) {
      repeats.push(normalised[earlier]!);
      normalised[earlier] = row;
    } else {
      repeats.push(row);
    }
  }
  return { normalised, unmapped, repeats, doubtfulUnmapped, flaggedUnmapped };
}
