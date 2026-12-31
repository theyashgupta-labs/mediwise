import {
  type InfiniteData,
  type QueryFilters,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { clearCrumbLabels } from "@/common/hooks/use-crumb-label";
import { requestFailed } from "@/common/utils/problem-error";
import { discardQueries } from "@/config/query-client";
import { discardReportDerivedQueries } from "@/modules/episodes";
import { deleteReport, type getReports } from "../api";

const reportLists: QueryFilters = {
  queryKey: ["reports", "list"],
  predicate: (query) => query.queryKey.length === 3,
};

/**
 * Deletes a report and refreshes the credit balance and remaining report queries.
 *
 * @remarks
 * Refetching the deleted report would flash a 404 before the page navigates away.
 */
export function useDeleteReport() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; profileId: string }) => {
      if (navigator.onLine === false) requestFailed();
      return deleteReport(id);
    },
    networkMode: "always",
    meta: { keepCacheOnDeletionRefusal: true },
    onSuccess: async (_data, { id, profileId }) => {
      queryClient.removeQueries({ queryKey: ["reports", id], exact: true });
      discardQueries(queryClient, { queryKey: ["trends"] });
      discardQueries(queryClient, { queryKey: ["markers"] });
      discardReportDerivedQueries(queryClient, profileId);
      clearCrumbLabels();
      await queryClient.cancelQueries(reportLists);
      queryClient.setQueriesData<InfiniteData<Awaited<ReturnType<typeof getReports>>>>(
        reportLists,
        (list) => {
          if (!list?.pages.some((page) => page.items.some((item) => item.id === id))) return;
          return {
            ...list,
            pages: list.pages.map((page) => ({
              ...page,
              items: page.items.filter((item) => item.id !== id),
            })),
          };
        },
      );
      return Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["reports"],
          predicate: (query) => query.queryKey[1] !== id,
        }),
        queryClient.invalidateQueries({ queryKey: ["me"] }),
      ]);
    },
  });
}
