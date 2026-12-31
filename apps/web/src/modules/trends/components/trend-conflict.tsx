import { Link } from "@tanstack/react-router";
import { StatusBadge } from "@/common/components/status-badge";
import { useT } from "@/common/hooks/use-locale";
import { markersMessages } from "@/config/messages/markers";
import { trendsMessages } from "@/config/messages/trends";
import { MarkerValue } from "@/modules/reports";
import type { TrendDetail } from "../types";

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
