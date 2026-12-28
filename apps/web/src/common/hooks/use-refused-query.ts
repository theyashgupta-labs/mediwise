import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { ProblemError } from "@/common/utils/problem-error";

type RefusedQuery = {
  data: unknown;
  error: unknown;
  failureReason?: unknown;
};

export function useRefusedQuery({ data, error, failureReason }: RefusedQuery) {
  const queryClient = useQueryClient();
  const reason = failureReason ?? error;
  const refused = reason instanceof ProblemError && reason.status < 500 && reason.status !== 408;

  useEffect(() => {
    if (refused && data !== undefined) {
      void queryClient.resetQueries({
        predicate: (query) =>
          query.state.fetchFailureReason === reason || query.state.error === reason,
      });
    }
  }, [data, reason, queryClient, refused]);

  return refused;
}
