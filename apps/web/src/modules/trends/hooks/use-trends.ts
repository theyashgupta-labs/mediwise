import { queryOptions, useQuery } from "@tanstack/react-query";
import { dropCachedCopies, dropRefused, ensureLoaderQuery } from "@/config/query-client";
import { loadActiveProfile } from "@/modules/profiles";
import { getTrend, getTrends } from "../api";

function trendsQuery(profileId: string | undefined) {
  return queryOptions({
    queryKey: ["trends", profileId],
    queryFn: ({ client, queryKey }) => {
      const load = dropCachedCopies(client, queryKey, getTrends(profileId ?? ""));
      return dropRefused(client, queryKey, load);
    },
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
    queryFn: ({ client, queryKey }) => {
      const load = dropCachedCopies(client, queryKey, getTrend(profileId ?? "", markerKey));
      return dropRefused(client, queryKey, load);
    },
    enabled: Boolean(profileId),
  });
}
