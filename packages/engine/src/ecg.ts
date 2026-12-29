import { isLabEcg } from "./catalog/index.js";
import { toCanonical } from "./normalise.js";
import { type Lab, pickMarkers } from "./readings.js";
import type { VisitStudy } from "./types.js";

type Measurement = VisitStudy["measurements"][number];
const priority = { risk: 3, watch: 2, optimal: 1 };

type Study = Pick<VisitStudy, "id" | "performedAt" | "measurements">;

export function mergeEcg<M extends Lab, S extends Study>(
  markers: M[],
  studies: S[],
  date: string,
  keepStudy?: (measurement: Measurement) => boolean,
) {
  const labs = [...markers];
  const picked = pickMarkers({ markers });
  const duplicates: { studyId: string; measurement: Measurement; lab: M }[] = [];
  const scans = studies.map((study): S => {
    if (study.performedAt && study.performedAt !== date) return study;
    const measurements = study.measurements.filter((measurement) => {
      const { key, value, unit, status } = measurement;
      if (!isLabEcg(key) || value === null) return true;
      const primary = picked.get(key);
      if (!primary || primary.row.value !== value || primary.value === undefined) return true;
      if (toCanonical(primary.entry, value, unit ?? undefined) !== primary.value) return true;
      const index = markers.indexOf(primary.row);
      const lab = labs[index]!;
      if (status && (!lab.status || priority[status] > priority[lab.status])) {
        labs[index] = { ...lab, status };
      }
      if (keepStudy?.(measurement)) return true;
      duplicates.push({ studyId: study.id, measurement, lab: labs[index]! });
      return false;
    });
    return measurements.length === study.measurements.length ? study : { ...study, measurements };
  });
  return { markers: labs, studies: scans, duplicates };
}

export function otherEcgReadings(
  markers: Lab[],
  studies: { id: string; measurements: Measurement[] }[],
) {
  const keys = new Set(markers.map(({ markerKey }) => markerKey));
  return studies.flatMap((study) =>
    study.measurements.flatMap(({ key, value, unit, status }) => {
      if (!isLabEcg(key) || !keys.has(key) || !status || value === null) return [];
      return [
        {
          studyId: study.id,
          markerKey: key,
          rawName: key,
          value,
          unit,
          status,
          calibratedLow: null,
          calibratedHigh: null,
        },
      ];
    }),
  );
}
