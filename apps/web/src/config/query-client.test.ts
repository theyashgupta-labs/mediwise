/** @vitest-environment jsdom */
import {
  isCancelledError,
  MutationObserver,
  QueryClient,
  QueryObserver,
  queryOptions,
} from "@tanstack/react-query";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { clearCrumbLabels, useCrumbLabel, useCrumbLabels } from "@/common/hooks/use-crumb-label";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { problemError } from "@/common/utils/problem-error";
import { ProblemError } from "@/common/utils/problem-error-class";
import { dropCachedCopies, dropRefused, ensureLoaderQuery, queryClient } from "./query-client";

const defaults = queryClient.getDefaultOptions();

afterEach(() => {
  cleanup();
  clearCrumbLabels();
  signInUnavailable.set(undefined);
  queryClient.clear();
  queryClient.setDefaultOptions(defaults);
});

test("a deletion 401 during a session check outage preserves cache freshness", async () => {
  const queryKey = ["reports", "sample"];
  const report = { title: "Sample panel" };
  const refusal = Object.assign(new Error("Unavailable"), { status: 401 });
  queryClient.setQueryData(queryKey, report);
  const deletion = new MutationObserver(queryClient, {
    mutationFn: () => Promise.reject(refusal),
    meta: { keepCacheOnDeletionRefusal: true },
  });

  await expect(deletion.mutate(undefined)).rejects.toBe(refusal);
  expect(queryClient.getQueryData(queryKey)).toBe(report);
  expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
});

test("failed episode validation keeps cached data and stops GET retries", async () => {
  const queryKey = ["episodes", "sample"];
  const episode = { summary: ["Validated summary."] };
  queryClient.setQueryData(queryKey, episode);
  const body = JSON.stringify({
    title: "Internal Server Error",
    code: "episode_validation_failed",
  });
  const get = vi.fn(async () => {
    throw await problemError(new Response(body, { status: 500 }));
  });

  await expect(
    queryClient.fetchQuery({
      queryKey,
      staleTime: 0,
      retryDelay: 0,
      queryFn: ({ client }) => dropRefused(client, queryKey, get()),
    }),
  ).rejects.toMatchObject({ status: 500, code: "episode_validation_failed" });

  expect(get).toHaveBeenCalledOnce();
  expect(queryClient.getQueryData(queryKey)).toBe(episode);
});

test.each([
  ["missing marker", null, true],
  ["401", new ProblemError("Unauthorized", 401), true],
  ["outage 401", Object.assign(new Error("Unavailable"), { status: 401 }), true],
  ["403", new ProblemError("Forbidden", 403), true],
  ["404", new ProblemError("Not found", 404), true],
  ["loaded marker", { value: 3 }, false],
  ["500", new ProblemError("Server error", 500), false],
  ["408", new ProblemError("Timeout", 408), false],
  ["network error", new Error("Offline"), false],
] as const)(
  "%s preserves the source query and clears other cached copies only on refusal",
  async (_, outcome, remove) => {
    const client = new QueryClient();
    const sourceKey = ["markers", "r1", "tsh"];
    const otherKeys = [
      ["trends", "p1"],
      ["trends", "p2"],
      ["trends", "p1", "tsh"],
      ["trends", "compare", { profileId: "p1" }],
      ["trends", "earlier", "r1"],
      ["markers", "r2", "tsh"],
    ];
    client.setQueryData(sourceKey, [2]);
    client.setQueryData(["reports", "r1"], [1]);
    for (const key of otherKeys) client.setQueryData(key, [3]);

    if (outcome instanceof Error) {
      await expect(dropCachedCopies(client, sourceKey, Promise.reject(outcome))).rejects.toBe(
        outcome,
      );
    } else {
      await expect(dropCachedCopies(client, sourceKey, Promise.resolve(outcome))).resolves.toBe(
        outcome,
      );
    }

    expect(client.getQueryData(sourceKey)).toEqual([2]);
    expect(client.getQueryData(["reports", "r1"])).toEqual([1]);
    for (const key of otherKeys) {
      if (remove) expect(client.getQueryState(key)).toBeUndefined();
      else expect(client.getQueryData(key)).toEqual([3]);
    }
  },
);

