/** @vitest-environment jsdom */
import { focusManager, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
import {
  fakeNetwork,
  familyNetwork,
  problem,
  refuseAfterTokenChange,
  renderApp,
  resetApp,
  selfProfile,
} from "@/test/render-app";
import { loadReport, useReport, useReports, useSiblings } from "./use-reports";

afterEach(resetApp);

function renderSiblings() {
  return renderHook(() => useSiblings(selfProfile.id), {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
}

test("30 reports need one sibling request and no list pages", async () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ id: String(i), status: "done" }));
  const requests = fakeNetwork({ "GET /reports/siblings": () => ({ items }) });
  const { result } = renderSiblings();
  await waitFor(() => expect(result.current.data).toEqual(items));
  expect(requests.map(({ path }) => path)).toEqual([
    `/reports/siblings?profileId=${selfProfile.id}`,
  ]);
});

test("siblings poll every 10 seconds until completion and invalidate cached trends", async () => {
  vi.useFakeTimers();
  try {
    const item = { id: "other", status: "processing" };
    const requests = fakeNetwork({ "GET /reports/siblings": () => ({ items: [item] }) });
    queryClient.setQueryData(["trends"], []);
    renderSiblings();
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    await advance(9_900);
    expect(requests).toHaveLength(1);
    await advance(200);
    expect(requests).toHaveLength(2);
    expect(queryClient.getQueryState(["trends"])?.isInvalidated).toBe(false);
    item.status = "done";
    await advance(10_000);
    expect(requests).toHaveLength(3);
    expect(queryClient.getQueryState(["trends"])?.isInvalidated).toBe(true);
    await advance(10_000);
    expect(requests).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

test("a failed sibling refresh keeps the cached picker without a load error", async () => {
  const items = [{ id: "other", status: "done" }];
  let refetching = false;
  fakeNetwork({
    "GET /reports/siblings": () => (refetching ? new Response(null, { status: 500 }) : { items }),
  });
  const { result, rerender } = renderSiblings();
  await waitFor(() => expect(result.current.data).toEqual(items));
  refetching = true;
  await act(async () => {
    await result.current.refetch();
  });
  rerender();
  expect(result.current.data).toEqual(items);
  expect(result.current.failed).toBe(false);
});

test("a failed sibling request offers retry until it succeeds", async () => {
  let available = false;
  fakeNetwork({
    "GET /reports/siblings": () =>
      available ? { items: [] } : new Response(null, { status: 500 }),
  });
  const { result } = renderSiblings();
  await waitFor(() => expect(result.current.failed).toBe(true));
  available = true;
  await act(async () => {
    await result.current.refetch();
  });
  await waitFor(() => expect(result.current.data).toEqual([]));
  expect(result.current.failed).toBe(false);
});

test("the configured retry recovers from a transient sibling failure", async () => {
  const items = [{ id: "other", status: "done" }];
  let failedOnce = false;
  fakeNetwork({
    "GET /reports/siblings": () => {
      if (failedOnce) return { items };
      failedOnce = true;
      return new Response(null, { status: 500 });
    },
  });
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, retry: 1, retryDelay: 0 },
  });
  try {
    const { result } = renderSiblings();
    await waitFor(() => expect(result.current.data).toEqual(items));
    expect(result.current.failed).toBe(false);
  } finally {
    queryClient.setDefaultOptions(defaults);
  }
});

test("invalidating the profile list refreshes siblings and keeps the newer answer", async () => {
  const first = { id: "first", status: "done" };
  const older = { id: "other", status: "done", title: "Old" };
  const updated = { ...older, title: "Updated" };
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = fakeNetwork({
    "GET /reports/siblings": async () => {
      if (requests.length === 1) return { items: [first] };
      if (requests.length === 2) {
        await held;
        return { items: [first, older] };
      }
      return { items: [first, updated] };
    },
  });
  const { result, rerender } = renderSiblings();
  await waitFor(() => expect(result.current.data).toEqual([first]));

  const retry = result.current.refetch();
  await waitFor(() => expect(requests).toHaveLength(2));
  const refresh = queryClient.invalidateQueries({ queryKey: ["reports", "list", selfProfile.id] });
  try {
    await waitFor(() => expect(requests).toHaveLength(3));
    await waitFor(() => expect(result.current.data).toEqual([first, updated]));
  } finally {
    await act(async () => {
      release();
      await Promise.all([retry, refresh]);
    });
  }
  rerender();
  expect(result.current.data).toEqual([first, updated]);
  expect(result.current.failed).toBe(false);
});

const params = { reportId: "report-1" };

