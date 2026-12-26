import { queryOptions, useQuery } from "@tanstack/react-query";
import { getFamily } from "../api";

export const familyQuery = queryOptions({ queryKey: ["dashboard", "family"], queryFn: getFamily });

export function useFamily() {
  return useQuery(familyQuery);
}
