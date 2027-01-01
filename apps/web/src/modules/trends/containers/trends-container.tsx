import { getRouteApi, Link } from "@tanstack/react-router";
import { GitCompareArrows, ListFilter, TrendingUp, Upload } from "lucide-react";
import { useDeferredValue, useMemo } from "react";
import { EmptyState } from "@/common/components/empty-state";
import { ErrorState } from "@/common/components/error-state";
import { LoadingState } from "@/common/components/loading-state";
import { PageHeader } from "@/common/components/page-header";
import { Section } from "@/common/components/section";
import { uncheckedMessage, useT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import { Button } from "@/common/components/controls/button";
import { useActiveProfile } from "@/modules/profiles";
import { activeFilterCount, TrendControls } from "../components/trend-controls";
import { TrendList } from "../components/trend-list";
import { WatchList } from "../components/watch-list";
import { trendMarkers } from "../components/trend-conflict";
import { matchesTrend, sortTrends } from "../config/trends";
import { useMediaQuery } from "@/common/hooks/use-media-query";
import { useTrends } from "../hooks/use-trends";
import type { TrendSearch } from "../types";

const route = getRouteApi("/_app/trends/");

type ContentProps = {
  ready: boolean;
  trends: ReturnType<typeof useTrends>;
};

function Content({ ready, trends, all }: ContentProps & { all: ReturnType<typeof trendMarkers> }) {
  const wide = useMediaQuery("(width >= 48rem)");
  const search = route.useSearch();
  const listSearch = useDeferredValue(search);
  const navigate = route.useNavigate();
  const t = trendsMessages(useT());
  const setSearch = (patch: TrendSearch) =>
    void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });
  const data = trends.data;
  const markers = useDeferredValue(all ?? null, null);
  const visible = useMemo(
    () =>
      markers &&
      sortTrends(
        markers.filter((item) => matchesTrend(item, listSearch)),
        listSearch.sort ?? "change",
      ),
    [markers, listSearch],
  );

  if (!ready || trends.isPending) return <LoadingState variant="list" />;
  if (!data || !all) {
    return <ErrorState message={t.list.loadError} onRetry={() => trends.refetch()} />;
  }
  if (data.reportCount < 2 && all.length === 0) {
    return (
      <EmptyState
        icon={TrendingUp}
        title={t.list.noTrendsTitle}
        body={t.list.noTrendsBody}
        action={
          <Button asChild>
            <Link to="/reports/upload">
              <Upload aria-hidden />
              {t.upload}
            </Link>
          </Button>
        }
      />
    );
  }
  if (all.length === 0) {
    return (
      <EmptyState
        icon={TrendingUp}
        title={t.list.noSharedTitle}
        body={data.unchecked ? uncheckedMessage(t.watch, data.uncheckedCause) : t.list.noSharedBody}
      />
    );
  }

  const { attention, unchecked, uncheckedCause, latestConflictKeys } = data;
  const hasConflict =
    latestConflictKeys?.length ||
    all.some(
      (item) =>
        item.conflictDirection === null || (!item.points.length && item.textConflicts?.length),
    );
  const showWatch = unchecked || attention.length > 0 || !hasConflict;
  return (
    <div className="space-y-8 md:space-y-10">
      {showWatch && (
        <WatchList
          items={attention}
          unchecked={unchecked}
          uncheckedCause={uncheckedCause}
          conflicts={data.attentionConflicts}
        />
      )}
      <Section
        id="all-markers"
        title={t.list.all}
        count={visible?.length}
        action={
          <span className="inline-block max-w-[40vw] text-right text-sm text-muted-foreground">
            {t.controls.sorted[search.sort ?? "change"]}
          </span>
        }
      >
        <TrendControls
          categories={[...data.categories, ...(data.conflictCategories ?? [])]}
          search={search}
          shown={visible?.length ?? 0}
          active={activeFilterCount(search, !wide)}
          wide={wide}
          onSearchChange={setSearch}
        />
        {!visible ? (
          <LoadingState variant="list" />
        ) : visible.length === 0 ? (
          <EmptyState
            icon={ListFilter}
            title={t.list.noMatchTitle}
            body={t.list.noMatchBody}
            action={
              <Button
                variant="outline"
                data-testid="trend-clear-filters"
                onClick={() =>
                  setSearch({ category: undefined, direction: undefined, status: undefined })
                }
              >
                {t.list.clearFilters}
              </Button>
            }
          />
        ) : (
          <TrendList items={visible} />
        )}
      </Section>
    </div>
  );
}

export function TrendsContainer() {
  const t = trendsMessages(useT());
  const { profile, profileError } = useActiveProfile();
  const trends = useTrends(profile?.id);
  const data = trends.data;
  const all = useMemo(() => trendMarkers(data), [data]);
  return (
    <>
      <PageHeader
        title={t.list.title}
        description={data && all?.length ? t.list.facts(all.length, data.reportCount) : undefined}
        actions={
          <Button asChild variant="outline">
            <Link to="/compare">
              <GitCompareArrows aria-hidden />
              {t.list.compare}
            </Link>
          </Button>
        }
      />
      {profileError ? (
        <ErrorState {...profileError} />
      ) : (
        <Content ready={!!profile} trends={trends} all={all} />
      )}
    </>
  );
}
