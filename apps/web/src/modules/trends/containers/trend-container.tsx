import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ArrowLeft, Lightbulb, TrendingUp } from "lucide-react";
import { useCrumbLabel } from "@/common/hooks/use-crumb-label";
import { EmptyState } from "@/common/components/empty-state";
import { ErrorState } from "@/common/components/error-state";
import { LoadingState } from "@/common/components/loading-state";
import { PageHeader } from "@/common/components/page-header";
import { useT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import { ValueChart } from "@/common/components/value-chart";
import { Button } from "@/common/components/controls/button";
import { cn } from "@/lib/utils";
import { useActiveProfile } from "@/modules/profiles";
import { formatReportDate } from "@/modules/reports";
import { ChangeLabel } from "../components/change-label";
import { LabNote } from "../components/lab-note";
import { RecentTrendConflicts } from "../components/trend-conflict";
import { TrendPoints } from "../components/trend-points";
import { displayedValueCount, displayDirection, displayUnit } from "../config/trends";
import { useTrend } from "../hooks/use-trends";

const route = getRouteApi("/_app/trends/$markerKey");

function BackLink({ profileId }: { profileId?: string }) {
  const t = useT();
  return (
    <Button asChild variant="outline">
      {profileId ? (
        <Link to="/year-review" search={{ profileId }}>
          <ArrowLeft aria-hidden />
          {t.shell.pages.yearReview}
        </Link>
      ) : (
        <Link to="/trends">
          <ArrowLeft aria-hidden />
          {trendsMessages(t).detail.back}
        </Link>
      )}
    </Button>
  );
}

export function TrendContainer() {
  const { markerKey } = route.useParams();
  const { profileId } = route.useSearch();
  const { profile: active, profiles, profileError } = useActiveProfile();
  const reviewed = profiles.find((p) => p.id === profileId);
  const profile = reviewed ?? active;
  const trend = useTrend(profile?.id, markerKey);
  useCrumbLabel(`/trends/${markerKey}`, trend.data?.name);
  const t = trendsMessages(useT());
  const navigate = useNavigate();
  const [shownFor, setShownFor] = useState(profile?.id);
  const [switched, setSwitched] = useState(false);
  if (profile && profile.id !== shownFor) {
    setShownFor(profile.id);
    setSwitched(shownFor !== undefined);
  }
  if (switched && trend.data) setSwitched(false);
  const switchedAway = !reviewed && switched && trend.data === null;

  useEffect(() => {
    if (switchedAway) void navigate({ to: "/trends", replace: true });
  }, [switchedAway, navigate]);

  if (!profile && profileError) return <ErrorState level={1} {...profileError} />;
  if (!profile || trend.isPending || switchedAway) return <LoadingState variant="page" />;
  if (trend.isError && trend.data === undefined) {
    return <ErrorState level={1} message={t.detail.loadError} onRetry={() => trend.refetch()} />;
  }
  if (!trend.data) {
    return (
      <EmptyState
        level={1}
        icon={TrendingUp}
        title={t.detail.emptyTitle}
        body={t.detail.emptyBody}
        action={<BackLink profileId={reviewed?.id} />}
      />
    );
  }

  const data = trend.data;
  const direction = displayDirection(data);
  const showChange =
    direction !== null && !data.points.slice(-2).some((point) => point.conflict?.primary);
  const suggestion = data.conflictSuggestion ?? data.suggestion;
  const points = data.points.map((point) => ({
    ...point,
    ...point.conflict?.primary,
    labName: point.displayLab ? point.displayLab.name : point.labName,
    labChange: point.displayLab?.change ?? point.labChange,
    date: formatReportDate(point.collectedAt, point.createdAt),
  }));
  return (
    <>
      <PageHeader
        title={data.name}
        description={t.detail.values(displayedValueCount(data), profile.name)}
        actions={reviewed && <BackLink profileId={reviewed.id} />}
      />
      <div className="space-y-8">
        {data.change && direction && (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-muted-foreground">{t.direction[direction]}</span>
            {showChange && (
              <ChangeLabel
                stable={direction === "stable"}
                change={data.change}
                precision={data.precision}
                unit={data.unit}
                className={cn(
                  "text-base",
                  direction === "stable"
                    ? "text-muted-foreground"
                    : direction === "worsening"
                      ? "text-risk"
                      : "text-optimal",
                )}
              />
            )}
            <span className="text-muted-foreground">{t.detail.sinceBefore}</span>
          </p>
        )}
        <RecentTrendConflicts item={data} detail />
        {suggestion && (
          <p
            data-testid="trend-detail-suggestion"
            data-card
            className="flex gap-3 rounded-xl border bg-card p-4 text-sm"
          >
            <Lightbulb className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
            <span>
              <span className="sr-only">{t.suggestion}: </span>
              {suggestion}
            </span>
          </p>
        )}
        {points.length > 0 && (
          <>
            <div data-card className="space-y-3 rounded-xl border bg-card p-5">
              <ValueChart
                key={data.markerKey}
                currentLabel={t.columns.latest}
                points={points.map((point, index) => ({
                  key: point.reportId,
                  current: index === points.length - 1,
                  day: point.collectedAt ?? point.createdAt,
                  date: point.date,
                  value: point.value,
                  status: point.status,
                  linked: point.linked,
                  episode: point.episode,
                  lab: {
                    name: point.labName,
                    range: point.labRange,
                    optimalRange: point.calibratedRange,
                    change: point.labChange,
                  },
                  sameDay: point.sameDay,
                }))}
                band={data.calibratedRange}
                bandLabel={t.detail.band}
                unit={displayUnit(data.unit)}
                precision={data.precision}
                today={new Date()}
              />
              <LabNote
                labCount={data.displayLabCount ?? data.labCount}
                mixedLabEvidence={data.mixedLabEvidence}
              />
            </div>
            <TrendPoints
              markerKey={data.markerKey}
              category={data.category}
              points={points}
              textConflicts={data.textConflicts}
              unit={data.unit}
              precision={data.precision}
            />
          </>
        )}
      </div>
    </>
  );
}
