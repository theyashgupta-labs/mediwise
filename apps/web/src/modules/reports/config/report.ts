import { FlaskConical, type LucideIcon, Pill, RotateCw } from "lucide-react";
import { getIntlTag, getT } from "@/common/hooks/use-locale";
import { reportMessages } from "@/config/messages/report";
import { formatShortLocalDate, formatShortPlainDate } from "@/common/utils/date";
import type { Status } from "@/common/utils/status";
import type { FollowUp, MarkerFilter, ReportSummary } from "../types";

export const chipClass =
  "h-auto min-h-5 max-w-full flex-wrap justify-start gap-x-1.5 rounded-md bg-card font-normal whitespace-normal hover:bg-accent focus-visible:ring-ring";

export const followUpIcons: Record<FollowUp["kind"], LucideIcon> = {
  retest: RotateCw,
  supplement: Pill,
  measure: FlaskConical,
};

/**
 * Names the panel by how many core markers it has.
 *
 * @remarks
 * A capped panel is always "Partial", so the name never contradicts the capped-score warning.
 */
export function panelLabel({ pct }: { pct: number | null }, capped: boolean) {
  const { panels } = reportMessages(getT()).summary;
  if (capped) return panels.partial;
  return (pct ?? 0) >= 75 ? panels.comprehensive : panels.standard;
}

export function markerLink(reportId: string, markerKey: string) {
  return { to: "/reports/$reportId/markers/$markerKey", params: { reportId, markerKey } } as const;
}

export function studiesLink(reportId: string) {
  return { to: "/reports/$reportId", params: { reportId }, hash: "studies" } as const;
}

/** Writes a matched pattern condition's value with its unit, for a chip. */
export function conditionValue(value: number | string, unit: string) {
  const text =
    typeof value === "number"
      ? value.toLocaleString(getIntlTag(), { maximumFractionDigits: 2 })
      : value;
  return unit && unit !== "ratio" ? `${text} ${unit}` : text;
}

/**
 * Formats the collection date, or labels the UTC upload day when the lab date is unknown.
 *
 * @remarks
 * Both dates are formatted in UTC so the displayed day agrees with the API.
 */
export function formatReportDate(collectedAt: string | null, createdAt: string) {
  if (collectedAt) return formatShortPlainDate(collectedAt);
  return reportMessages(getT()).uploadedOn(formatShortPlainDate(createdAt));
}

type PickerReport = Pick<ReportSummary, "id" | "title" | "collectedAt" | "createdAt"> & {
  fileName?: string | null;
};

/**
 * Gives each report a unique label within its picker.
 *
 * @remarks
 * Each option needs distinct text, so we number oldest uploads first to keep numbers stable.
 */
export function uniqueLabels(reports: PickerReport[], picker: "link" | "compare") {
  const items = reports.map((report) => ({
    report,
    label: report.title ?? formatReportDate(report.collectedAt, report.createdAt),
  }));

  function distinguishDuplicates(by: "file" | "date") {
    const counts = new Map<string, number>();
    for (const { label } of items) counts.set(label, (counts.get(label) ?? 0) + 1);
    for (const item of items) {
      if (counts.get(item.label) === 1) continue;
      const { fileName, collectedAt, createdAt } = item.report;
      const suffix =
        by === "file"
          ? fileName
          : collectedAt
            ? formatShortLocalDate(createdAt)
            : formatReportDate(null, createdAt);
      if (suffix && (by === "file" || suffix !== item.label)) item.label += `, ${suffix}`;
    }
  }

  if (picker === "compare") distinguishDuplicates("file");
  distinguishDuplicates("date");

  const reserved = new Set(items.map(({ label }) => label));
  const next = new Map<string, number>();
  const labels = new Map(items.map(({ report, label }) => [report.id, label]));
  items.sort(({ report: a }, { report: b }) => {
    const age = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    if (age !== 0) return age;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  for (const { report, label } of items) {
    let number = next.get(label) ?? 1;
    while (number > 1 && reserved.has(`${label} (${number})`)) number++;
    labels.set(report.id, number === 1 ? label : `${label} (${number})`);
    next.set(label, number + 1);
  }
  return labels;
}

export const markerFilters = ["all", "risk", "watch", "optimal"] as const satisfies MarkerFilter[];

const statusOrder: Status[] = ["risk", "watch", "optimal", "unknown"];

/** Counts the items of each status, worst first, and leaves out a status with no item. */
export function statusCounts(items: { status: Status }[]) {
  return statusOrder
    .map((status) => ({ status, count: items.filter((item) => item.status === status).length }))
    .filter(({ count }) => count > 0);
}
