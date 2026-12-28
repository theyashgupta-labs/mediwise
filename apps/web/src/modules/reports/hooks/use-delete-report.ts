import { useMutation, useQueryClient } from "@tanstack/react-query";
import { clearCrumbLabels } from "@/common/hooks/use-crumb-label";
import { requestFailed } from "@/common/utils/problem-error";
import { discardQueries } from "@/config/query-client";
import { deleteReport } from "../api";

/**
 * Deletes a report and refreshes the credit balance and remaining report queries.
 *
 * @remarks
 * Refetching the deleted report would flash a 404 before the page navigates away.
 */
export function useDeleteReport() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => {
      if (navigator.onLine === false) requestFailed();
      return deleteReport(id);
    },
    networkMode: "always",
    onSuccess: (_data, id) => {
      queryClient.removeQueries({ queryKey: ["reports", id], exact: true });
      discardQueries(queryClient, { queryKey: ["trends"] });
      discardQueries(queryClient, { queryKey: ["markers"] });
      clearCrumbLabels();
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
