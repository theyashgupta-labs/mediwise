import { useQuery } from "@tanstack/react-query";
import { dropCachedCopies, dropRefused } from "@/config/query-client";
import { getMarker } from "../api";

export function useMarker(reportId: string, markerKey: string) {
  return useQuery({
    queryKey: ["markers", reportId, markerKey],
    queryFn: ({ client, queryKey }) => {
      const load = dropCachedCopies(client, queryKey, getMarker(reportId, markerKey));
      return dropRefused(client, queryKey, load);
    },
  });
}
