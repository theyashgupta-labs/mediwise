import { formatShortPlainDate } from "@/common/utils/date";
import type { YearReview } from "../types";

export function validateYearReviewSearch(search: Record<string, unknown>) {
  return { profileId: typeof search.profileId === "string" ? search.profileId : undefined };
}

export function formatReviewDate(date: string) {
  return formatShortPlainDate(date);
}

export function movedCount({ moved, stillAtRisk }: YearReview) {
  const worse = stillAtRisk.filter((item) => "direction" in item && item.direction === "worsened");
  return moved.length + worse.length;
}
