import { TooltipProvider } from "@/components/ui/tooltip";
import { getRouteApi } from "@tanstack/react-router";
import { FileClock } from "lucide-react";
import { useRef } from "react";
import { useT } from "@/common/hooks/use-locale";
import { useSignInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { reportsMessages } from "@/config/messages/reports";
import { reportMessages } from "@/config/messages/report";
import { formatShortLocalDate } from "@/common/utils/date";
import { EmptyState } from "@/common/components/empty-state";
import { ErrorState } from "@/common/components/error-state";
import { LoadingState } from "@/common/components/loading-state";
import { useProfiles } from "@/modules/profiles";
import { useEarlierValues } from "@/modules/trends";
import { ReportExport } from "../components/report-export";
import { profileDetails } from "../config/export";
import { useReportTranslation } from "../hooks/use-report-translation";
import { useReport } from "../hooks/use-reports";
import { ShareReportContainer } from "./share-report-container";

const route = getRouteApi("/reports/$reportId/export");

/**
 * Returns a callback that opens the print dialog once, when the pages are cut with the report and its profile on them.
 *
 * @remarks
 * The pages are cut after the web fonts load, so the print preview never uses the fallback font. The ref stops a second dialog when the pages are cut again.
 */
function usePrintOnce(ready: boolean) {
  const printed = useRef(false);
  return () => {
    if (!ready || printed.current) return;
    printed.current = true;
    window.print();
  };
}

function Content() {
  const t = useT();
  const text = reportsMessages(t).export;
  const outage = useSignInUnavailable();
  const { reportId } = route.useParams();
  const report = useReport(reportId);
  const profiles = useProfiles();
  const earlier = useEarlierValues(reportId, report.data?.status === "done");
  const { translating, failed } = useReportTranslation(reportId, report.data?.translation);
  const ready =
    report.data?.status === "done" && profiles.isSuccess && earlier.isSuccess && !translating;
  const printOnce = usePrintOnce(ready);

  const reads = report.data?.status === "done" ? [report, profiles, earlier] : [report, profiles];
  const paused = reads.filter((read) => read.isPending && read.isPaused);
  if (paused.length > 0) {
    return (
      <ErrorState
        level={1}
        message={outage ?? text.loadError}
        onRetry={() => paused.forEach((read) => void read.refetch())}
      />
    );
  }
  if (report.isPending || profiles.isPending) return <LoadingState variant="page" />;
  if (report.isError) {
    return (
      <ErrorState level={1} message={outage ?? text.loadError} onRetry={() => report.refetch()} />
    );
  }
  if (profiles.isError) {
    return (
      <ErrorState
        level={1}
        message={outage ?? text.profileError}
        onRetry={() => profiles.refetch()}
      />
    );
  }
  if (earlier.isError) {
    return (
      <ErrorState
        level={1}
        message={outage ?? text.previousError}
        onRetry={() => earlier.refetch()}
      />
    );
  }
  if (report.data.status !== "done") {
    return (
      <EmptyState level={1} icon={FileClock} title={text.notReadyTitle} body={text.notReadyBody} />
    );
  }

  if (earlier.isPending) return <LoadingState variant="page" />;
  const profile = profiles.data.find((item) => item.id === report.data.profileId);

  return (
    <ReportExport
      report={report.data}
      earlier={earlier.data}
      person={profileDetails(profile)}
      generatedOn={formatShortLocalDate(new Date())}
      firstName={profile?.name}
      onPrint={() => window.print()}
      onPaged={printOnce}
      notice={failed ? reportMessages(t).translation.failed : undefined}
      actions={<ShareReportContainer reportId={reportId} />}
    />
  );
}

export function ReportExportContainer() {
  return (
    <div data-theme="light" className="safe-area-cover min-h-svh">
      <main className="mx-auto w-full max-w-[210mm] px-4 pt-[calc(--spacing(8)+var(--safe-top))] pb-8 print:max-w-none print:p-0">
        <TooltipProvider>
          <Content />
        </TooltipProvider>
      </main>
    </div>
  );
}
