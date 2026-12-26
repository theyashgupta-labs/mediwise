import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getYearReview, writeYearReviewIntro } from "../api";

export function yearReviewQuery(profileId: string | undefined) {
  return queryOptions({
    queryKey: ["year-review", profileId],
    queryFn: () => getYearReview(profileId ?? ""),
    enabled: Boolean(profileId),
  });
}

export function useYearReview(profileId: string | undefined) {
  return useQuery(yearReviewQuery(profileId));
}

export function useWriteYearReviewIntro() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: writeYearReviewIntro,
    onSuccess: (review, profileId) => queryClient.setQueryData(["year-review", profileId], review),
  });
}
