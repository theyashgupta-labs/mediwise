import {
  type EnsureQueryDataOptions,
  MutationCache,
  type MutationMeta,
  type Query,
  QueryClient,
  type QueryKey,
} from "@tanstack/react-query";

function markQueriesStale(meta: MutationMeta | undefined) {
  void queryClient.invalidateQueries({ refetchType: "none" });
  if (meta?.skipDashboardRefetch !== true) {
    void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
  }
}

const nonRetryableStatuses = new Set([400, 403, 404, 409, 422, 429]);

function shouldRetryQuery(failureCount: number, error: unknown) {
  if (failureCount >= 3) return false;
  if (typeof error !== "object" || error === null || !("status" in error)) return true;
  return typeof error.status !== "number" || !nonRetryableStatuses.has(error.status);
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
