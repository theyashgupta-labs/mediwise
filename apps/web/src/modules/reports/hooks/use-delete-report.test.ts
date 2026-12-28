/** @vitest-environment jsdom */
import { QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
import { clearCrumbLabels, useCrumbLabel, useCrumbLabels } from "@/common/hooks/use-crumb-label";
import { queryClient } from "@/config/query-client";
import { useMe } from "@/modules/me";
import { messages } from "@/test/messages";
import {
  fakeNetwork,
  familyNetwork,
  me,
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
    await result.current.mutateAsync(id);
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
      await result.current.mutateAsync(id);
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
    await result.current.remove.mutateAsync(id);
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
    await result.current.mutateAsync(removed.id);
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
        await result.current.mutateAsync(item.id);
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
      await result.current.mutateAsync("sample");
    });
    expect(queryClient.getQueryData(listKey)).toMatchObject({ pages: [{ items: [] }] });
  } finally {
    release();
    await refresh;
  }
  expect(queryClient.getQueryData(listKey)).toMatchObject({ pages: [{ items: [] }] });
});
