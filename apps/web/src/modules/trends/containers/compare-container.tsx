import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { GitCompareArrows, Upload } from "lucide-react";
import { useState } from "react";
import { ComparisonCaveat } from "@/common/components/comparison-caveat";
import { EmptyState } from "@/common/components/empty-state";
import { ErrorState } from "@/common/components/error-state";
import { LoadingState } from "@/common/components/loading-state";
import { PageHeader } from "@/common/components/page-header";
import { uncheckedMessage, useT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import { Button } from "@/common/components/controls/button";
import { useActiveProfile } from "@/modules/profiles";
import { formatReportDate } from "@/modules/reports";
import { CompareGroups } from "../components/compare-groups";
import { ComparePicker } from "../components/compare-picker";
import { summaryLine } from "../config/comparison";
import { useComparison } from "../hooks/use-comparison";

const route = getRouteApi("/_app/compare");

function Content() {
  const { a, b } = route.useSearch();
  const navigate = useNavigate();
  const { profile, profileError } = useActiveProfile();
  const comparison = useComparison({ a, b, profileId: b ? undefined : profile?.id });
  const [changedOnly, setChangedOnly] = useState(true);
  const t = useT();
  const trendsText = trendsMessages(t);

  if (!b && profileError) return <ErrorState {...profileError} />;
  if (comparison.isPending) return <LoadingState variant="list" />;
  if (comparison.isError && comparison.data === undefined) {
    return (
      <ErrorState message={trendsText.compare.loadError} onRetry={() => comparison.refetch()} />
    );
  }
  if (!comparison.data) {
    return (
      <EmptyState
        icon={GitCompareArrows}
        title={trendsText.compare.notFoundTitle}
        body={trendsText.compare.notFoundBody}
        action={
          <Button asChild variant="outline">
            <Link to="/compare">{trendsText.compare.latestTwo}</Link>
          </Button>
        }
      />
    );
  }

  const data = comparison.data;
  if (data.reports.length < 2) {
    return (
      <EmptyState
        icon={GitCompareArrows}
        title={trendsText.compare.emptyTitle}
        body={trendsText.compare.emptyBody}
        action={
          <Button asChild>
            <Link to="/reports/upload">
              <Upload aria-hidden />
              {trendsText.upload}
            </Link>
          </Button>
        }
      />
    );
  }

  const total = data.groups.reduce((sum, group) => sum + group.rows.length, 0);
  const groups = changedOnly
    ? data.groups
        .map((group) => ({
          ...group,
          rows: group.rows.filter((row) => row.verdictChange !== "same"),
        }))
        .filter((group) => group.rows.length > 0)
    : data.groups;
  const emptyUnchecked =
    groups.length === 0 &&
    data.groups.some((group) => group.rows.some((row) => row.comparisonUnchecked === true));
  return (
    <div className="space-y-6">
      <ComparePicker
        reports={data.reports}
        a={data.a?.id}
        b={data.b?.id}
        onChange={(next) => void navigate({ to: "/compare", search: next, replace: true })}
      />
      {!data.a || !data.b ? (
        <p className="text-muted-foreground">{trendsText.compare.firstReport}</p>
      ) : (
        <>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="font-medium" data-testid="compare-summary">
              {summaryLine(data.summary, data.groups)}
            </p>
            <Button
              size="sm"
              variant="outline"
              data-testid="compare-show"
              className="self-start max-md:h-11"
              onClick={() => setChangedOnly(!changedOnly)}
            >
              {changedOnly ? t.common.showAll(total) : trendsText.compare.changedOnly}
            </Button>
          </div>
          {data.unchecked && <p>{uncheckedMessage(trendsText.watch, data.uncheckedCause)}</p>}
          {groups.length === 0 && (!data.unchecked || emptyUnchecked) && (
            <p className="text-muted-foreground">
              {emptyUnchecked ? <ComparisonCaveat /> : trendsText.compare.noChange}
            </p>
          )}
          {groups.length > 0 && (
            <CompareGroups
              groups={groups}
              labelA={formatReportDate(data.a.collectedAt, data.a.createdAt)}
              labelB={formatReportDate(data.b.collectedAt, data.b.createdAt)}
            />
          )}
        </>
      )}
    </div>
  );
}

export function CompareContainer() {
  const t = trendsMessages(useT());
  return (
    <>
      <PageHeader title={t.compare.title} description={t.compare.description} />
      <Content />
    </>
  );
}
