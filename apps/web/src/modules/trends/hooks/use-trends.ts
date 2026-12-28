import { queryOptions, useQuery } from "@tanstack/react-query";
import { dropTrendsList } from "@/common/utils/drop-trends-list";
import { ensureLoaderQuery } from "@/config/query-client";
import { loadActiveProfile } from "@/modules/profiles";
import { getTrend, getTrends } from "../api";

function trendsQuery(profileId: string | undefined) {
  return queryOptions({
    queryKey: ["trends", profileId],
    queryFn: () => getTrends(profileId ?? ""),
    enabled: Boolean(profileId),
  });
}

export function loadTrends() {
  void loadActiveProfile()
    .then((profile) => {
      if (profile) return ensureLoaderQuery(trendsQuery(profile.id));
    })
    .catch(() => undefined);
}

export function useTrends(profileId: string | undefined) {
  return useQuery(trendsQuery(profileId));
}

export function useTrend(profileId: string | undefined, markerKey: string) {
  return useQuery({
    queryKey: ["trends", profileId, markerKey],
    queryFn: ({ client }) => dropTrendsList(client, getTrend(profileId ?? "", markerKey)),
    enabled: Boolean(profileId),
  });
}
