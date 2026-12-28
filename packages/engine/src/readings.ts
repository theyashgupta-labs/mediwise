import { catalogWithStudiesByKey, type Marker } from "./catalog/index.js";
import { assessed, isPrintedSpelling, toCanonical } from "./normalise.js";
import { withUnit } from "./rank.js";
import { whiteCellRank } from "./status.js";
import type { FindingDraft, VisitMarker } from "./types.js";

export type Lab = Pick<VisitMarker, "value" | "unit" | "status"> & { markerKey: string | null };
export type Picked<M extends Lab = VisitMarker> = {
  entry: Marker;
  row: M;
  value: number | undefined;
};

function preference({ row, value }: Picked<Lab>) {
  if (row.status) return -whiteCellRank(row.markerKey, row);
  return value === undefined ? 2 : 1;
}

export function pickMarkers<M extends Lab>({ markers }: { markers: M[] }) {
  const picked = new Map<string, Picked<M>>();
  for (const row of markers) {
    const entry = catalogWithStudiesByKey.get(row.markerKey ?? "");
    if (!entry) continue;
    const unit = isPrintedSpelling(entry, row.unit) && assessed(row) ? entry.unit : row.unit;
    const value = row.value === null ? undefined : toCanonical(entry, row.value, unit ?? undefined);
    const item = { entry, row, value };
    const kept = picked.get(entry.key);
    if (!kept || preference(item) < preference(kept)) picked.set(entry.key, item);
  }
  return picked;
}

export function repeatReading(
  finding: Pick<FindingDraft, "kind" | "citedStudyIds"> &
    Partial<Pick<FindingDraft, "citedKeys" | "title">>,
  picked: Map<string, Picked<Lab>>,
) {
  const { kind, title, citedKeys, citedStudyIds } = finding;
  if (kind !== "risk" || !title || citedKeys?.length !== 1 || citedStudyIds.length) return;
  const entry = catalogWithStudiesByKey.get(citedKeys[0]!);
  if (!entry || !title.startsWith(`${entry.name} `)) return;
  const value = Number.parseFloat(title.slice(entry.name.length + 1));
  const primary = picked.get(entry.key);
  if (!Number.isFinite(value) || value === (primary?.value ?? primary?.row.value)) return;
  const printed = withUnit(value, entry.unit);
  for (const status of ["risk", "watch"] as const) {
    if (title === `${entry.name} ${printed} has ${status} status`) {
      return { entry, markerKey: entry.key, value, unit: entry.unit, status };
    }
  }
}

/** Older reports can keep a repeated value only in the title of a finding. */
export function repeatReadings(markers: Lab[], findings: Parameters<typeof repeatReading>[0][]) {
  const picked = pickMarkers({ markers });
  return findings.flatMap((finding) => repeatReading(finding, picked) ?? []);
}
