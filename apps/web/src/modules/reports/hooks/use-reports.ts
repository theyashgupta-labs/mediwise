import {
  type InfiniteData,
  type QueryClient,
  queryOptions,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { dropRefused, ensureLoaderQuery, errorStatus } from "@/config/query-client";
import { getReport, getReports, getReportSiblings } from "../api";
import { inProgress, reportPollMs } from "../config/status";
import type { ReportSummary } from "../types";

type ReportProgress = Pick<ReportSummary, "id" | "status">;

async function invalidateIfReportFinished(
  client: QueryClient,
  previous: ReportProgress[] | undefined,
  current: ReportProgress[],
) {
  if (!previous) return;
  const pending = new Set(previous.filter((row) => inProgress(row.status)).map((row) => row.id));
  if (current.some((row) => pending.has(row.id) && !inProgress(row.status))) {
    await client.invalidateQueries({ refetchType: "none" });
  }
}

/**
 * Pages through one profile's reports, newest first.
 *
 * @remarks
 * Refetches every 10 seconds while a loaded report is still being read, so its row turns into a score. A rate limit slows this to 60 seconds.
 */
export function useReports(profileId: string | undefined) {
  return useInfiniteQuery({
    queryKey: ["reports", "list", profileId],
    queryFn: async ({ client, queryKey, pageParam }) => {
      const page = await dropRefused(client, queryKey, getReports(profileId ?? "", pageParam), {
        keepOnRateLimit: true,
      });
      const cached = client.getQueryData<InfiniteData<typeof page>>(queryKey);
      await invalidateIfReportFinished(
        client,
        cached?.pages.flatMap((old) => old.items),
        page.items,
      );
      return page;
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: Boolean(profileId),
    refetchInterval: ({ state }) => {
      const pending = state.data?.pages.some((p) => p.items.some((r) => inProgress(r.status)));
      if (!pending) return false;
      return errorStatus(state.error) === 429 ? 60_000 : 10_000;
    },
  });
}

export function useSiblings(profileId: string | undefined) {
  const query = useQuery({
    queryKey: ["reports", "list", profileId, "siblings"],
    queryFn: async ({ client, queryKey }) => {
      const result = await dropRefused(client, queryKey, getReportSiblings(profileId ?? ""));
      const cached = client.getQueryData<typeof result>(queryKey);
      await invalidateIfReportFinished(client, cached?.items, result.items);
      return result;
    },
    enabled: Boolean(profileId),
    refetchInterval: (query) =>
      query.state.data?.items.some((item) => inProgress(item.status)) ? 10_000 : false,
  });

  return {
    data: query.data?.items,
    failed: !query.data && query.errorUpdateCount > 0,
    refetch: () => query.refetch(),
  };
}

const waitStart = new WeakMap<object, number>();

function reportQuery(id: string) {
  return queryOptions({
    queryKey: ["reports", id],
    queryFn: async ({ client, queryKey }) => {
      const report = await dropRefused(client, queryKey, getReport(id));
      const cached = client.getQueryData<typeof report>(queryKey);
      if (cached && inProgress(cached.status) && !inProgress(report.status)) {
        await client.invalidateQueries({ refetchType: "none" });
      }
      return report;
    },
    refetchInterval: (query) => {
      const { data, dataUpdateCount } = query.state;
      if (!data || !inProgress(data.status)) {
        waitStart.set(query, dataUpdateCount);
        return false;
      }
      if (dataUpdateCount - (waitStart.get(query) ?? 0) < 10) return reportPollMs.initial;
      return data.status === "paused" ? reportPollMs.paused : reportPollMs.active;
    },
  });
}

export function loadReport({ params }: { params: { reportId: string } }) {
  void ensureLoaderQuery(reportQuery(params.reportId)).catch(() => undefined);
}

export function useReport(id: string) {
  return useQuery(reportQuery(id));
}

const reportWaitMs = 15 * 60_000;

export function useReportDetail(id: string) {
  const client = useQueryClient();
  const [expiredId, setExpiredId] = useState<string>();
  const options = reportQuery(id);
  const report = useQuery({
    ...options,
    refetchInterval: expiredId === id ? false : options.refetchInterval,
  });
  const status = report.data?.status;
  const waiting = status === "queued" || status === "processing";
  const timedOut = waiting && expiredId === id;
  if (expiredId !== undefined && !timedOut) setExpiredId(undefined);

  useEffect(() => {
    if (!waiting || timedOut) return;
    const timer = window.setTimeout(() => setExpiredId(id), reportWaitMs);
    return () => window.clearTimeout(timer);
  }, [id, waiting, timedOut]);

  function retryLoad() {
    const updatedAt = client.getQueryState(options.queryKey)?.dataUpdatedAt ?? 0;
    void report.refetch().then((result) => {
      if (result.isSuccess && result.dataUpdatedAt > updatedAt) setExpiredId(undefined);
    });
  }

  return { report, timedOut, retryLoad };
}
