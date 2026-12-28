import {
  alertHeadlineStart,
  hasUncheckedPages,
  uncheckedVerdict,
  withPageWarning,
} from "@mediwise/engine";
import type { Narrative, PageClass } from "@mediwise/shared";
import type { SavedPageFile } from "../../db/fragments.js";

export const studyClasses = new Set<PageClass>([
  "imaging_report",
  "ecg_printout",
  "examination_form",
  "pathology_report",
]);

export const readableClasses: PageClass[] = ["lab_panel", "raw_image", ...studyClasses];

export function unreadPageCount(pages: PageClass[]) {
  const hasRead = pages.some((page) => page === "lab_panel" || studyClasses.has(page));
  return pages.filter((page) => page === "other" || (hasRead && page === "raw_image")).length;
}

export function savedReportPages({
  verdict,
  pageFiles,
  narrative = null,
}: {
  verdict: string | null;
  pageFiles?: SavedPageFile[] | null;
  narrative?: Narrative | null;
}) {
  const pages: PageClass[] = [];
  let dropped = 0;
  for (const { skipReason, pageClasses } of pageFiles ?? []) {
    if (skipReason === "duplicate") continue;
    if (skipReason === "identity") {
      if (pageClasses === null) dropped++;
      continue;
    }
    pages.push(...(pageClasses ?? []));
  }
  const count = dropped + unreadPageCount(pages);
  const base = verdict ?? (pages.length ? uncheckedVerdict() : null);
  const corrected = count ? withPageWarning(base ?? "", count) : base;
  const unchecked = count > 0 || hasUncheckedPages(corrected ?? "");
  if (narrative && corrected && corrected !== verdict) {
    narrative = {
      sections: narrative.sections.map((section) => {
        if (section.heading !== "The headline") return section;
        const alerts = section.sentences.filter(({ text }) => text.startsWith(alertHeadlineStart));
        return { ...section, sentences: [...alerts, { text: corrected, markerKeys: [] }] };
      }),
    };
  }
  return { unchecked, verdict: corrected, narrative };
}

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
