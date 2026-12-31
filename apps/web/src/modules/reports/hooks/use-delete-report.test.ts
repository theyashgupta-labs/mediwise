/** @vitest-environment jsdom */
import {
  QueryClientProvider,
  type QueryKey,
  QueryObserver,
  useQueries,
} from "@tanstack/react-query";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement, type PropsWithChildren } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { clearCrumbLabels, useCrumbLabel, useCrumbLabels } from "@/common/hooks/use-crumb-label";
import { startNewAccount } from "@/common/utils/account-generation";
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
import { useReport, useReports } from "./use-reports";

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

test("deletion updates inactive pages, preserves cursors, and discards siblings", async () => {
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
  expect(queryClient.getQueryData([...listKey, "siblings"])).toBeUndefined();
});

test.each([false, true])(
  "a 429 after deleting the only row leaves an empty list with a pending poll=%s",
  async (pending) => {
    const item = {
      id: "sample",
      status: "processing",
      title: "Sample panel",
      fileNames: [],
      createdAt: "2026-08-04T12:00:00Z",
      collectedAt: null,
    };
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
  { outcome: "uncertain", status: 500 },
  { outcome: "confirmed", status: 204 },
])("report deletion handles an episode validation error when $outcome", async ({ status }) => {
  const id = "sample";
  const profileId = selfProfile.id;
  const episodeId = "episode";
  const key = ["episodes", episodeId];
  const episodeListKey: QueryKey = episodesQuery(profileId).queryKey;
  queryClient.setQueryData(episodeListKey, { episodes: [{ id: episodeId }], proposal: null });

  const code = "episode_validation_failed";
  const path = `/episodes/${episodeId}`;
  const requests = familyNetwork({
    [`GET ${path}`]: () =>
      new Response(JSON.stringify({ title: "Internal Server Error", code }), { status: 500 }),
    [`DELETE /reports/${id}`]: () => {
      if (status === 204) return new Response(null, { status });
      return new Response(JSON.stringify({ title: "Request failed" }), { status });
    },
  });
  const reads = () => requests.filter((request) => request.path === path).length;
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  const loadError = messages.en.episodes.page.loadError;
  const { navigate } = await renderApp(path);
  await screen.findByText(loadError);
  const error = queryClient.getQueryState(key)?.error;
  expect(error).toMatchObject({ code });
  expect(queryClient.getQueryData(key)).toBeUndefined();
  await navigate("/reports");

  const { result } = renderHook(useDeleteReport, { wrapper });
  await act(async () => {
    const deletion = result.current.mutateAsync({ id, profileId });
    if (status === 204) await deletion;
    else await expect(deletion).rejects.toMatchObject({ status });
  });

  if (status === 204) {
    expect(queryClient.getQueryState(key)).toBeUndefined();
  } else {
    expect(queryClient.getQueryState(key)).toMatchObject({ status: "error", data: undefined });
    expect(queryClient.getQueryState(key)?.error).toBe(error);
    const previousReads = reads();
    await navigate(path);
    await screen.findByText(loadError);
    expect(queryClient.getQueryState(key)?.error).toBe(error);
    expect(queryClient.getQueryState(key)?.fetchStatus).toBe("idle");
    expect(reads()).toBe(previousReads);
  }
});

