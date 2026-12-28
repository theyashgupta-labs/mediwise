import {
  type EnsureQueryDataOptions,
  MutationCache,
  type MutationMeta,
  type Query,
  QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { clearCrumbLabels } from "@/common/hooks/use-crumb-label";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";

function markQueriesStale(meta: MutationMeta | undefined) {
  void queryClient.invalidateQueries({ refetchType: "none" });
  if (meta?.skipDashboardRefetch !== true) {
    void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
  }
}

const nonRetryableStatuses = new Set([400, 403, 404, 409, 422, 429]);

function errorStatus(error: unknown) {
  if (typeof error !== "object" || error === null || !("status" in error)) return;
  return typeof error.status === "number" ? error.status : undefined;
}

function shouldRetryQuery(failureCount: number, error: unknown) {
  if (failureCount >= 3) return false;
  const status = errorStatus(error);
  return status === undefined || !nonRetryableStatuses.has(status);
}

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, retry: shouldRetryQuery } },
  mutationCache: new MutationCache({
    onSuccess: (_data, _variables, _result, mutation) => markQueriesStale(mutation.meta),
    onError: (_error, _variables, _result, mutation) => markQueriesStale(mutation.meta),
  }),
});

const loaderQueries = new WeakSet<Query>();

queryClient.getQueryCache().subscribe((event) => {
  if (event.type !== "updated" || event.action.type !== "invalidate") return;
  const { query } = event;
  if (
    loaderQueries.has(query) &&
    query.getObserversCount() === 0 &&
    query.state.fetchStatus === "fetching" &&
    query.state.data === undefined
  ) {
    void query.cancel({ revert: true });
  }
});

export function ensureLoaderQuery<TData, TKey extends QueryKey>(
  options: EnsureQueryDataOptions<TData, Error, TData, TKey>,
) {
  queryClient.removeQueries({
    queryKey: options.queryKey,
    exact: true,
    type: "inactive",
    predicate: (query) => query.state.status === "error" && query.state.data === undefined,
  });
  const retry = options.retry ?? queryClient.getDefaultOptions().queries?.retry ?? shouldRetryQuery;
  const pending = queryClient.ensureQueryData({ ...options, retry });
  const query = queryClient.getQueryCache().find({ queryKey: options.queryKey, exact: true });
  if (query) loaderQueries.add(query);
  return pending;
}

/**
 * Clears cached data for a refused query before rethrowing the load error.
 *
 * @remarks
 * A later outage or a return to the page must not reveal data after access was refused.
 * Breadcrumb labels retain titles independently of the query cache.
 */
export async function dropRefused<T>(
  client: QueryClient,
  queryKey: QueryKey,
  load: Promise<T>,
): Promise<T> {
  try {
    return await load;
  } catch (error) {
    const status = errorStatus(error);
    const temporary =
      signInUnavailable.get() === undefined &&
      (status === undefined || status === 408 || status >= 500);
    if (!temporary) {
      const query = client.getQueryCache().find({ queryKey, exact: true });
      if (query?.state.data !== undefined) {
        query.setState({ data: undefined, status: "pending" });
        clearCrumbLabels();
      }
    }
    throw error;
  }
}
