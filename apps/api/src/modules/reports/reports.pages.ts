import type { PageClass } from "@mediwise/shared";

export const studyClasses = new Set<PageClass>([
  "imaging_report",
  "ecg_printout",
  "examination_form",
  "pathology_report",
]);

export const readableClasses: PageClass[] = ["lab_panel", "raw_image", ...studyClasses];

export function emptyResultFiles(
  labFiles: string[],
  markerFiles: Set<string | null> | undefined,
  studyFiles: { fileId: string }[],
  studies: { reportFileId: string }[],
) {
  const candidates = new Set(studyFiles.map(({ fileId }) => fileId));
  const onlyUnknown = markerFiles?.size === 1 && markerFiles.has(null);
  for (const id of labFiles) {
    if (onlyUnknown) candidates.delete(id);
    else candidates.add(id);
  }
  for (const id of markerFiles ?? []) if (id) candidates.delete(id);
  for (const { reportFileId } of studies) candidates.delete(reportFileId);
  return [...candidates];
}
