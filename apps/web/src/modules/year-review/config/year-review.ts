import { formatShortPlainDate } from "@/common/utils/date";
import type { YearReview } from "../types";

export function validateYearReviewSearch(search: Record<string, unknown>) {
  return { profileId: typeof search.profileId === "string" ? search.profileId : undefined };
}

export function formatReviewDate(date: string) {
  return formatShortPlainDate(date);
}

export function reviewPresentation(
  review: YearReview,
  profileId = "",
  label?: string,
  conflictText?: string,
) {
  const { moved, conflicts, measuredOnce } = review;
  const hasConflict = Boolean(conflicts?.length);
  const disputed = new Map<string, YearReview["moved"][number] | undefined>(
    conflicts?.map(({ markerKey }) => [markerKey, undefined]),
  );
  const counted = moved.filter((item) => {
    if (item.direction !== "improved" || !disputed.has(item.markerKey)) return true;
    if (!disputed.get(item.markerKey)) disputed.set(item.markerKey, item);
    return false;
  });
  const textMarkers = new Set(
    conflicts
      ?.filter(({ days }) => days.some(({ textReadings }) => textReadings?.length))
      .map(({ markerKey }) => markerKey),
  );
  return {
    measuredOnce: measuredOnce.filter(({ markerKey }) => !textMarkers.has(markerKey)),
    moved: counted,
    intro: hasConflict ? conflictText : review.intro?.join(" "),
    showRisk: (!review.unchecked && !hasConflict) || review.stillAtRisk.length > 0,
    conflictList: {
      profileId,
      markers: conflicts?.map((marker) => {
        const item = disputed.get(marker.markerKey);
        const once = textMarkers.has(marker.markerKey)
          ? measuredOnce.find(({ markerKey }) => markerKey === marker.markerKey)
          : undefined;
        const repeated =
          once &&
          marker.days.some(
            ({ date, readings }) =>
              date === once.date &&
              readings.some(
                ({ value, status, unit }) =>
                  value === once.value && status === once.status && unit === once.unit,
              ),
          );
        return {
          ...marker,
          observation: repeated ? undefined : once,
          comparison: item && { item, start: item.from, status: true, label },
        };
      }),
    },
  };
}

export function movedCount(review: YearReview, moved = reviewPresentation(review).moved) {
  const worse = review.stillAtRisk.filter(
    (item) => "direction" in item && item.direction === "worsened",
  );
  return moved.length + worse.length;
}