test("two observed trends lists finish their outage 401 retries without a loop", async () => {
  function observe(profileId: string) {
    const queryKey = ["trends", profileId];
    let calls = 0;
    const observer = new QueryObserver(queryClient, {
      queryKey,
      retry: 2,
      retryDelay: 0,
      queryFn: async () => {
        calls += 1;
        if (calls > 4) throw new Error("Too many requests");
        await new Promise((resolve) => setTimeout(resolve));
        const error = Object.assign(new Error("Unavailable"), { status: 401 });
        const load = dropCachedCopies(queryClient, queryKey, Promise.reject(error));
        return dropRefused(queryClient, queryKey, load);
      },
    });
    const unsubscribe = observer.subscribe(() => undefined);
    return { observer, unsubscribe, calls: () => calls };
  }

  const lists = [observe("p1"), observe("p2")];
  try {
    await vi.waitFor(() => {
      for (const { observer } of lists) {
        expect(observer.getCurrentResult().fetchStatus).toBe("idle");
      }
    });
    for (const list of lists) {
      expect(list.calls()).toBeGreaterThanOrEqual(3);
      expect(list.calls()).toBeLessThanOrEqual(4);
      expect(list.observer.getCurrentResult()).toMatchObject({
        status: "error",
        error: { status: 401 },
      });
    }
  } finally {
    for (const list of lists) list.unsubscribe();
  }
});

test("a refused marker restarts a trends list retrying its first load after a 500", async () => {
  const queryKey = ["trends", "p1"];
  const failure = new ProblemError("Server error", 500);
  let finishRetry!: (values: number[]) => void;
  const retry = new Promise<number[]>((resolve) => {
    finishRetry = resolve;
  });
  const queryFn = vi
    .fn(async () => [7])
    .mockRejectedValueOnce(failure)
    .mockReturnValueOnce(retry);
  vi.useFakeTimers();
  const observer = new QueryObserver(queryClient, {
    queryKey,
    queryFn,
    retry: 1,
    retryDelay: 1_000,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult()).toMatchObject({
      data: undefined,
      fetchStatus: "fetching",
      failureCount: 1,
      failureReason: failure,
    });

    const refused = new ProblemError("Forbidden", 403);
    await expect(
      dropCachedCopies(queryClient, ["markers", "r1", "tsh"], Promise.reject(refused)),
    ).rejects.toBe(refused);
    expect(queryFn).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data).toEqual([7]);

    finishRetry([3]);
    await vi.advanceTimersByTimeAsync(0);
    expect(queryClient.getQueryData(queryKey)).toEqual([7]);
  } finally {
    unsubscribe();
    vi.useRealTimers();
  }
});

test.each(["loaded", "pending"])(
  "a refused marker clears and refetches a %s trends list for its observer",
  async (state) => {
    const queryKey = ["trends", "p1"];
    let finishFirst!: (values: number[]) => void;
    let finishRefresh!: (values: number[]) => void;
    const first = new Promise<number[]>((resolve) => {
      finishFirst = resolve;
    });
    const refresh = new Promise<number[]>((resolve) => {
      finishRefresh = resolve;
    });
    const queryFn = vi.fn(() => refresh).mockReturnValueOnce(first);
    const observer = new QueryObserver(queryClient, { queryKey, queryFn });
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      expect(queryFn).toHaveBeenCalledTimes(1);
      if (state === "loaded") {
        finishFirst([3]);
        await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual([3]));
      } else {
        expect(observer.getCurrentResult().isPending).toBe(true);
      }

      const error = new ProblemError("Forbidden", 403);
      await expect(
        dropCachedCopies(queryClient, ["markers", "r1", "tsh"], Promise.reject(error)),
      ).rejects.toBe(error);
      expect(observer.getCurrentResult().data).toBeUndefined();
      expect(queryFn).toHaveBeenCalledTimes(2);

      if (state === "pending") finishFirst([3]);
      finishRefresh([7]);
      await vi.waitFor(() =>
        expect(observer.getCurrentResult()).toMatchObject({ status: "success", data: [7] }),
      );
    } finally {
      unsubscribe();
    }
  },
);

