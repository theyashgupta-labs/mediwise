import { queryOptions, useQuery } from "@tanstack/react-query";
import { ensureLoaderQuery } from "@/config/query-client";
import { episodesQuery } from "@/modules/episodes";
import { loadActiveProfile } from "@/modules/profiles";
import { yearReviewQuery } from "@/modules/year-review";
import { getDashboard, getDashboardStatus } from "../api";
import type { Dashboard } from "../types";
import { familyQuery } from "./use-family";

function dashboardQuery(profileId: string | undefined) {
  return queryOptions({
    queryKey: ["dashboard", profileId],
    queryFn: () => getDashboard(profileId ?? ""),
    enabled: Boolean(profileId),
  });
}

export function loadDashboard() {
  void loadActiveProfile()
    .then((profile) => {
      if (!profile) return;
      return Promise.all([
        ensureLoaderQuery(dashboardQuery(profile.id)),
        ensureLoaderQuery(familyQuery),
        ensureLoaderQuery(episodesQuery(profile.id)),
        ensureLoaderQuery(yearReviewQuery(profile.id)),
      ]);
    })
    .catch(() => undefined);
}

/**
 * Loads the dashboard for one profile.
 *
 * @remarks
 * Polling the count avoids reloading the full history while the same reads continue.
 */
export function useDashboard(profileId: string | undefined) {
  const options = dashboardQuery(profileId);
  const dashboard = useQuery(options);
  useQuery({
    queryKey: ["dashboard-status", profileId],
    enabled: (dashboard.data?.processingCount ?? 0) > 0,
    refetchInterval: 5_000,
    queryFn: async ({ client }) => {
      const status = await getDashboardStatus(profileId ?? "");
      const cached = client.getQueryData<Dashboard>(options.queryKey);
      if (cached && cached.processingCount !== status.processingCount) {
        void client.invalidateQueries(
          { predicate: (query) => query.queryKey[0] !== "dashboard-status" },
          { cancelRefetch: false },
        );
      }
      return status;
    },
  });
  return dashboard;
}
