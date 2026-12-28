import { catalogWithStudiesByKey, findMarker, fitsName, type Marker } from "./catalog/index.js";
import { specimen } from "./printed-sections.js";
import type { EngineValue, LabRange, UnmappedValue } from "./types.js";

export type Normalised = {
  entry: Marker;
  value: number | string;
  unit: string;
  canonical: boolean;
  printed?: boolean;
  labRange?: LabRange;
  doubtfulRange?: boolean;
  whiteCell?: { index: number; moved: boolean; qualified: boolean; unconfirmedCount?: string };
  unreadableLabRange?: boolean;
  outsideLabRange?: { low: number; high: number; value: number };
};

export function isReversedRange(low?: number | null, high?: number | null) {
  return low != null && high != null && low > high;
}

const unitlessUnits = new Set(["ratio", "grade", "pH", "index"]);
const whiteCellKey = /^(neutrophils|lymphocytes|monocytes|eosinophils|basophils)_(pct|abs)$/;
const qualifiedCell =
  /\b(?:atypical|reactive|bands?|immature|variant|abnormal|large|plasmacytoid)\b/i;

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

function foldPrintedUnit(unit: string): string {
  return unit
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

export function toCanonicalPrinted(
  entry: Marker,
  value: number,
  unit?: string,
): number | undefined {
  return convert(entry, value, unit, true, printedUnit);
}

function printedUnit(unit: string) {
  return foldPrintedUnit(normaliseUnit(unit));
}

function convert(
  entry: Marker,
  value: number,
  unit: string | undefined,
  rounded: boolean,
  normalise = normaliseUnit,
) {
  if (!unit) return unitlessUnits.has(entry.unit) ? value : undefined;
  const key = normalise(unit);
  if (key === normaliseUnit(entry.unit)) return value;
  const conversion = entry.conversions.find((c) => normaliseUnit(c.from) === key);
  if (!conversion) return undefined;
  const converted = value * conversion.factor + (conversion.offset ?? 0);
  return rounded ? round(converted, entry.precision) : converted;
}

const bloodPanelWord =
  /^(?:complete|blood|counts?|cbc|ha?ematology|ha?emogram|differential|dlc|tlc|indices|platelets?|rbc|wbc|red|white|cells?|esr|erythrocyte|sedimentation|rate|inflammation|leucocyte|leukocyte|absolute|with|and|report|profile|test)$/i;

function permitsPrintedUnit(rawName: string, panel?: string) {
  if (!isBloodSample(rawName, panel)) return false;
  if (/\b(?:c[.\s]*s[.\s]*f|balf|washings|effluent|capd)\b/i.test(rawName)) return false;
  if (!panel?.trim()) return true;
  return panel.match(/[\p{L}\p{N}]+/gu)?.every((word) => bloodPanelWord.test(word)) ?? false;
}

function isBloodSample(rawName: string, panel?: string) {
  const nonBlood =
    /\b(?:lavage|bal|ascites|pericardial|effusion|aspirate|marrow|joint|drain|c\.s\.f|dialysis|dialysate|pus|paracentesis|thoracentesis|drainage|wound|abscess|swab|exudate|transudate|amniotic|cyst)\b/i;
  for (const label of [panel ?? "", rawName]) {
    if (specimen(label) !== "blood" || nonBlood.test(label)) return false;
  }
  return true;
}

/** Labs can print the same white cell name for a percentage and an absolute blood count. */
export function fitUnit(
  entry: Marker,
  rawName: string,
  unit?: string,
  panel?: string,
  canonical = toCanonical,
): Marker {
  if (!unit) return entry;
  const match = whiteCellKey.exec(entry.key);
  if (!match || qualifiedCell.test(rawName)) return entry;
  if (!isBloodSample(rawName, panel)) return entry;
  const [, cell, kind] = match;
  if (kind === "pct" && !/%|percent|(?:\b|_)pct\b|\brelative\b/i.test(rawName)) {
    const count = catalogWithStudiesByKey.get(`${cell}_abs`);
    if (count && canonical(count, 1, unit) !== undefined) return count;
  }
  if (kind === "abs" && unit === "%" && !/abs/i.test(rawName)) {
    const percent = findMarker(rawName.replace(/\bcount\s*(?:\(%\)|%)?\s*$/i, ""));
    if (percent?.key === `${cell}_pct`) return percent;
  }
  return entry;
}

function convertLabBound(entry: Marker, bound: number | undefined, unit?: string): number | null {
  return bound === undefined ? null : (toCanonicalPrinted(entry, bound, unit) ?? null);
}

/** Keep full precision if rounding would erase the reversed pair used to identify stored readings. */
function outsideReading(entry: Marker, input: EngineValue, value: number) {
  const { labLow, labHigh, unit } = input;
  if (labLow === undefined || labHigh === undefined || typeof input.value !== "number") return;
  if (input.value >= labHigh && input.value <= labLow) return;
  const low = toCanonicalPrinted(entry, labLow, unit)!;
  const high = toCanonicalPrinted(entry, labHigh, unit)!;
  if (low !== high) return { low, high, value };
  return {
    low: convert(entry, labLow, unit, false, printedUnit)!,
    high: convert(entry, labHigh, unit, false, printedUnit)!,
    value: convert(entry, input.value, unit, false, printedUnit)!,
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
  doubtfulUnmapped: boolean;
} {
  const normalised: Normalised[] = [];
  const repeats: Normalised[] = [];
  const unmapped: UnmappedValue[] = [];
  const seen = new Map<string, number>();
  let doubtfulUnmapped = false;
  for (const [index, input] of values.entries()) {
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
      unmapped.push({ rawName: input.rawName, value: input.value, unit: input.unit ?? "" });
      continue;
    }
    const unit = normaliseUnit(input.unit ?? "");
    const printedSpelling = foldPrintedUnit(unit) !== unit;
    const { labLow, labHigh } = input;
    const unreadableLabRange = isReversedRange(labLow, labHigh);
    const hasLabRange = !unreadableLabRange && (labLow !== undefined || labHigh !== undefined);
    const permitted = !printedSpelling || permitsPrintedUnit(input.rawName, input.panel);
    const fitted = fitUnit(
      resolved,
      input.rawName,
      input.unit,
      input.panel,
      printedSpelling && permitted ? toCanonicalPrinted : toCanonical,
    );
    const unconfirmed =
      printedSpelling && (!hasLabRange || doubtfulRange || typeof input.value !== "number");
    let entry = unconfirmed ? resolved : fitted;
    const cell = whiteCellKey.exec(entry.key);
    let whiteCell: Normalised["whiteCell"];
    if (cell) {
      const named = input.markerKey
        ? findMarker(input.rawName, input.panel, input.value)
        : resolved;
      const qualified = qualifiedCell.test(input.rawName);
      const sibling = `${cell[1]}_${cell[2] === "pct" ? "abs" : "pct"}`;
      if (qualified && named?.key === sibling) entry = named;
      whiteCell = { index, moved: !qualified && named?.key === sibling, qualified };
      if (unconfirmed && fitted !== resolved) whiteCell.unconfirmedCount = fitted.key;
    }
    const conversion = whiteCell?.moved ? { ...entry, precision: 6 } : entry;
    const value =
      permitted && typeof input.value === "number"
        ? toCanonicalPrinted(conversion, input.value, input.unit)
        : undefined;
    const earlier = seen.get(entry.key);
    const printed = {
      value: input.value,
      unit: input.unit ?? "",
      ...(hasLabRange && { labRange: { low: labLow ?? null, high: labHigh ?? null } }),
    };
    const item: Normalised =
      value === undefined
        ? { entry, ...printed, canonical: false }
        : {
            entry,
            value,
            unit: entry.unit,
            canonical: true,
            ...(hasLabRange && {
              labRange: {
                low: convertLabBound(conversion, input.labLow, input.unit),
                high: convertLabBound(conversion, input.labHigh, input.unit),
              },
            }),
          };
    if (printedSpelling) item.printed = true;
    item.doubtfulRange = doubtfulRange;
    if (whiteCell) item.whiteCell = whiteCell;
    if (unreadableLabRange) {
      item.unreadableLabRange = true;
      if (value !== undefined) item.outsideLabRange = outsideReading(conversion, input, value);
    }
    if (earlier === undefined) {
      seen.set(entry.key, normalised.length);
      normalised.push(item);
    } else if (
      item.canonical &&
      !item.printed &&
      (!normalised[earlier]!.canonical || normalised[earlier]!.printed)
    ) {
      repeats.push(normalised[earlier]!);
      normalised[earlier] = item;
    } else {
      repeats.push(item);
    }
  }
  return { normalised, unmapped, repeats, doubtfulUnmapped };
}
