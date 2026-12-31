import {
  type InfiniteData,
  type QueryFilters,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { clearCrumbLabels } from "@/common/hooks/use-crumb-label";
import { getT } from "@/common/hooks/use-locale";
import { AccountChangedError } from "@/common/utils/account-generation";
import { discardQueries, errorStatus } from "@/config/query-client";
import { discardReportDerivedQueries } from "@/modules/episodes";
import { deleteReport, type getReports } from "../api";
import type { ReportDetail } from "../types";

const offlineRefusals = new WeakSet<Error>();

function isUncertainReportDeletion(error: Error) {
  if (offlineRefusals.has(error) || error instanceof AccountChangedError) return false;
  const status = errorStatus(error);
  return status === undefined || status === 408 || status >= 500;
}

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

  function discardReportDetails(id: string, profileId: string, uncertain: boolean) {
    discardQueries(queryClient, {
      queryKey: ["reports"],
      predicate: ({ queryKey }) => {
        if (queryKey.length !== 2) return false;
        if (queryKey[1] === id) return uncertain;
        const owner = queryClient.getQueryData<ReportDetail>(queryKey)?.profileId;
        return typeof owner !== "string" || !owner.trim() || owner === profileId;
      },
    });
    queryClient.removeQueries({ queryKey: ["reports", "shared"], type: "inactive" });
  }

  function discardDerivedData(profileId: string, uncertainDeletion = false) {
    discardQueries(queryClient, { queryKey: ["trends"] });
    discardQueries(queryClient, { queryKey: ["markers"] });
    discardReportDerivedQueries(queryClient, profileId, uncertainDeletion);
    discardQueries(queryClient, { queryKey: ["dashboard", profileId], exact: true });
    discardQueries(queryClient, { queryKey: ["dashboard", "family"], exact: true });
  }

  const remove = useMutation({
    mutationFn: ({ id }: { id: string; profileId: string }) => {
      if (navigator.onLine === false) {
        const error = new Error(getT().common.requestFailed);
        offlineRefusals.add(error);
        throw error;
      }
      return deleteReport(id);
    },
    networkMode: "always",
    meta: { keepCacheOnDeletionRefusal: true, skipDashboardRefetch: true },
    onError: (error, { id, profileId }) => {
      if (isUncertainReportDeletion(error)) {
        discardReportDetails(id, profileId, true);
        discardQueries(queryClient, { queryKey: ["reports", "list", profileId] });
        discardDerivedData(profileId, true);
        clearCrumbLabels();
      }
    },
    onSuccess: async (...[, { id, profileId }]) => {
      queryClient.removeQueries({ queryKey: ["reports", id], exact: true });
      discardReportDetails(id, profileId, false);
      discardQueries(queryClient, {
        queryKey: ["reports", "list", profileId, "siblings"],
        exact: true,
      });
      discardDerivedData(profileId);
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
  return { ...remove, uncertain: remove.error ? isUncertainReportDeletion(remove.error) : false };
}
