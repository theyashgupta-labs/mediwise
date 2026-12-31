import type { ComparisonQuery, Direction, TrendSearch, TrendStatus } from "../types";

export const trendDirections: Direction[] = ["worsening", "improving", "stable"];

export const trendStatuses: TrendStatus[] = ["risk", "watch", "optimal"];

/**
 * Reads the Trends filters from the URL, so a shared link opens the same view.
 *
 * @remarks
 * An unknown value drops out, so an old or edited link never filters on a value no chip can clear.
 */
export function validateTrendsSearch(search: Record<string, unknown>): TrendSearch {
  const pick = <T extends string>(value: unknown, allowed: T[]) =>
    allowed.find((item) => item === value);
  return {
    category: typeof search.category === "string" && search.category ? search.category : undefined,
    direction: pick(search.direction, trendDirections),
    status: pick(search.status, trendStatuses),
    sort: search.sort === "name" ? "name" : undefined,
  };
}

export function validateTrendSearch(search: Record<string, unknown>): { profileId?: string } {
  return { profileId: typeof search.profileId === "string" ? search.profileId : undefined };
}

export function validateCompareSearch(
  search: Record<string, unknown>,
): Pick<ComparisonQuery, "a" | "b"> {
  const id = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  return { a: id(search.a), b: id(search.b) };
}
