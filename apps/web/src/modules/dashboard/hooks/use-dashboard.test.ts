/** @vitest-environment jsdom */
import { waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { queryClient } from "@/config/query-client";
import { familyNetwork, memberProfile, problem, resetApp, selfProfile } from "@/test/render-app";
import { loadDashboard } from "./use-dashboard";

afterEach(resetApp);

test.each([
  [memberProfile.id, memberProfile.id],
  ["removed", selfProfile.id],
])("Home checks %s after profiles arrive and reuses stale data", async (stored, id) => {
  const requests = familyNetwork({
    "GET /profiles": () => {
      localStorage.setItem("activeProfileId", stored);
      return [memberProfile, selfProfile];
    },
    "GET /dashboard": () => ({ processingCount: 0 }),
    "GET /dashboard/family": () => [],
    [`GET /profiles/${id}/episodes`]: () => [],
    [`GET /profiles/${id}/year-review`]: () => problem(404),
  });
  localStorage.setItem("activeProfileId", "unchecked");
  expect(loadDashboard()).toBeUndefined();
  await waitFor(() => expect(requests).toHaveLength(5));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(requests[0]?.path).toBe("/profiles");
  const paths = requests.slice(1).map((r) => r.path);
  expect(paths.sort()).toEqual([
    "/dashboard/family",
    `/dashboard?profileId=${id}`,
    `/profiles/${id}/episodes`,
    `/profiles/${id}/year-review`,
  ]);

  await queryClient.invalidateQueries();
  loadDashboard();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(requests).toHaveLength(5);
});

test("Home handles failures of all four reads", async () => {
  const fail = () => problem(500);
  const requests = familyNetwork({
    "GET /dashboard": fail,
    "GET /dashboard/family": fail,
    [`GET /profiles/${selfProfile.id}/episodes`]: fail,
    [`GET /profiles/${selfProfile.id}/year-review`]: fail,
  });
  expect(loadDashboard()).toBeUndefined();
  await waitFor(() => expect(requests.length).toBeGreaterThan(1));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  for (const path of [
    `/dashboard?profileId=${selfProfile.id}`,
    "/dashboard/family",
    `/profiles/${selfProfile.id}/episodes`,
    `/profiles/${selfProfile.id}/year-review`,
  ]) {
    expect(requests.filter((r) => r.path === path)).toHaveLength(1);
  }
});
