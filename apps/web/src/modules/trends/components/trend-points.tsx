import { Link } from "@tanstack/react-router";
import { StatusBadge } from "@/common/components/status-badge";
import { useT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import { cn } from "@/lib/utils";
import { formatReportDate, MarkerValue, markerLink, studiesLink } from "@/modules/reports";
import { readingKey } from "../config/trends";
import type { TrendDetail, TrendItem } from "../types";
import { pointDay, TrendConflict } from "./trend-conflict";

type TrendPoint = TrendDetail["points"][number];
type SameDayPoint = TrendPoint["sameDay"][number];
type SameDayDates = "collectedAt" | "createdAt";

type TrendPointsProps = {
  markerKey: string;
  category: string;
  points: (Omit<TrendPoint, "sameDay"> & {
    date: string;
    sameDay: (Omit<SameDayPoint, SameDayDates> & Partial<Pick<SameDayPoint, SameDayDates>>)[];
  })[];
  unit: string | null;
  precision: number;
  textConflicts?: TrendDetail["textConflicts"];
};

const cell = "px-3 py-3 sm:p-4";

export function displayedValueCount({ points, unit, textConflicts }: TrendItem) {
  if (!textConflicts?.length) return points.length;
  const numeric = points.flatMap((point) => [
    readingKey(point.conflict?.primary ?? { ...point, unit }),
    ...point.sameDay.map((reading) => readingKey({ ...reading, unit })),
    ...(point.conflict?.readings ?? []).map(readingKey),
  ]);
  const disputed = textConflicts.flatMap(({ readings, textReadings }) => [
    ...readings.map(readingKey),
    ...(textReadings ?? []),
  ]);
  return new Set([...numeric, ...disputed]).size;
}

export function TrendPoints({
  markerKey,
  category,
  points,
  unit,
  precision,
  textConflicts,
}: TrendPointsProps) {
  const t = useT();
  const trendsText = trendsMessages(t);
  const recent = new Set<object>([
    ...points.slice(-2),
    ...points.filter((point) => textConflicts?.some(({ date }) => date === pointDay(point))),
  ]);
  const rows = points.toReversed().flatMap((point) => [
    point,
    ...point.sameDay.map((other) => ({
      ...other,
      date: other.createdAt
        ? formatReportDate(other.collectedAt ?? null, other.createdAt)
        : point.date,
      conflict: undefined,
    })),
  ]);
  return (
    <div data-scroll-x data-card className="overflow-x-auto rounded-xl border bg-card">
      <table className="w-full text-left">
        <thead className="border-b text-sm text-muted-foreground">
          <tr>
            <th scope="col" className={cn(cell, "font-medium")}>
              {trendsText.columns.date}
            </th>
            <th scope="col" className={cn(cell, "hidden font-medium sm:table-cell")}>
              {t.common.chart.lab}
            </th>
            <th scope="col" className={cn(cell, "text-right font-medium")}>
              {t.common.chart.value}
            </th>
            <th scope="col" className={cn(cell, "font-medium")}>
              {trendsText.columns.status}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map((point) => {
            const lab = point.labName ?? t.common.chart.notPrinted;
            return (
              <tr key={point.reportId} data-testid={`trend-point-${point.reportId}`}>
                <td className={cell}>
                  <Link
                    {...(category === "studies"
                      ? studiesLink(point.reportId)
                      : markerLink(point.reportId, markerKey))}
                    className="whitespace-nowrap hover:underline"
                  >
                    {point.date}
                  </Link>
                  <span className="block text-sm text-muted-foreground sm:hidden">{lab}</span>
                </td>
                <td className={cn(cell, "hidden text-muted-foreground sm:table-cell")}>{lab}</td>
                <td className={cn(cell, "text-right")}>
                  <MarkerValue
                    value={point.value}
                    valueText={null}
                    unit={point.conflict?.primary?.unit ?? unit}
                    precision={precision}
                  />
                </td>
                <td className={cell}>
                  <StatusBadge status={point.status} />
                  {point.conflict && !recent.has(point) && (
                    <TrendConflict readings={point.conflict.readings} earlier />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
