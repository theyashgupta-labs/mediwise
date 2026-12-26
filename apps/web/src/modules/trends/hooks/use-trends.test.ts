/** @vitest-environment jsdom */
import { waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { queryClient } from "@/config/query-client";
import { familyNetwork, memberProfile, problem, resetApp, selfProfile } from "@/test/render-app";
import { loadTrends } from "./use-trends";

afterEach(resetApp);

test.each([
  [memberProfile.id, memberProfile.id],
  ["removed", selfProfile.id],
])("Trends validates %s before requesting markers and reuses stale data", async (stored, id) => {
  localStorage.setItem("activeProfileId", stored);
  const requests = familyNetwork({ "GET /trends": () => ({ markers: [] }) });
  expect(loadTrends()).toBeUndefined();
  await waitFor(() => expect(requests).toHaveLength(2));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await queryClient.invalidateQueries();
  loadTrends();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(requests.map((r) => r.path)).toEqual(["/profiles", `/trends?profileId=${id}`]);
});

test("Trends handles a failed marker request", async () => {
  const requests = familyNetwork({ "GET /trends": () => problem(500) });
  expect(loadTrends()).toBeUndefined();
  await waitFor(() => expect(requests).toHaveLength(2));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
});
