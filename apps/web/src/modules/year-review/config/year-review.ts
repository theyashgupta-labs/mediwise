import { formatShortPlainDate } from "@/common/utils/date";
import type { YearReview } from "../types";

export function validateYearReviewSearch(search: Record<string, unknown>) {
  return { profileId: typeof search.profileId === "string" ? search.profileId : undefined };
}

export function formatReviewDate(date: string) {
  return formatShortPlainDate(date);
}

export function countedMoves({ moved, conflicts }: YearReview) {
  const disputed = new Set(conflicts?.map(({ markerKey }) => markerKey));
  return moved.filter(
    ({ markerKey, direction }) => direction !== "improved" || !disputed.has(markerKey),
  );
}

export function movedCount(review: YearReview, moved = countedMoves(review)) {
  const worse = review.stillAtRisk.filter(
    (item) => "direction" in item && item.direction === "worsened",
  );
  return moved.length + worse.length;
}
