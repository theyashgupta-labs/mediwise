/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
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
