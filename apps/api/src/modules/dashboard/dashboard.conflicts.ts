import {
  type AttentionVisit,
  catalogWithStudiesByKey,
  dayConflict,
  readingsByDay,
  sameScale,
  seriesOf,
  type VisitMarker,
} from "@mediwise/engine";

export type ConflictReading = Pick<VisitMarker, "markerKey" | "value" | "unit" | "status"> & {
  reportId: string;
  date: string;
  performedAt?: string | null;
  studyId?: string | null;
};

export function dashboardConflicts(visits: AttentionVisit[], readings: ConflictReading[]) {
  const dates = new Map(readings.map(({ reportId, date }) => [reportId, date]));
  const days = readingsByDay(dates, readings);
  const markers = new Map<string, { markerKey: string; name: string; date: string }>();

  function has(markerKey: string, unit: string | null | undefined, date: string) {
    const day = days.get(`${markerKey}:${date}`);
    const entry = catalogWithStudiesByKey.get(markerKey);
    if (!day || day.length < 2 || !entry) return false;
    const conflict = dayConflict(entry, day);
    return conflict.some(({ row }) => unit === undefined || sameScale(entry, row.unit, unit));
  }

  function add(markerKey: string, unit: string | null | undefined, date: string) {
    if (!has(markerKey, unit, date)) return false;
    const { name } = catalogWithStudiesByKey.get(markerKey)!;
    markers.set(`${markerKey}:${date}`, { markerKey, name, date });
    return true;
  }

  const series = seriesOf(visits);
  for (const [markerKey, points] of series) {
    const latest = points.at(-1)!;
    add(markerKey, latest.row.unit, latest.date);
  }
  const studyDates = new Map<string, string>();
  for (const day of days.values()) {
    const { markerKey, date } = day[0]!;
    if (date <= (studyDates.get(markerKey) ?? "")) continue;
    if (day.some(({ studyId, value, status }) => studyId && status && Number.isFinite(value))) {
      studyDates.set(markerKey, date);
    }
  }
  for (const [markerKey, date] of studyDates) {
    if (date > (series.get(markerKey)?.at(-1)?.date ?? "")) add(markerKey, undefined, date);
  }

  return { add, has, dates, markers };
}
