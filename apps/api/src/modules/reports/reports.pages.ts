import type { PageClass } from "@mediwise/shared";

export const studyClasses = new Set<PageClass>([
  "imaging_report",
  "ecg_printout",
  "examination_form",
  "pathology_report",
]);

export const readableClasses: PageClass[] = ["lab_panel", "raw_image", ...studyClasses];
