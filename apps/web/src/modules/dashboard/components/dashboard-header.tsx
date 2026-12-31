import { PageHeader } from "@/common/components/page-header";
import { useT } from "@/common/hooks/use-locale";
import { dashboardMessages } from "@/config/messages/dashboard";
import { reportDateLabel } from "../config/report-date";
import type { LatestReport } from "../types";

type DashboardHeaderProps = {
  name?: string;
  latest?: Pick<LatestReport, "date" | "collectedAt"> | null;
};

export function DashboardHeader({ name, latest }: DashboardHeaderProps) {
  const text = dashboardMessages(useT());
  const date = latest && reportDateLabel(latest.date, latest.collectedAt === null);
  return (
    <PageHeader
      title={text.title}
      heading={
        <>
          <h1 className="font-display text-display">{text.title}</h1>
          {(date || name) && (
            <p className="text-muted-foreground max-lg:text-sm">
              {date && <span className="lg:hidden">{text.lead.latest(date)}</span>}
              {name && (
                <span className="max-lg:hidden">{date ? text.lead.named(name, date) : name}</span>
              )}
            </p>
          )}
        </>
      }
    />
  );
}