test("a query can keep cached data on a rate limit", async () => {
  const queryKey = ["reports", "list", "sample"];
  queryClient.setQueryData(queryKey, ["panel"]);
  const error = new ProblemError("Rate limit", 429);
  await expect(
    queryClient.fetchQuery({
      queryKey,
      staleTime: 0,
      queryFn: () =>
        dropRefused(queryClient, queryKey, Promise.reject(error), { keepOnRateLimit: true }),
    }),
  ).rejects.toBe(error);
  expect(queryClient.getQueryData(queryKey)).toEqual(["panel"]);
});

test.each([
  { failure: "network", keep: true },
  { failure: 408, keep: true },
  { failure: 500, keep: true },
  { failure: 503, keep: true },
  { failure: 401, keep: false },
  { failure: 403, keep: false },
  { failure: 404, keep: false },
  { failure: 429, keep: false },
  { failure: "503 during a sign-in outage", keep: true },
])("the query and breadcrumb follow the cache rule for $failure", async ({ failure, keep }) => {
  const queryKey = ["reports", "one"];
  const relatedKey = [...queryKey, "files"];
  const report = { title: "Sample panel" };
  queryClient.setQueryData(relatedKey, ["sample.pdf"]);
  queryClient.setQueryData(queryKey, report);
  const path = "/reports/one";
  renderHook(() => useCrumbLabel(path, report.title)).unmount();
  const outage = failure === "503 during a sign-in outage";
  if (outage) signInUnavailable.set("Unavailable");
  const error = new Error("Request failed");
  const status = outage ? 503 : failure;
  if (typeof status === "number") Object.assign(error, { status });

  const pending = queryClient.fetchQuery({
    queryKey,
    queryFn: () => dropRefused(queryClient, queryKey, Promise.reject(error)),
    staleTime: 0,
    retryDelay: 0,
  });
  await expect(pending).rejects.toBe(error);
  expect(queryClient.getQueryData(queryKey)).toEqual(keep ? report : undefined);
  expect(queryClient.getQueryState(queryKey)?.status).toBe("error");
  expect(queryClient.getQueryData(relatedKey)).toEqual(["sample.pdf"]);
  expect(renderHook(useCrumbLabels).result.current.has(path)).toBe(keep);
});

test.each([
  { load: "refresh", attempts: 1 },
  { load: "first load", attempts: 4 },
])("a 401 on $load takes $attempts attempts", async ({ load, attempts }) => {
  const queryKey = ["page"];
  if (load === "refresh") queryClient.setQueryData(queryKey, "old");
  const error = Object.assign(new Error("Unauthorized"), { status: 401 });
  const queryFn = vi.fn(() => dropRefused(queryClient, queryKey, Promise.reject(error)));
  const pending = queryClient.fetchQuery({ queryKey, queryFn, staleTime: 0, retryDelay: 0 });

  await expect(pending).rejects.toBe(error);
  expect(queryFn).toHaveBeenCalledTimes(attempts);
});

