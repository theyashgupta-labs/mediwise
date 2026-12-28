import { useState } from "react";
import { ProblemError } from "@/common/utils/problem-error";
import { useSignInUnavailable } from "./use-sign-in-unavailable";

type LoadQuery = { data: unknown; error: Error | null };
type Refusal = { id: string; status: number };

/**
 * Selects the failure page for a load or refresh.
 *
 * @remarks
 * A temporary failure after a refusal cannot confirm that the reader has access again.
 */
export function useLoadFailure(id: string, query: LoadQuery): "notFound" | "error" | undefined {
  const unavailable = useSignInUnavailable();
  const [refusal, setRefusal] = useState<Refusal>();
  if (!query.error) {
    if (refusal) setRefusal(undefined);
    return;
  }

  const responseStatus = query.error instanceof ProblemError ? query.error.status : undefined;
  const status = unavailable !== undefined ? 401 : responseStatus;
  const previous = refusal?.id === id ? refusal.status : undefined;
  const refused = status !== undefined && status < 500 && status !== 408 ? status : previous;
  if (refused !== undefined && refused !== previous) setRefusal({ id, status: refused });

  if (refused === 404) return "notFound";
  if (refused !== undefined || query.data === undefined) return "error";
}
