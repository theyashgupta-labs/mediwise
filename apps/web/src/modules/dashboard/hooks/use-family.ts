import { queryOptions, useQuery } from "@tanstack/react-query";
import { dropRefused } from "@/config/query-client";
import { getFamily } from "../api";

export const familyQuery = queryOptions({
  queryKey: ["dashboard", "family"],
  queryFn: ({ client, queryKey }) => dropRefused(client, queryKey, getFamily()),
});

export function useFamily() {
  return useQuery(familyQuery);
}
