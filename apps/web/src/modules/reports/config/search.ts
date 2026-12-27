import type { MarkerFilter } from "../types";

export function validateReportSearch(search: Record<string, unknown>): {
  show?: Exclude<MarkerFilter, "all">;
} {
  const { show } = search;
  return show === "risk" || show === "watch" || show === "optimal" ? { show } : {};
}
