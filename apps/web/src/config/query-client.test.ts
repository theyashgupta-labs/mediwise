import { QueryObserver, queryOptions } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { ensureLoaderQuery, queryClient } from "./query-client";

const defaults = queryClient.getDefaultOptions();

afterEach(() => {
  queryClient.clear();
  queryClient.setDefaultOptions(defaults);
});

test.each([
  { retry: undefined, attempts: 4 },
  { retry: false, attempts: 1 },
])("a loader makes $attempts attempts with retry set to $retry", async ({ retry, attempts }) => {
  if (retry !== undefined) {
    queryClient.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retry } });
  }
  let calls = 0;
  const options = queryOptions({
    queryKey: ["loader"],
    queryFn: async () => {
      calls++;
      throw new Error("Request failed");
    },
    retryDelay: 0,
  });

  await expect(ensureLoaderQuery(options)).rejects.toThrow("Request failed");
  expect(calls).toBe(attempts);
});

function pendingRequest() {
  let release!: (value: string) => void;
  const response = new Promise<string>((resolve) => {
    release = resolve;
  });
  const queryFn = vi.fn(async () => "new").mockReturnValueOnce(response);
  const options = queryOptions({ queryKey: ["page"], queryFn });
  return { options, queryFn, release };
}

test("mounting refetches after an invalidated loader returns an old response", async () => {
  const { options, queryFn, release } = pendingRequest();
  const pending = ensureLoaderQuery(options).catch(() => undefined);
  await queryClient.invalidateQueries();
  release("old");
  await pending;

  const observer = new QueryObserver(queryClient, options);
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    expect(queryFn).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe("new"));
  } finally {
    unsubscribe();
  }
});

test("invalidation preserves an unobserved refresh of cached null data", async () => {
  const { options, release } = pendingRequest();
  queryClient.setQueryData(["page"], null);
  const pending = queryClient.fetchQuery({ ...options, staleTime: 0 });
  await queryClient.invalidateQueries();
  release("refreshed");
  await expect(pending).resolves.toBe("refreshed");
});

test("invalidation preserves the first request after an observer joins", async () => {
  const { options, queryFn, release } = pendingRequest();
  const pending = ensureLoaderQuery(options);
  const observer = new QueryObserver(queryClient, options);
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    await queryClient.invalidateQueries({ refetchType: "none" });
    release("observed");
    await expect(pending).resolves.toBe("observed");
    expect(observer.getCurrentResult().data).toBe("observed");
    expect(queryFn).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
  }
});
