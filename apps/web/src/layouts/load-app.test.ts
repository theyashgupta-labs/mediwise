/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
import { queryClient } from "@/config/query-client";
import { loadDashboard } from "@/modules/dashboard";
import { useMe } from "@/modules/me";
import { useProfiles } from "@/modules/profiles";
import { loadTrends } from "@/modules/trends";
import { fakeNetwork, familyNetwork, me, problem, resetApp } from "@/test/render-app";
import { loadApp } from "./load-app";

afterEach(resetApp);

test("the shell starts both reads without waiting and reuses stale data", async () => {
  const requests = familyNetwork();
  expect(loadApp()).toBeUndefined();
  const { result, unmount } = renderHook(() => ({ account: useMe(), profiles: useProfiles() }), {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await waitFor(() => {
    expect(result.current.account.data).toEqual(me);
    expect(result.current.profiles.data).toHaveLength(2);
  });
  unmount();
  expect(requests.map((r) => r.path).sort()).toEqual(["/me", "/profiles"]);

  await queryClient.invalidateQueries();
  loadApp();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(requests).toHaveLength(2);
});

test("both shell requests can fail without rejecting the route", async () => {
  const requests = fakeNetwork({
    "GET /me": () => problem(500),
    "GET /profiles": () => problem(500),
  });
  expect(loadApp()).toBeUndefined();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  for (const path of ["/me", "/profiles"]) {
    expect(requests.filter((r) => r.path === path)).toHaveLength(1);
  }
});

test.each([loadDashboard, loadTrends])(
  "the shell and %s share one failed profile request",
  async (loadPage) => {
    const requests = familyNetwork({ "GET /profiles": () => problem(500) });
    loadApp();
    loadPage();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(requests.map((r) => r.path).sort()).toEqual(["/me", "/profiles"]);
  },
);
