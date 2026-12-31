import { Link } from "@tanstack/react-router";
import { ChevronRight, LoaderCircle } from "lucide-react";
import { useT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";
import { reportMessages } from "@/config/messages/report";
import { ScoreRing } from "@/common/components/score-ring";
import { formatReportDate } from "../config/report";
import { statusGroupOrder } from "../config/status";
import { groupVisits } from "../config/visits";
import type { ReportSummary } from "../types";
import { ReportStatusBadge } from "./report-status-badge";

type ReportListProps = {
  reports: ReportSummary[];
};

export function ReportList({ reports }: ReportListProps) {
  const t = useT();
  const reportText = reportMessages(t);
  const reportsText = reportsMessages(t);
  return (
    <div className="space-y-8">
      {statusGroupOrder.map((status) => {
        const group = reports.filter((report) => report.status === status);
        if (group.length === 0) return null;
        return (
          <section key={status} aria-labelledby={`reports-${status}`} className="space-y-3">
            <h2 id={`reports-${status}`} className="text-sm font-medium text-muted-foreground">
              {reportText.status[status]}
            </h2>
            <ul data-card className="divide-y overflow-hidden rounded-xl border bg-card">
              {groupVisits(group).map((visit) => (
                <li key={visit.key} className="divide-y divide-dashed">
                  {visit.reports.map((report) => (
                    <Link
                      key={report.id}
                      to="/reports/$reportId"
                      params={{ reportId: report.id }}
                      className="flex min-h-14 items-center gap-3 px-4 py-3 transition-colors outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:ring-inset"
                    >
                      {report.score !== null && report.tier ? (
                        <ScoreRing
                          score={report.score}
                          tier={reportText.summary.tiers[report.tier]}
                          size="sm"
                          className="shrink-0"
                        />
                      ) : (
                        <span className="flex size-12 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                          {(report.status === "queued" || report.status === "processing") && (
                            <LoaderCircle
                              className="size-5 animate-spin"
                              aria-label={reportsText.list.reading}
                            />
                          )}
                        </span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium text-pretty">
                          {report.title ?? reportsText.list.report}
                        </span>
                        {(!report.title || report.titleEdited || !report.collectedAt) && (
                          <span className="block text-sm text-muted-foreground">
                            {formatReportDate(report.collectedAt, report.createdAt)}
                            {report.markerCount > 0 &&
                              ` · ${reportText.markerCount(report.markerCount)}`}
                          </span>
                        )}
                        {report.fileNames.length > 0 && (
                          <span className="block truncate text-sm text-muted-foreground">
                            {report.fileNames.join(", ")}
                          </span>
                        )}
                      </span>
                      {status !== "done" && <ReportStatusBadge status={report.status} />}
                      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    </Link>
                  ))}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
