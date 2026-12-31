/** @vitest-environment jsdom */
import {
  QueryClientProvider,
  type QueryKey,
  QueryObserver,
  useQueries,
} from "@tanstack/react-query";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
import { clearCrumbLabels, useCrumbLabel, useCrumbLabels } from "@/common/hooks/use-crumb-label";
import { queryClient } from "@/config/query-client";
import { episodesQuery } from "@/modules/episodes";
import { useMe } from "@/modules/me";
import { yearReviewQuery } from "@/modules/year-review";
import { messages } from "@/test/messages";
import {
  fakeNetwork,
  familyNetwork,
  me,
  memberProfile,
  problem,
  renderApp,
  resetApp,
  selfProfile,
} from "@/test/render-app";
import { useDeleteReport } from "./use-delete-report";
import { useReports } from "./use-reports";

afterEach(resetApp);

test("deleting a report clears cached markers and keeps old trends hidden after a 500", async () => {
  const id = "00000000-0000-4000-8000-000000000123";
  const marker = {
    markerKey: "tsh",
    name: "TSH",
    category: "thyroid",
    unit: "mIU/L",
    precision: 2,
    points: [{ value: 2 }, { value: 3 }],
    labCount: 1,
    latestStatus: "optimal",
    change: { absolute: 1, percent: 50 },
    direction: "stable",
    calibratedRange: null,
  };
  const list = {
    reportCount: 2,
    categories: [{ key: "thyroid", label: "Thyroid" }],
    markers: [marker],
    attention: [],
  };
  let deleted = false;
  familyNetwork({
    "GET /trends": () => (deleted ? problem(500) : list),
    [`DELETE /reports/${id}`]: () => {
      deleted = true;
      return new Response(null, { status: 204 });
    },
  });
  const { navigate } = await renderApp("/trends");
  expect((await screen.findByTestId("trend-row")).textContent).toContain(marker.name);
  await navigate("/reports");
  const markerKey = ["markers", id, marker.markerKey];
  queryClient.setQueryData(markerKey, { marker: { ...marker, value: 3 } });
  expect(queryClient.getQueryData(markerKey)).toBeDefined();

  const { result } = renderHook(useDeleteReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await act(async () => {
    await result.current.mutateAsync({ id, profileId: selfProfile.id });
  });
  expect(deleted).toBe(true);

  await navigate("/trends");
  expect(await screen.findByText(messages.en.trends.list.loadError)).toBeTruthy();
  const trends = queryClient.getQueryState(["trends", selfProfile.id]);
  expect(trends?.error).toMatchObject({ status: 500 });
  expect(screen.queryAllByTestId("trend-row")).toHaveLength(0);
  expect(screen.queryByText(messages.en.trends.list.facts(1, 2))).toBeNull();
  expect(queryClient.getQueriesData({ queryKey: ["markers"] })).toHaveLength(0);
}, 15_000);

test("deleting a report clears its breadcrumb and the observed trends before new values arrive", async () => {
  const id = "00000000-0000-4000-8000-000000000124";
  const path = `/reports/${id}`;
  fakeNetwork({ [`DELETE ${path}`]: () => new Response(null, { status: 204 }) });
  renderHook(() => useCrumbLabel(path, "Sample panel")).unmount();
  const labels = renderHook(useCrumbLabels);
  const { result } = renderHook(useDeleteReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  const queryKey = ["trends", selfProfile.id];
  queryClient.setQueryData(queryKey, [3]);
  const observer = new QueryObserver(queryClient, {
    queryKey,
    queryFn: () => new Promise<number[]>(() => undefined),
    staleTime: Infinity,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    expect(labels.result.current.get(path)).toBe("Sample panel");
    expect(observer.getCurrentResult().data).toEqual([3]);

    await act(async () => {
      await result.current.mutateAsync({ id, profileId: selfProfile.id });
    });

    expect.soft(observer.getCurrentResult().data).toBeUndefined();
    expect(labels.result.current.has(path)).toBe(false);
  } finally {
    unsubscribe();
    labels.unmount();
    clearCrumbLabels();
  }
});

test("deleting a refunded report refreshes the active credit balance", async () => {
  const id = "00000000-0000-4000-8000-000000000123";
  let credits = me.credits;
  const requests = fakeNetwork({
    "GET /me": () => ({ ...me, credits }),
    [`DELETE /reports/${id}`]: () => {
      credits++;
      return new Response(null, { status: 204 });
    },
  });
  const { result } = renderHook(() => ({ account: useMe(), remove: useDeleteReport() }), {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await waitFor(() => expect(result.current.account.data?.credits).toBe(me.credits));
  await act(async () => {
    await result.current.remove.mutateAsync({ id, profileId: selfProfile.id });
  });
  await waitFor(() =>
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "GET /me",
      `DELETE /reports/${id}`,
      "GET /me",
    ]),
  );
  await waitFor(() => expect(result.current.account.data?.credits).toBe(me.credits + 1));
});

const listKey = ["reports", "list", selfProfile.id];

test("deletion removes a report from inactive pages and preserves cursors and siblings", async () => {
  const kept = { id: "kept", status: "done" };
  const removed = { id: "removed", status: "done" };
  const first = { items: [kept], nextCursor: "more" };
  const last = { items: [removed, kept], nextCursor: null };
  const pageParams = [undefined, "more"];
  queryClient.setQueryData(listKey, { pages: [first, last], pageParams });
  const siblings = { items: [removed] };
  queryClient.setQueryData([...listKey, "siblings"], siblings);
  fakeNetwork({ "DELETE /reports/removed": () => new Response(null, { status: 204 }) });
  const { result } = renderHook(useDeleteReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await act(async () => {
    await result.current.mutateAsync({ id: removed.id, profileId: selfProfile.id });
  });
  expect(queryClient.getQueryData(listKey)).toEqual({
    pages: [first, { ...last, items: [kept] }],
    pageParams,
  });
  expect(queryClient.getQueryData([...listKey, "siblings"])).toEqual(siblings);
});

test.each([false, true])(
  "a 429 after deleting the only row leaves an empty list with a pending poll=%s",
  async (pending) => {
    const item = { id: "sample", status: "processing", title: "Sample panel", fileNames: [] };
    const page = { items: [item], nextCursor: null };
    let deleted = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    familyNetwork({
      "GET /reports": async () => {
        reads++;
        if (deleted) return problem(429);
        if (reads > 1) await held;
        return page;
      },
      "DELETE /reports/sample": () => {
        deleted = true;
        return new Response(null, { status: 204 });
      },
    });
    await renderApp("/reports");
    await screen.findByText(item.title);
    const { result } = renderHook(useDeleteReport, {
      wrapper: ({ children }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
    const poll = pending
      ? queryClient.refetchQueries({ queryKey: listKey, exact: true })
      : undefined;
    try {
      if (pending) await waitFor(() => expect(reads).toBe(2));
      await act(async () => {
        await result.current.mutateAsync({ id: item.id, profileId: selfProfile.id });
      });
    } finally {
      release();
      await poll;
    }
    await screen.findByText(messages.en.reports.list.loadError);
    expect(screen.queryByText(item.title)).toBeNull();
    expect(queryClient.getQueryState(listKey)?.error).toMatchObject({ status: 429 });
    expect(queryClient.getQueryData(listKey)).toMatchObject({ pages: [{ items: [] }] });
  },
  15_000,
);

test("an inactive list cannot restore a deleted row from a late response", async () => {
  const page = { items: [{ id: "sample", status: "done" }], nextCursor: null };
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  fakeNetwork({
    "GET /reports": async () => {
      if (++reads > 1) await held;
      return page;
    },
    "DELETE /reports/sample": () => new Response(null, { status: 204 }),
  });
  const list = renderHook(() => useReports(selfProfile.id), {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await waitFor(() => expect(list.result.current.data?.pages).toEqual([page]));
  list.unmount();
  const { result } = renderHook(useDeleteReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  const refresh = queryClient.refetchQueries({ queryKey: listKey, exact: true, type: "inactive" });
  try {
    await waitFor(() => expect(reads).toBe(2));
    await act(async () => {
      await result.current.mutateAsync({ id: "sample", profileId: selfProfile.id });
    });
    expect(queryClient.getQueryData(listKey)).toMatchObject({ pages: [{ items: [] }] });
  } finally {
    release();
    await refresh;
  }
  expect(queryClient.getQueryData(listKey)).toMatchObject({ pages: [{ items: [] }] });
});

test("report deletion refreshes an active episode only for its profile", async () => {
  const id = "00000000-0000-4000-8000-000000000031";
  const affected = { profileId: selfProfile.id, summary: ["The report is present."] };
  const other = { profileId: memberProfile.id, summary: ["Another profile's episode."] };
  const current = { ...affected, summary: ["The report is gone."] };
  const affectedKey = ["episodes", "affected"];
  const otherKey = ["episodes", "other"];
  const affectedList: QueryKey = episodesQuery(affected.profileId).queryKey;
  const otherList: QueryKey = episodesQuery(other.profileId).queryKey;
  const affectedReview: QueryKey = yearReviewQuery(affected.profileId).queryKey;
  const otherReview: QueryKey = yearReviewQuery(other.profileId).queryKey;
  const list = { episodes: [], proposal: null };
  const review = { intro: ["Three reports."] };
  queryClient.setQueryData(affectedKey, affected);
  queryClient.setQueryData(otherKey, other);
  queryClient.setQueryData(affectedList, list);
  queryClient.setQueryData(otherList, list);
  queryClient.setQueryData(affectedReview, review);
  queryClient.setQueryData(otherReview, review);

  let finishStale!: (value: typeof affected) => void;
  let signalStarted!: () => void;
  const stale = new Promise<typeof affected>((resolve) => {
    finishStale = resolve;
  });
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let deleted = false;
  let otherReads = 0;
  fakeNetwork({
    [`DELETE /reports/${id}`]: () => {
      deleted = true;
      return new Response(null, { status: 204 });
    },
  });
  const { result } = renderHook(
    () => ({
      views: useQueries({
        queries: [
          {
            queryKey: affectedKey,
            staleTime: Infinity,
            queryFn: () => {
              if (deleted) return Promise.resolve(current);
              signalStarted();
              return stale;
            },
          },
          {
            queryKey: otherKey,
            staleTime: Infinity,
            queryFn: () => {
              otherReads++;
              return other;
            },
          },
        ],
      }),
      remove: useDeleteReport(),
    }),
    {
      wrapper: ({ children }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    },
  );

  act(() => {
    void result.current.views[0]?.refetch();
  });
  await started;
  await act(async () => {
    await result.current.remove.mutateAsync({ id, profileId: affected.profileId });
  });
  await waitFor(() => expect(result.current.views[0]?.data).toEqual(current));
  await act(async () => finishStale(affected));

  expect(queryClient.getQueryData(affectedKey)).toEqual(current);
  expect(queryClient.getQueryData(affectedList)).toBeUndefined();
  expect(queryClient.getQueryData(affectedReview)).toBeUndefined();
  expect(queryClient.getQueryData(otherKey)).toEqual(other);
  expect(queryClient.getQueryData(otherList)).toEqual(list);
  expect(queryClient.getQueryData(otherReview)).toEqual(review);
  expect(otherReads).toBe(0);
});

test.each([
  { outcome: "a conflict", status: 409, invalidated: false },
  { outcome: "a missing report", status: 404, invalidated: true },
  { outcome: "a lost response", status: undefined, invalidated: true },
  { outcome: "a timeout", status: 408, invalidated: true },
  { outcome: "a server error", status: 500, invalidated: true },
])("report deletion handles $outcome", async ({ status, invalidated }) => {
  const id = "00000000-0000-4000-8000-000000000031";
  const profileId = selfProfile.id;
  const value = { profileId, summary: ["The report is present."] };
  const keys = [
    ["reports", id],
    ["episodes", "episode"],
    episodesQuery(profileId).queryKey,
    yearReviewQuery(profileId).queryKey,
  ];
  for (const key of keys) queryClient.setQueryData(key, value);
  fakeNetwork(status === undefined ? {} : { [`DELETE /reports/${id}`]: () => problem(status) });
  const { result } = renderHook(useDeleteReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });

  await act(async () => {
    const deletion = result.current.mutateAsync({ id, profileId });
    if (status === undefined) await expect(deletion).rejects.toThrow();
    else await expect(deletion).rejects.toMatchObject({ status });
  });

  for (const key of keys) {
    expect(queryClient.getQueryData(key)).toBe(value);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(invalidated);
  }
});
