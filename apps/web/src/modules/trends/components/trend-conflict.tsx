import { Link } from "@tanstack/react-router";
import type { ComponentType } from "react";
import { StatusBadge } from "@/common/components/status-badge";
import { useT } from "@/common/hooks/use-locale";
import { formatShortPlainDate } from "@/common/utils/date";
import { markersMessages } from "@/config/messages/markers";
import { trendsMessages } from "@/config/messages/trends";
import { formatReportDate, MarkerValue } from "@/modules/reports";
import { conflictReadings } from "../config/trends";
import type { TrendDetail, TrendItem, Trends } from "../types";

type Readings = NonNullable<TrendDetail["points"][number]["conflict"]>["readings"];

type TrendConflictProps = {
  readings: Readings;
  date?: string;
  primaryReportId?: string;
  earlier?: boolean;
};

export function TrendConflict({ readings, date, primaryReportId, earlier }: TrendConflictProps) {
  const catalog = useT();
  const t = trendsMessages(catalog);
  const openReport = markersMessages(catalog).page.openReport;
  return (
    <span className="mt-1 block text-sm">
      <span className="block font-medium">{earlier ? t.earlierConflict : t.conflict}</span>
      {date &&
        (primaryReportId ? (
          <Link
            to="/reports/$reportId"
            params={{ reportId: primaryReportId }}
            className="block w-fit text-muted-foreground underline-offset-4 hover:underline"
          >
            <span className="sr-only">{openReport}: </span>
            {date}
          </Link>
        ) : (
          <span className="block text-muted-foreground">{date}</span>
        ))}
      {readings.map(({ reportId, value, unit, status, labName }, index) => (
        <Link
          key={`${reportId}:${index}`}
          to="/reports/$reportId"
          params={{ reportId }}
          className="flex w-fit flex-wrap items-center gap-x-2 underline-offset-4 hover:underline"
        >
          <span className="sr-only">{openReport}: </span>
          <MarkerValue value={value} valueText={null} unit={unit} precision={20} />
          <StatusBadge status={status} />
          {labName && <span className="text-muted-foreground">{labName}</span>}
        </Link>
      ))}
    </span>
  );
}

type ConflictListProps<T extends object> = {
  markers?: {
    markerKey: string;
    name: string;
    days: { date: string; readings: Readings }[];
    comparison?: T;
  }[];
  profileId: string;
  comparisonComponent: ComponentType<T>;
};

export function TrendConflictList<T extends object>({
  markers,
  profileId,
  comparisonComponent: Comparison,
}: ConflictListProps<T>) {
  if (!markers?.length) return null;
  return (
    <ul data-card className="divide-y rounded-xl border bg-card">
      {markers.map(({ markerKey, name, days, comparison }) => (
        <li key={markerKey} className="space-y-2 px-4 py-3 break-inside-avoid">
          <Link
            to="/trends/$markerKey"
            params={{ markerKey }}
            search={{ profileId }}
            className="font-medium underline-offset-4 hover:underline"
          >
            {name}
          </Link>
          {days.map(({ date, readings }) => (
            <TrendConflict key={date} date={formatShortPlainDate(date)} readings={readings} />
          ))}
          {comparison && <Comparison {...comparison} />}
        </li>
      ))}
    </ul>
  );
}

type ConflictEntry = TrendConflictProps & { key: string };
type ConflictEntriesProps = {
  entries: (ConflictEntry | undefined)[];
  wrapped: boolean;
};

function ConflictEntries({ entries, wrapped }: ConflictEntriesProps) {
  return entries.map((entry) => {
    if (!entry) return null;
    const { key, ...props } = entry;
    return wrapped ? (
      <div key={key} className="px-4 pb-3">
        <TrendConflict {...props} />
      </div>
    ) : (
      <TrendConflict key={key} {...props} />
    );
  });
}

type RecentTrendConflictsProps = {
  points: (TrendItem["points"][number] & { date?: string })[];
  detail?: boolean;
};

export function RecentTrendConflicts({ points, detail = false }: RecentTrendConflictsProps) {
  const latest = points.at(-1);
  const entries = points.slice(-2).map((point) => {
    if (!point.conflict) return undefined;
    const earlier = point !== latest;
    return {
      key: point.reportId,
      date: point.date ?? formatReportDate(point.collectedAt, point.createdAt),
      primaryReportId: point.reportId,
      earlier,
      readings: detail ? point.conflict.readings : conflictReadings(point, earlier),
    };
  });
  return <ConflictEntries entries={entries} wrapped={!detail} />;
}

type WatchConflictsProps = {
  conflict?: NonNullable<Trends["attentionConflicts"]>[number];
};

export function WatchConflicts({ conflict }: WatchConflictsProps) {
  const entries = [conflict?.current, conflict?.previous].map(
    (evidence, index) =>
      evidence && {
        key: evidence.date,
        date: formatShortPlainDate(evidence.date),
        earlier: index === 1,
        readings: evidence.readings,
      },
  );
  return <ConflictEntries entries={entries} wrapped />;
}
