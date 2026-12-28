import { useQuery } from "@tanstack/react-query";
import { dropRefused } from "@/config/query-client";
import { getComparison, getEarlierValues } from "../api";
import type { ComparisonQuery } from "../types";

export function useComparison(query: ComparisonQuery) {
  return useQuery({
    queryKey: ["trends", "compare", query],
    queryFn: ({ client, queryKey }) => dropRefused(client, queryKey, getComparison(query)),
    enabled: Boolean(query.b ?? query.profileId),
  });
}

export function useEarlierValues(reportId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["trends", "earlier", reportId],
    queryFn: () => getEarlierValues(reportId),
    enabled,
  });
}
