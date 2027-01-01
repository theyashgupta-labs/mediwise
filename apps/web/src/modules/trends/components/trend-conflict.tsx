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
  wrapped?: boolean;
};

export function TrendConflict({
  readings,
  textReadings = [],
  date,
  primaryReportId,
  earlier,
  wrapped,
}: TrendConflictProps) {
  const catalog = useT();
  const t = trendsMessages(catalog);
  const openReport = markersMessages(catalog).page.openReport;
  return (
    <span className={`mt-1 block text-sm${wrapped ? " px-4 pb-3" : ""}`}>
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
  const lastTextDay = textConflicts?.at(-1)?.date ?? "";
  const days = new Map<string, { day?: Day; point?: Point }>(
    textConflicts?.map((day) => [day.date, { day }]),
  );
  points.forEach((point, index) => {
    if (!point.conflict && !textConflicts?.length) return;
    const key = pointDay(point);
    const entry = days.get(key);
    if (entry) entry.point = point;
    else if (point.conflict && index >= points.length - 2) days.set(key, { point });
  });
  return [...days.keys()].sort().map((key) => {
    const { day, point } = days.get(key) ?? {};
    const earlier =
      key < lastTextDay ||
      (!!day && !item.conflicting) ||
      (point ? point !== latest : !!(latest && pointDay(latest) > key));
    const readings = point ? conflictReadings(point, !detail && earlier) : [];
    return (
      <TrendConflict
        key={key}
        date={
          point ? formatReportDate(point.collectedAt, point.createdAt) : formatShortPlainDate(key)
        }
        primaryReportId={point?.reportId}
        earlier={earlier}
        wrapped={!detail}
        textReadings={day?.textReadings}
        readings={[
          ...new Map(
            [...readings, ...(day?.readings ?? [])].map((reading) => [
              readingKey(reading),
              reading,
            ]),
          ).values(),
        ]}
      />
    );
  });
}

type WatchConflictsProps = {
  conflict?: NonNullable<Trends["attentionConflicts"]>[number];
};

export function WatchConflicts({ conflict }: WatchConflictsProps) {
  return [conflict?.current, conflict?.previous].map(
    (day, index) =>
      day && (
        <TrendConflict
          key={day.date}
          {...day}
          date={formatShortPlainDate(day.date)}
          earlier={index === 1}
          wrapped
        />
      ),
  );
}