test("a mounted report joins the loader and later navigation reuses stale data", async () => {
  const report = { id: params.reportId, status: "done" };
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = fakeNetwork({
    "GET /reports/report-1": async () => {
      await held;
      return report;
    },
  });
  expect(loadReport({ params })).toBeUndefined();
  await waitFor(() => expect(requests).toHaveLength(1));
  const { result, unmount } = renderHook(() => useReport(params.reportId), {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  release();
  await waitFor(() => expect(result.current.data).toEqual(report));
  unmount();
  await queryClient.invalidateQueries();
  loadReport({ params });
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(requests.map((r) => r.path)).toEqual(["/reports/report-1"]);
});

test("a report failure does not reject the route", async () => {
  const requests = fakeNetwork({
    "GET /reports/report-1": () => new Response(null, { status: 500 }),
  });
  expect(loadReport({ params })).toBeUndefined();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(requests).toHaveLength(1);
});

function watchReport(status = "processing") {
  const report = { id: "00000000-0000-4000-8000-000000000123", status };
  const requests = fakeNetwork({ [`GET /reports/${report.id}`]: () => report });
  renderHook(() => useReport(report.id), {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  return { report, requests, advance };
}

test("a report polls every 500 ms until fetch ten, then every second until done", async () => {
  vi.useFakeTimers();
  try {
    const { report, requests, advance } = watchReport();
    await advance(450);
    expect(requests).toHaveLength(1);
    await advance(100);
    expect(requests).toHaveLength(2);
    await advance(4_000);
    expect(requests).toHaveLength(10);
    await advance(900);
    expect(requests).toHaveLength(10);
    report.status = "done";
    await advance(100);
    expect(requests).toHaveLength(11);
    await advance(3_000);
    expect(requests).toHaveLength(11);
  } finally {
    vi.useRealTimers();
  }
});

test("a paused report polls every 3 seconds after fetch ten", async () => {
  vi.useFakeTimers();
  try {
    const { requests, advance } = watchReport("paused");
    await advance(4_550);
    expect(requests).toHaveLength(10);
    await advance(2_900);
    expect(requests).toHaveLength(10);
    await advance(100);
    expect(requests).toHaveLength(11);
  } finally {
    vi.useRealTimers();
  }
});

test("a report makes no polling requests while the tab is hidden", async () => {
  vi.useFakeTimers();
  try {
    const { requests, advance } = watchReport();
    await advance(450);
    expect(requests).toHaveLength(1);
    focusManager.setFocused(false);
    await advance(3_000);
    expect(requests).toHaveLength(1);
  } finally {
    focusManager.setFocused(undefined);
    vi.useRealTimers();
  }
});

test("retrying a failed report starts fast polling again", async () => {
  vi.useFakeTimers();
  try {
    const { report, requests, advance } = watchReport();
    await advance(4_550);
    expect(requests).toHaveLength(10);
    report.status = "failed";
    await advance(3_000);
    expect(requests).toHaveLength(11);
    await advance(3_000);
    expect(requests).toHaveLength(11);

    report.status = "queued";
    const retry = queryClient.invalidateQueries({ queryKey: ["reports"] });
    await advance(450);
    await retry;
    expect(requests).toHaveLength(12);
    await advance(100);
    expect(requests).toHaveLength(13);
  } finally {
    vi.useRealTimers();
  }
});

test("a 401 on the next page drops all loaded reports", async () => {
  const items = [
    {
      id: "sample",
      status: "done",
      title: "Sample panel",
      fileNames: [],
      createdAt: "2026-08-04T12:00:00Z",
      collectedAt: null,
    },
  ];
  let refused = false;
  familyNetwork({
    "GET /reports": () => (refused ? refuseAfterTokenChange() : { items, nextCursor: "older" }),
  });
  const text = messages.en.reports.list;
  await renderApp("/reports");
  await screen.findByText("Sample panel");
  refused = true;
  await userEvent.click(screen.getByRole("button", { name: text.showOlder }));
  await screen.findByText(text.loadError);
  expect(screen.queryByText("Sample panel")).toBeNull();
  expect(screen.queryByText(text.emptyTitle)).toBeNull();
  expect(queryClient.getQueryData(["reports", "list", selfProfile.id])).toBeUndefined();
  refused = false;
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  await screen.findByText("Sample panel");
}, 15_000);

test("a 401 clears the sibling picker and offers retry", async () => {
  const items = [{ id: "sample", status: "done" }];
  fakeNetwork({ "GET /reports/siblings": () => ({ items }) });
  const { result } = renderSiblings();
  await waitFor(() => expect(result.current.data).toEqual(items));
  fakeNetwork({ "GET /reports/siblings": refuseAfterTokenChange });
  await act(async () => {
    await result.current.refetch();
  });
  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(result.current.data).toBeUndefined();
  expect(queryClient.getQueryData(["reports", "list", selfProfile.id, "siblings"])).toBeUndefined();
});

test.each(["poll", "show older"])(
  "a 429 from %s delays the next list poll for a minute, then success restores ten seconds",
  async (source) => {
    vi.useFakeTimers();
    try {
      const page = { items: [{ id: "sample", status: "processing" }], nextCursor: "older" };
      let limited = false;
      const requests = fakeNetwork({ "GET /reports": () => (limited ? problem(429) : page) });
      const { result } = renderHook(() => useReports(selfProfile.id), {
        wrapper: ({ children }) =>
          createElement(QueryClientProvider, { client: queryClient }, children),
      });
      const advance = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });

      await advance(100);
      expect(result.current.data?.pages).toEqual([page]);
      expect(result.current.error).toBeNull();
      limited = true;
      if (source === "poll") await advance(10_000);
      else {
        await act(async () => {
          const next = result.current.fetchNextPage();
          await vi.advanceTimersByTimeAsync(100);
          await next;
        });
      }
      limited = false;
      await advance(59_800);
      expect(requests).toHaveLength(2);
      expect(result.current.error).toMatchObject({ status: 429 });
      expect(result.current.data?.pages).toEqual([page]);
      await advance(300);
      expect(requests).toHaveLength(3);
      expect(result.current.error).toBeNull();
      await advance(10_000);
      expect(requests).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  },
);