test("uncertain deletion keeps the first episode read until it fails validation", async () => {
  const id = "sample";
  const profileId = selfProfile.id;
  const episodeId = "episode";
  const path = `/episodes/${episodeId}`;
  const key = ["episodes", episodeId];
  const code = "episode_validation_failed";
  const body = JSON.stringify({ title: "Internal Server Error", code });
  const loadError = messages.en.episodes.page.loadError;
  const episodeListKey: QueryKey = episodesQuery(profileId).queryKey;
  queryClient.setQueryData(episodeListKey, { episodes: [{ id: episodeId }], proposal: null });

  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = familyNetwork({
    [`GET ${path}`]: () => held.then(() => new Response(body, { status: 500 })),
    [`DELETE /reports/${id}`]: () => problem(500),
  });
  const reads = () => requests.filter((request) => request.path === path).length;
  const { navigate } = await renderApp(path);
  const { result } = renderHook(useDeleteReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });

  try {
    await waitFor(() => expect(reads()).toBe(1));
    expect(queryClient.getQueryState(key)).toMatchObject({
      data: undefined,
      fetchStatus: "fetching",
    });
    await act(async () => {
      const deletion = result.current.mutateAsync({ id, profileId });
      await expect(deletion).rejects.toMatchObject({ status: 500 });
    });
    expect(reads()).toBe(1);
  } finally {
    release();
  }

  await screen.findByText(loadError);
  expect(queryClient.getQueryState(key)?.error).toMatchObject({ code });
  await navigate("/reports");
  await navigate(path);
  await screen.findByText(loadError);
  expect(queryClient.getQueryState(key)?.fetchStatus).toBe("idle");
  expect(reads()).toBe(1);
});

test.each([
  { outcome: "a conflict", status: 409, invalidated: false, discard: false },
  { outcome: "a missing report", status: 404, invalidated: true, discard: false },
  { outcome: "a lost response", status: undefined, invalidated: true, discard: true },
  { outcome: "a timeout", status: 408, invalidated: true, discard: true },
  { outcome: "a server error", status: 500, invalidated: true, discard: true },
  { outcome: "an offline refusal", status: undefined, invalidated: true, discard: false },
  { outcome: "an account change", status: undefined, invalidated: false, discard: false },
])("report deletion handles $outcome", async ({ outcome, status, invalidated, discard }) => {
  const id = "00000000-0000-4000-8000-000000000031";
  const profileId = selfProfile.id;
  const otherId = memberProfile.id;
  const value = { profileId, summary: ["The report is present."] };
  const other = { profileId: otherId };
  const reportKey = ["reports", id];
  const keys = [
    reportKey,
    ["reports", "peer"],
    ["reports", "unknown"],
    listKey,
    [...listKey, "siblings"],
    ["reports", "shared", "unknown-export"],
    ["trends", profileId],
    ["markers", id, "tsh"],
    ["episodes", "episode"],
    episodesQuery(profileId).queryKey,
    yearReviewQuery(profileId).queryKey,
    ["dashboard", profileId],
    ["dashboard", "family"],
  ];
  const otherKeys = [
    ["reports", "other-profile-report"],
    ["reports", "list", otherId],
    ["episodes", "other-episode"],
    episodesQuery(otherId).queryKey,
    yearReviewQuery(otherId).queryKey,
    ["dashboard", otherId],
  ];
  for (const key of keys) {
    queryClient.setQueryData(key, key[1] === "unknown" ? { summary: value.summary } : value);
  }
  const original = keys.map((key) => queryClient.getQueryData(key));
  for (const key of otherKeys) queryClient.setQueryData(key, other);
  const path = `/reports/${id}`;
  const offline = outcome === "an offline refusal";
  const accountChange = outcome === "an account change";
  const requests = fakeNetwork({
    [`DELETE ${path}`]: () => {
      if (accountChange) startNewAccount("other-account");
      if (status === undefined) throw new TypeError("Connection lost");
      return new Response(JSON.stringify({ title: "Request failed" }), { status });
    },
  });
  const { result } = renderHook(useDeleteReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });

  const onLine = offline ? vi.spyOn(navigator, "onLine", "get").mockReturnValue(false) : undefined;
  try {
    await act(async () => {
      const deletion = result.current.mutateAsync({ id, profileId });
      if (accountChange) {
        await expect(deletion).rejects.toMatchObject({ name: "AccountChangedError" });
      } else if (status === undefined) {
        await expect(deletion).rejects.toThrow(messages.en.common.requestFailed);
      } else {
        await expect(deletion).rejects.toMatchObject({ status });
      }
    });
  } finally {
    onLine?.mockRestore();
  }

  expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual(
    offline ? [] : [`DELETE ${path}`],
  );
  for (const [index, key] of keys.entries()) {
    expect(queryClient.getQueryData(key)).toBe(discard ? undefined : original[index]);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(discard ? undefined : invalidated);
  }
  for (const key of otherKeys) {
    expect(queryClient.getQueryData(key)).toBe(other);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(invalidated);
  }
});