test.each(["cancel", "replace", "replace then cancel"])(
  "a late retry 401 clears the old data and breadcrumb after %s",
  async (action) => {
    const queryKey = ["reports", "one"];
    const path = "/reports/one";
    const report = { title: "Sample panel" };
    queryClient.setQueryData(queryKey, report);
    renderHook(() => useCrumbLabel(path, report.title)).unmount();
    let refuse!: (error: Error) => void;
    const retry = new Promise<typeof report>((_, reject) => {
      refuse = reject;
    });
    let finish!: (value: typeof report) => void;
    const replacement = new Promise<typeof report>((resolve) => {
      finish = resolve;
    });
    const load = vi.fn(() => replacement).mockReturnValueOnce(retry);
    const queryFn = vi.fn(() => dropRefused(queryClient, queryKey, load()));
    const first = queryClient
      .fetchQuery({ queryKey, queryFn, staleTime: 0 })
      .catch((error: unknown) => error);
    const filters = { queryKey, exact: true };
    if (action === "cancel") await queryClient.cancelQueries(filters);
    const pending = action === "cancel" ? undefined : queryClient.refetchQueries(filters);
    expect(load).toHaveBeenCalledTimes(action === "cancel" ? 1 : 2);
    expect(queryClient.getQueryData(queryKey)).toEqual(report);

    const error = Object.assign(new Error("Unauthorized"), { status: 401 });
    refuse(error);
    await expect(queryFn.mock.results[0]?.value).rejects.toBe(error);
    if (action === "replace then cancel") await queryClient.cancelQueries(filters);
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
    expect(queryClient.getQueryState(queryKey)?.status).toBe("error");
    expect(renderHook(useCrumbLabels).result.current.has(path)).toBe(false);

    const fresh = { title: "New panel" };
    finish(fresh);
    await pending;
    await first;
    expect(queryClient.getQueryData(queryKey)).toEqual(action === "replace" ? fresh : undefined);
  },
);

test.each([
  { status: 401, save: "before", replacement: "fails", outcome: "clears" },
  { status: 401, save: "after", replacement: "is cancelled", outcome: "clears" },
  { status: 429, save: "none", replacement: "is cancelled", outcome: "keeps" },
])(
  "a late $status $outcome the data when the replacement $replacement",
  async ({ status, save, replacement }) => {
    const queryKey = ["reports", "one"];
    const filters = { queryKey, exact: true };
    const saved = { title: "Edited panel" };
    const original = { title: "Original panel" };
    queryClient.setQueryData(queryKey, original);
    let refuse!: (error: Error) => void;
    const held = new Promise<typeof saved>((_, reject) => {
      refuse = reject;
    });
    let fail!: (error: Error) => void;
    const next = new Promise<typeof saved>((_, reject) => {
      fail = reject;
    });
    const load = vi.fn(() => next).mockReturnValueOnce(held);
    const queryFn = vi.fn(() => dropRefused(queryClient, queryKey, load()));
    const first = queryClient
      .fetchQuery({ queryKey, queryFn, staleTime: 0, retry: false })
      .catch((error: unknown) => error);
    if (save === "before") queryClient.setQueryData(queryKey, saved);
    const pending = queryClient.refetchQueries(filters);
    expect(load).toHaveBeenCalledTimes(2);
    if (save === "after") queryClient.setQueryData(queryKey, saved);
    expect(queryClient.getQueryData(queryKey)).toEqual(save === "none" ? original : saved);

    const error = Object.assign(new Error("Request refused"), { status });
    refuse(error);
    await expect(queryFn.mock.results[0]?.value).rejects.toBe(error);
    const expected = status === 429 ? original : undefined;
    expect(queryClient.getQueryData(queryKey)).toEqual(expected);
    if (replacement === "fails") {
      fail(Object.assign(new Error("Unavailable"), { status: 500 }));
    } else {
      await queryClient.cancelQueries(filters);
    }
    await pending;
    await first;
    expect(queryClient.getQueryData(queryKey)).toEqual(expected);
  },
);

test("a late 401 from a cancelled refresh leaves the newer result intact", async () => {
  const queryKey = ["page"];
  queryClient.setQueryData(queryKey, "old");
  let refuse!: (error: Error) => void;
  const held = new Promise<string>((_, reject) => {
    refuse = reject;
  });
  const load = vi.fn(async () => "new").mockReturnValueOnce(held);
  const queryFn = vi.fn(() => dropRefused(queryClient, queryKey, load()));
  const first = queryClient
    .fetchQuery({ queryKey, queryFn, staleTime: 0, retryDelay: 0 })
    .catch((error: unknown) => error);
  await queryClient.refetchQueries({ queryKey, exact: true });
  expect(queryClient.getQueryData(queryKey)).toBe("new");

  const error = Object.assign(new Error("Unauthorized"), { status: 401 });
  refuse(error);
  await expect(queryFn.mock.results[0]?.value).rejects.toBe(error);
  await first;
  expect(queryClient.getQueryData(queryKey)).toBe("new");
  expect(queryClient.getQueryState(queryKey)?.status).toBe("success");
});

