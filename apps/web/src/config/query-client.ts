import {
  type EnsureQueryDataOptions,
  MutationCache,
  type MutationMeta,
  QueryClient,
  type QueryKey,
} from "@tanstack/react-query";

function markQueriesStale(meta: MutationMeta | undefined) {
  void queryClient.invalidateQueries({ refetchType: "none" });
  if (meta?.skipDashboardRefetch !== true) {
    void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
  }
}

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000 } },
  mutationCache: new MutationCache({
    onSuccess: (_data, _variables, _result, mutation) => markQueriesStale(mutation.meta),
    onError: (_error, _variables, _result, mutation) => markQueriesStale(mutation.meta),
  }),
});

queryClient.getQueryCache().subscribe((event) => {
  if (event.type !== "updated" || event.action.type !== "invalidate") return;
  const { query } = event;
  if (
    query.meta?.loader === true &&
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
  const retry = queryClient.getDefaultOptions().queries?.retry ?? 3;
  const meta = { ...options.meta, loader: true };
  return queryClient.ensureQueryData({ ...options, meta, retry });
}
