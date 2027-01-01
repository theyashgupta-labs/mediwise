import { Link } from "@tanstack/react-router";
import type { ComponentType } from "react";
import { StatusBadge } from "@/common/components/status-badge";
import { useT } from "@/common/hooks/use-locale";
import { formatShortPlainDate } from "@/common/utils/date";
import { markersMessages } from "@/config/messages/markers";
import { trendsMessages } from "@/config/messages/trends";
import { formatReportDate, MarkerValue } from "@/modules/reports";
import { conflictReadings, readingKey } from "../config/trends";
import type { TrendItem, Trends } from "../types";

type Day = NonNullable<TrendItem["textConflicts"]>[number];
type Readings = Day["readings"];
type Point = TrendItem["points"][number];
type Observation = Omit<Readings[number], "reportId" | "labName" | "status"> & {
  status: Point["status"];
  date: string;
  precision: number;
};

type TrendConflictProps = {
  readings: Readings;
  textReadings?: Day["textReadings"];
  date?: string;
  primaryReportId?: string;
  earlier?: boolean;
};

export function TrendConflict({
  readings,
  textReadings = [],
  date,
  primaryReportId,
  earlier,
}: TrendConflictProps) {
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
      {[...readings, ...textReadings].map(({ reportId, labName, status, ...reading }, index) => (
        <Link
          key={`${reportId}:${index}`}
          to="/reports/$reportId"
          params={{ reportId }}
          className="flex w-fit flex-wrap items-center gap-x-2 underline-offset-4 hover:underline"
        >
          <span className="sr-only">{openReport}: </span>
          <MarkerValue value={null} valueText={null} unit={null} {...reading} precision={20} />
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
    days: Day[];
    observation?: Observation;
    comparison?: T;
  }[];
  profileId: string;
  comparisonComponent: ComponentType<T>;
  observationLabel: string;
};

export function TrendConflictList<T extends object>({
  markers,
  profileId,
  comparisonComponent: Comparison,
  observationLabel,
}: ConflictListProps<T>) {
  if (!markers?.length) return null;
  return (
    <ul data-card className="divide-y rounded-xl border bg-card">
      {markers.map(({ markerKey, name, days, comparison, observation }) => (
        <li key={markerKey} className="space-y-2 px-4 py-3 break-inside-avoid">
          <Link
            to="/trends/$markerKey"
            params={{ markerKey }}
            search={{ profileId }}
            className="font-medium underline-offset-4 hover:underline"
          >
            {name}
          </Link>
          {days.map((day) => (
            <TrendConflict key={day.date} {...day} date={formatShortPlainDate(day.date)} />
          ))}
          {observation && (
            <div className="text-sm">
              <div className="font-medium">{observationLabel}</div>
              <span>{formatShortPlainDate(observation.date)}</span>{" "}
              <MarkerValue {...observation} valueText={null} />{" "}
              <StatusBadge status={observation.status} />
            </div>
          )}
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
    const conflict = <TrendConflict key={key} {...props} />;
    return wrapped ? (
      <div key={key} className="px-4 pb-3">
        {conflict}
      </div>
    ) : (
      conflict
    );
  });
}

export function trendMarkers(data: Trends | null | undefined) {
  return (
    data && [...data.markers, ...(data.conflictMarkers ?? []), ...(data.textConflictMarkers ?? [])]
  );
}

export function pointDay(point: Pick<Point, "collectedAt" | "createdAt">) {
  return (point.collectedAt ?? point.createdAt).slice(0, 10);
}

export function RecentTrendConflicts({
  item,
  detail = false,
}: {
  item: TrendItem;
  detail?: boolean;
}) {
  const { points, textConflicts } = item;
  const latest = points.at(-1);
  const entries = points.slice(-2).map((point) => {
    if (!point.conflict || textConflicts?.some(({ date }) => date === pointDay(point))) {
      return undefined;
    }
    const earlier = point !== latest;
    return {
      key: point.reportId,
      date: formatReportDate(point.collectedAt, point.createdAt),
      primaryReportId: point.reportId,
      earlier,
      readings: detail ? point.conflict.readings : conflictReadings(point, earlier),
    };
  });
  return (
    <ConflictEntries
      entries={[
        ...entries,
        ...(textConflicts ?? []).map((day) => {
          const point = points.find((point) => pointDay(point) === day.date);
          const numeric = point ? conflictReadings(point, !detail && point !== latest) : [];
          return {
            ...day,
            key: day.date,
            date: formatShortPlainDate(day.date),
            earlier: !(
              item.conflicting &&
              day === textConflicts?.at(-1) &&
              (!latest || pointDay(latest) <= day.date)
            ),
            readings: [
              ...day.readings,
              ...numeric.filter(
                (reading) =>
                  !day.readings.some((shown) => readingKey(shown) === readingKey(reading)),
              ),
            ],
          };
        }),
      ]}
      wrapped={!detail}
    />
  );
}

type WatchConflictsProps = {
  conflict?: NonNullable<Trends["attentionConflicts"]>[number];
};

export function WatchConflicts({ conflict }: WatchConflictsProps) {
  const entries = [conflict?.current, conflict?.previous].map(
    (evidence, index) =>
      evidence && {
        ...evidence,
        key: evidence.date,
        date: formatShortPlainDate(evidence.date),
        earlier: index === 1,
      },
  );
  return <ConflictEntries entries={entries} wrapped />;
}
