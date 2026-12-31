import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { watchAccount } from "@/common/utils/account-generation";
import { dropRefused } from "@/config/query-client";
import { watchReportData } from "@/modules/episodes";
import { getYearReview, writeYearReviewIntro } from "../api";

export function yearReviewQuery(profileId: string | undefined) {
  return queryOptions({
    queryKey: ["year-review", profileId],
    queryFn: ({ client, queryKey }) =>
      dropRefused(client, queryKey, getYearReview(profileId ?? "")),
    enabled: Boolean(profileId),
  });
}

export function useYearReview(profileId: string | undefined) {
  return useQuery(yearReviewQuery(profileId));
}

export function useWriteYearReviewIntro() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (profileId: string) => {
      const account = watchAccount();
      const isCurrent = watchReportData(queryClient);
      const review = await writeYearReviewIntro(profileId);
      account.check();
      return { account, isCurrent, review };
    },
    onSuccess: ({ account, isCurrent, review }, profileId) => {
      account.check();
      if (isCurrent(profileId)) {
        queryClient.setQueryData(yearReviewQuery(profileId).queryKey, review);
      }
    },
  });
}
