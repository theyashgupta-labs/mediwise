import {
  type AttentionVisit,
  catalogWithStudiesByKey,
  dayConflict,
  readingsByDay,
  sameScale,
  seriesOf,
  studyReadingsByDay,
  type VisitMarker,
} from "@mediwise/engine";

export type ConflictReading = Pick<VisitMarker, "markerKey" | "value" | "unit" | "status"> & {
  reportId: string;
  date: string;
  performedAt?: string | null;
  studyId?: string | null;
};

type Unit = ConflictReading["unit"] | undefined;

export function dashboardConflicts(visits: AttentionVisit[], readings: ConflictReading[]) {
  const dates = new Map(readings.map(({ reportId, date }) => [reportId, date]));
  const days = readingsByDay(dates, readings);
  const studyDays = studyReadingsByDay(
    dates,
    readings.map((row) => ({ ...row, source: row.studyId ? "study" : "lab" })),
  );
  const markers = new Map<string, { markerKey: string; name: string; date: string }>();

  function has(markerKey: string, unit: Unit, date: string, includePerformed = true) {
    const key = `${markerKey}:${date}`;
    const entry = catalogWithStudiesByKey.get(markerKey);
    if (!entry) return false;
    const performed = includePerformed ? studyDays.get(key)?.values() : undefined;
    return [days.get(key) ?? [], ...(performed ?? [])].some((day) =>
      dayConflict(entry, day).some(
        ({ row }) => unit === undefined || sameScale(entry, row.unit, unit),
      ),
    );
  }

  function add(markerKey: string, unit: Unit, date: string, includePerformed = true) {
    if (!has(markerKey, unit, date, includePerformed)) return false;
    const { name } = catalogWithStudiesByKey.get(markerKey)!;
    markers.set(`${markerKey}:${date}`, { markerKey, name, date });
    return true;
  }

  const series = seriesOf(visits);
  for (const [markerKey, points] of series) {
    const latest = points.at(-1)!;
    add(markerKey, latest.row.unit, latest.date, false);
  }
  const studyDates = latestStudyDates(days.values());
  for (const [markerKey, date] of studyDates) {
    if (date > (series.get(markerKey)?.at(-1)?.date ?? "")) add(markerKey, undefined, date, false);
  }
  const performedDates = latestStudyDates(
    [...studyDays.values()].flatMap((groups) => [...groups.values()]),
  );
  for (const [markerKey, date] of performedDates) {
    const latest = series.get(markerKey)?.at(-1);
    if (date < (latest?.date ?? "") || date < (studyDates.get(markerKey) ?? "")) continue;
    add(markerKey, latest?.date === date ? latest.row.unit : undefined, date);
  }

  return { add, has, dates, markers };
}

function latestStudyDates(days: Iterable<ConflictReading[]>) {
  const studyDates = new Map<string, string>();
  for (const day of days) {
    const { markerKey, date } = day[0]!;
    if (date <= (studyDates.get(markerKey) ?? "")) continue;
    if (day.some(({ studyId, value, status }) => studyId && status && Number.isFinite(value))) {
      studyDates.set(markerKey, date);
    }
  }
  return studyDates;
}
