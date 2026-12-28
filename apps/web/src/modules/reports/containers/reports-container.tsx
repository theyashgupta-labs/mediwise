import { Link } from "@tanstack/react-router";
import { FileText, Upload } from "lucide-react";
import { useT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";
import { errorStatus } from "@/config/query-client";
import { EmptyState } from "@/common/components/empty-state";
import { ErrorState } from "@/common/components/error-state";
import { LoadingState } from "@/common/components/loading-state";
import { PageHeader } from "@/common/components/page-header";
import { Button } from "@/common/components/controls/button";
import { useActiveProfile } from "@/modules/profiles";
import { ReportList } from "../components/report-list";
import { useReports } from "../hooks/use-reports";

function UploadButton() {
  const t = reportsMessages(useT());
  return (
    <Button asChild>
      <Link to="/reports/upload">
        <Upload aria-hidden />
        {t.list.upload}
      </Link>
    </Button>
  );
}

export function ReportsContainer() {
  const t = useT();
  const reportsText = reportsMessages(t);
  const { profile, profileError } = useActiveProfile();
  const reports = useReports(profile?.id);
  const items = reports.data?.pages.flatMap((page) => page.items) ?? [];
  const rateLimited = items.length > 0 && errorStatus(reports.error) === 429;

  function retryRateLimit() {
    if (!reports.isFetchNextPageError) void reports.refetch({ cancelRefetch: false });
    else if (!reports.isFetchingNextPage) void reports.fetchNextPage();
  }

  return (
    <>
      <PageHeader
        title={reportsText.list.title}
        description={profile ? reportsText.list.description(profile.name) : undefined}
      />
      {profileError && <ErrorState {...profileError} />}
      {!profileError && reports.isPending && <LoadingState variant="list" />}
      {reports.isError && !rateLimited && (
        <ErrorState message={reportsText.list.loadError} onRetry={() => reports.refetch()} />
      )}
      {reports.isSuccess && items.length === 0 && (
        <EmptyState
          icon={FileText}
          title={reportsText.list.emptyTitle}
          body={reportsText.list.emptyBody}
          action={<UploadButton />}
        />
      )}
      {items.length > 0 && (
        <div className="space-y-6">
          <ReportList reports={items} />
          {rateLimited && (
            <ErrorState message={reportsText.list.loadError} onRetry={retryRateLimit} />
          )}
          {reports.hasNextPage && !rateLimited && (
            <Button
              variant="outline"
              onClick={() => reports.fetchNextPage()}
              disabled={reports.isFetchingNextPage}
            >
              {reports.isFetchingNextPage ? t.common.loading : reportsText.list.showOlder}
            </Button>
          )}
        </div>
      )}
    </>
  );
}
