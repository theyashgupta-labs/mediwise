import {
  type EnsureQueryDataOptions,
  MutationCache,
  type MutationMeta,
  type Query,
  QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { clearCrumbLabels } from "@/common/hooks/use-crumb-label";

function markQueriesStale(meta: MutationMeta | undefined) {
  void queryClient.invalidateQueries({ refetchType: "none" });
  if (meta?.skipDashboardRefetch !== true) {
    void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
  }
}

const nonRetryableStatuses = new Set([400, 403, 404, 409, 422, 429]);
const refusedErrors = new WeakSet<object>();
const serverResults = new WeakMap<Query, number>();
const droppedQueries = new WeakSet<Query>();

export function errorStatus(error: unknown) {
  if (typeof error !== "object" || error === null || !("status" in error)) return;
  return typeof error.status === "number" ? error.status : undefined;
}

function isRefused(error: unknown) {
  return typeof error === "object" && error !== null && refusedErrors.has(error);
}

function shouldRetryQuery(failureCount: number, error: unknown) {
  if (failureCount >= 3 || isRefused(error)) return false;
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
  if (event.type !== "updated") return;
  const { query } = event;
  if (event.action.type === "success" && !event.action.manual) {
    serverResults.set(query, (serverResults.get(query) ?? 0) + 1);
    droppedQueries.delete(query);
  } else if (droppedQueries.has(query) && query.state.data !== undefined) {
    query.setState({ data: undefined, status: "error" });
  }
  if (event.action.type === "error" && isRefused(event.action.error)) {
    query.setState({ data: undefined });
    clearCrumbLabels();
  }
  if (event.action.type !== "invalidate") return;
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

export async function dropRefused<T>(
  client: QueryClient,
  queryKey: QueryKey,
  load: Promise<T>,
): Promise<T> {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  const count = query && serverResults.get(query);
  try {
    return await load;
  } catch (error) {
    const status = errorStatus(error);
    if (
      typeof error === "object" &&
      error !== null &&
      status !== undefined &&
      status < 500 &&
      status !== 408 &&
      client.getQueryData(queryKey) !== undefined
    ) {
      refusedErrors.add(error);
      if (status !== 429 && query && serverResults.get(query) === count) {
        droppedQueries.add(query);
        query.setState({ data: undefined, status: "error", error: error as Error });
        clearCrumbLabels();
      }
    }
    throw error;
  }
}
