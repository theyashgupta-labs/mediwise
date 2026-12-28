import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatLocalDate } from "@/common/utils/date";
import { downloadFile } from "@/common/utils/download";
import { requestFailed } from "@/common/utils/problem-error";
import { deleteMe, exportMe, getMe, updateMe } from "../api";

export const meQuery = queryOptions({ queryKey: ["me"], queryFn: getMe });

export function useMe() {
  return useQuery(meQuery);
}

/**
 * Account mutations: rename, download the data export, delete everything.
 *
 * @remarks
 * The download saves the JSON without the file links, which stop working after 5 minutes.
 * A rename refreshes `profiles` too because the name is the self profile's name. A delete refetches nothing, because a refetch would create a new self profile for the deleted user.
 */
export function useMeMutations() {
  const queryClient = useQueryClient();
  return {
    update: useMutation({
      mutationFn: updateMe,
      onSuccess: () =>
        Promise.all([
          queryClient.invalidateQueries({ queryKey: ["me"] }),
          queryClient.invalidateQueries({ queryKey: ["profiles"] }),
        ]),
    }),
    download: useMutation({
      mutationFn: exportMe,
      onSuccess: (data) =>
        downloadFile(
          new Blob([JSON.stringify({ ...data, files: undefined }, null, 2)], {
            type: "application/json",
          }),
          `mediwise-export-${formatLocalDate(new Date())}.json`,
        ),
    }),
    remove: useMutation({
      mutationFn: () => {
        if (navigator.onLine === false) requestFailed();
        return deleteMe();
      },
      networkMode: "always",
    }),
  };
}
