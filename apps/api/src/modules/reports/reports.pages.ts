import {
  alertHeadlineStart,
  hasUncheckedPages,
  hasUnreadableLabRanges,
  studyPageWarning,
  verdictCaveats,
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
  const hasCitation = pageFiles?.some((file) => file.coverage?.hasMarker);
  let dropped = 0;
  for (const { skipReason, pageClasses, coverage } of pageFiles ?? []) {
    if (skipReason === "duplicate") continue;
    if (skipReason === "identity") {
      if (pageClasses === null) dropped++;
      continue;
    }
    if (hasCitation && coverage && !coverage.hasMarker && !coverage.hasStudy && !coverage.hasNote) {
      dropped += pageClasses?.filter((page) => page === "lab_panel").length ?? 0;
    }
    pages.push(...(pageClasses ?? []));
  }
  const count = dropped + unreadPageCount(pages);
  const corrected = count ? withPageWarning(verdict ?? "", count) : verdict;
  const unchecked =
    count > 0 || (verdict === null ? pages.length > 0 : hasUncheckedPages(verdict ?? ""));
  if (narrative && corrected && corrected !== verdict) {
    narrative = {
      sections: narrative.sections.map((section) => {
        if (section.heading !== "The headline") return section;
        const alerts = section.sentences.filter(({ text }) => text.startsWith(alertHeadlineStart));
        return { ...section, sentences: [...alerts, { text: corrected, markerKeys: [] }] };
      }),
    };
  }
  const ranges = unchecked && hasUnreadableLabRanges(verdict ?? "");
  const page =
    count > 0 ||
    (ranges && verdictCaveats(verdict ?? "").some((sentence) => studyPageWarning.test(sentence)));
  return { unchecked, ...warningCause(ranges, page), verdict: corrected, narrative };
}

function warningCause(ranges: boolean, page: boolean): { uncheckedCause?: "range" | "both" } {
  return ranges ? { uncheckedCause: page ? "both" : "range" } : {};
}

export function reportChecks(reports: readonly Parameters<typeof savedReportPages>[0][]) {
  let ranges = false;
  let page = false;
  for (const report of reports) {
    const { unchecked, uncheckedCause } = savedReportPages(report);
    if (!unchecked) continue;
    ranges ||= uncheckedCause !== undefined;
    page ||= uncheckedCause !== "range";
    if (ranges && page) break;
  }
  return { unchecked: ranges || page, ...warningCause(ranges, page) };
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
