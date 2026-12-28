import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { ProblemError } from "@/common/utils/problem-error";

export function useRefusedQuery({ data, error }: { data: unknown; error: unknown }) {
  const queryClient = useQueryClient();
  const refused = error instanceof ProblemError && error.status < 500 && error.status !== 408;

  useEffect(() => {
    if (refused && data !== undefined) {
      void queryClient.resetQueries({ predicate: (query) => query.state.error === error });
    }
  }, [data, error, queryClient, refused]);

  return refused;
}