describe.each(["fetchQuery", "ensureLoaderQuery"])("%s", (method) => {
  test.each([
    { status: 400, attempts: 1 },
    { status: 403, attempts: 1 },
    { status: 404, attempts: 1 },
    { status: 409, attempts: 1 },
    { status: 422, attempts: 1 },
    { status: 429, attempts: 1 },
    { status: 401, attempts: 4 },
    { status: 408, attempts: 4 },
    { status: 500, attempts: 4 },
    { status: undefined, attempts: 4 },
  ])("the request runs $attempts times for status $status", async ({ status, attempts }) => {
    const error = new Error("Request failed");
    if (status !== undefined) Object.assign(error, { status });
    const queryFn = vi.fn().mockRejectedValue(error);
    const options = { queryKey: ["request"], queryFn, retryDelay: 0 };
    const pending =
      method === "fetchQuery" ? queryClient.fetchQuery(options) : ensureLoaderQuery(options);

    await expect(pending).rejects.toBe(error);
    expect(queryFn).toHaveBeenCalledTimes(attempts);
  });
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

test("a loader makes one request on a 500 when the query disables retries", async () => {
  queryClient.setDefaultOptions({ queries: {} });
  const error = Object.assign(new Error("Request failed"), { status: 500 });
  const queryFn = vi.fn().mockRejectedValue(error);
  const options = { queryKey: ["loader"], queryFn, retry: false, retryDelay: 0 };

  await expect(ensureLoaderQuery(options)).rejects.toBe(error);
  expect(queryFn).toHaveBeenCalledTimes(1);
});

test.each([
  { request: "first loader", refetch: true },
  { request: "loader after a failure", refetch: true },
  { request: "loader after unmount", refetch: true },
  { request: "plain fetchQuery", refetch: false },
  { request: "loader with cached data", refetch: false },
  { request: "loader with an observer", refetch: false },
])("invalidation of a $request follows the cancellation rule", async ({ request, refetch }) => {
  const queryKey = ["page"];
  if (request === "loader after a failure") {
    queryClient.setDefaultOptions({ queries: { ...defaults.queries, retry: false } });
    const failed = ensureLoaderQuery({
      queryKey,
      queryFn: async () => {
        throw new Error("First load failed");
      },
    });
    await expect(failed).rejects.toThrow("First load failed");
    await queryClient.invalidateQueries();
  }

  let release!: (value: string) => void;
  const response = new Promise<string>((resolve) => {
    release = resolve;
  });
  const queryFn = vi.fn(async () => "new").mockReturnValueOnce(response);
  const options = queryOptions({ queryKey, queryFn });
  const pending =
    request === "plain fetchQuery" ? queryClient.fetchQuery(options) : ensureLoaderQuery(options);
  const result = pending.catch((error: unknown) => error);
  if (request === "loader with cached data") queryClient.setQueryData(queryKey, null);

  function mount() {
    const observer = new QueryObserver(queryClient, options);
    const unsubscribe = observer.subscribe(() => undefined);
    return { observer, unsubscribe };
  }

  if (request === "loader after unmount") mount().unsubscribe();
  let page = request === "loader with an observer" ? mount() : undefined;
  try {
    await queryClient.invalidateQueries({ refetchType: "none" });
    release("old");
    if (!refetch) {
      await expect(result).resolves.toBe("old");
      expect(queryFn).toHaveBeenCalledTimes(1);
      return;
    }

    expect(isCancelledError(await result)).toBe(true);
    page = mount();
    const { observer } = page;
    expect(queryFn).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe("new"));
  } finally {
    page?.unsubscribe();
  }
});
