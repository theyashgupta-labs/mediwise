import { useQuery } from "@tanstack/react-query";
import { dropRefused, dropTrendsList } from "@/config/query-client";
import { getMarker } from "../api";

export function useMarker(reportId: string, markerKey: string) {
  return useQuery({
    queryKey: ["markers", reportId, markerKey],
    queryFn: ({ client, queryKey }) =>
      dropRefused(client, queryKey, dropTrendsList(client, getMarker(reportId, markerKey))),
  });
}
