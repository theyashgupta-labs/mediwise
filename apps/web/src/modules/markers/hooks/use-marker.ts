import { useQuery } from "@tanstack/react-query";
import { dropTrendsList } from "@/common/utils/drop-trends-list";
import { getMarker } from "../api";

export function useMarker(reportId: string, markerKey: string) {
  return useQuery({
    queryKey: ["markers", reportId, markerKey],
    queryFn: ({ client }) => dropTrendsList(client, getMarker(reportId, markerKey)),
  });
}