test.each([204, 500])(
  "a deletion response with status %i hides old Home data during and after a failed refresh",
  async (status) => {
    const id = "sample";
    const path = `/reports/${id}`;
    const profileId = selfProfile.id;
    const dashboardKey = ["dashboard", profileId];
    const familyKey = ["dashboard", "family"];
    const date = "2026-08-04";
    const report = { id, date, status: "done", title: "Saved panel", score: null, fileNames: [] };
    const home = { latest: null, recent: [report], processingCount: 0, retests: [] };
    const family = [
      { ...selfProfile, latest: null },
      { ...memberProfile, latest: { date, score: 78, riskCount: 0 } },
    ];
    let refresh = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fail = () =>
      held.then(() => new Response(JSON.stringify({ title: "Request failed" }), { status: 500 }));
    const requests = familyNetwork({
      "GET /dashboard": () => (refresh ? fail() : home),
      "GET /dashboard/family": () => (refresh ? fail() : family),
      [`GET /profiles/${profileId}/episodes`]: () => ({ episodes: [], proposal: null }),
      [`GET /profiles/${profileId}/year-review`]: () =>
        new Response(JSON.stringify({ title: "No review" }), { status: 404 }),
      [`DELETE ${path}`]: () => {
        refresh = true;
        if (status === 204) return new Response(null, { status });
        return new Response(JSON.stringify({ title: "Request failed" }), { status });
      },
    });
    await renderApp("/");
    await screen.findByText(report.title);
    await screen.findByText("78");
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const { result } = renderHook(useDeleteReport, {
      wrapper: ({ children }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });

    try {
      await act(async () => {
        const deletion = result.current.mutateAsync({ id, profileId });
        if (status === 204) await deletion;
        else await expect(deletion).rejects.toMatchObject({ status });
      });
      await waitFor(() => {
        for (const key of [dashboardKey, familyKey]) {
          expect(queryClient.getQueryState(key)?.fetchStatus).toBe("fetching");
          expect(queryClient.getQueryData(key)).toBeUndefined();
        }
        expect(screen.queryByText(report.title)).toBeNull();
        expect(screen.queryByText("78")).toBeNull();
      });
    } finally {
      release();
    }

    await screen.findByText(messages.en.dashboard.loadError);
    await waitFor(() => {
      for (const key of [dashboardKey, familyKey]) {
        expect(queryClient.getQueryState(key)?.error).toMatchObject({ status: 500 });
        expect(queryClient.getQueryData(key)).toBeUndefined();
      }
    });
    expect(screen.queryByText(report.title)).toBeNull();
    expect(screen.queryByText("78")).toBeNull();
    expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(1);
    expect(requests.filter(({ path }) => path.startsWith("/dashboard?"))).toHaveLength(2);
    expect(requests.filter(({ path }) => path === "/dashboard/family")).toHaveLength(2);
  },
  15_000,
);

test.each([204, 500])(
  "deletion with status %i clears another report and rejects its late comparison",
  async (status) => {
    const id = "removed";
    const profileId = selfProfile.id;
    const key = ["reports", "peer"];
    const previous = {
      profileId,
      status: "done",
      translation: "done",
      findings: [{ body: "LDL was 172 mg/dL in the earlier report." }],
    };
    queryClient.setQueryData(key, previous);
    let releaseOld = () => {};
    const old = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let releaseRefresh = () => {};
    const refresh = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let deleted = false;
    const requests = fakeNetwork({
      "GET /reports/peer": async () => {
        if (deleted) {
          await refresh;
          return new Response(JSON.stringify({ title: "Read failed" }), { status: 500 });
        }
        await old;
        return new Response(JSON.stringify(previous), { status: 200 });
      },
      [`DELETE /reports/${id}`]: () => {
        deleted = true;
        if (status === 204) return new Response(null, { status });
        return new Response(JSON.stringify({ title: "Delete failed" }), { status });
      },
    });
    const { result } = renderHook(() => ({ peer: useReport("peer"), remove: useDeleteReport() }), {
      wrapper: ({ children }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });

    let deletion: Promise<unknown> | undefined;
    try {
      act(() => {
        void result.current.peer.refetch();
      });
      const reads = () => requests.filter(({ method }) => method === "GET").length;
      await waitFor(() => expect(reads()).toBe(1));
      expect(result.current.peer.data).toEqual(previous);
      expect(result.current.peer.error).toBeNull();

      act(() => {
        const pending = result.current.remove.mutateAsync({ id, profileId });
        deletion = status === 204 ? pending : expect(pending).rejects.toMatchObject({ status });
      });
      await waitFor(() => {
        expect(reads()).toBe(2);
        expect(result.current.peer.data).toBeUndefined();
      });
      await act(async () => releaseOld());
      expect(queryClient.getQueryData(key)).toBeUndefined();
    } finally {
      releaseOld();
      releaseRefresh();
      await act(async () => {
        await deletion;
      });
    }
    await waitFor(() => expect(result.current.peer.error).toMatchObject({ status: 500 }));
    expect(result.current.peer.data).toBeUndefined();
  },
);

test("uncertain deletion hides old rows on the mounted reports list", async () => {
  const id = "sample";
  const item = {
    id,
    title: "Sample panel",
    status: "done",
    fileNames: [],
    createdAt: "2026-08-04T12:00:00Z",
    collectedAt: null,
  };
  let deleting = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const failure = () => new Response(JSON.stringify({ title: "Request failed" }), { status: 500 });
  familyNetwork({
    "GET /reports": () =>
      deleting
        ? held.then(failure)
        : new Response(JSON.stringify({ items: [item], nextCursor: null }), { status: 200 }),
    [`DELETE /reports/${id}`]: () => {
      deleting = true;
      return failure();
    },
  });
  await renderApp("/reports");
  await screen.findByText(item.title);
  const { result } = renderHook(useDeleteReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });

  try {
    await act(async () => {
      const deletion = result.current.mutateAsync({ id, profileId: selfProfile.id });
      await expect(deletion).rejects.toMatchObject({ status: 500 });
    });
    await waitFor(() => expect(screen.queryByText(item.title)).toBeNull());
    expect(queryClient.getQueryState(listKey)).toMatchObject({ fetchStatus: "fetching" });
    expect(queryClient.getQueryData(listKey)).toBeUndefined();
  } finally {
    release();
  }
  await screen.findByText(messages.en.reports.list.loadError);
  expect(screen.queryByText(item.title)).toBeNull();
});

test.each([204, 500])("deletion with status %i removes cached shared exports", async (status) => {
  const id = "sample";
  const key = ["reports", "shared", "sample-export"];
  queryClient.setQueryData(key, { report: { findings: [{ body: "An earlier value." }] } });
  const requests = fakeNetwork({
    [`DELETE /reports/${id}`]: () => {
      if (status === 204) return new Response(null, { status });
      return new Response(JSON.stringify({ title: "Request failed" }), { status });
    },
  });
  const { result } = renderHook(useDeleteReport, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });

  await act(async () => {
    const deletion = result.current.mutateAsync({ id, profileId: selfProfile.id });
    if (status === 204) await deletion;
    else await expect(deletion).rejects.toMatchObject({ status });
  });
  expect(queryClient.getQueryData(key)).toBeUndefined();
  expect(requests.map(({ method }) => method)).toEqual(["DELETE"]);
});
