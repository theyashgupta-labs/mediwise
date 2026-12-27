/** @vitest-environment jsdom */
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { messages } from "@/config/messages";
import { queryClient } from "@/config/query-client";
import {
  familyNetwork,
  memberProfile,
  problem,
  renderApp,
  resetApp,
  selfProfile,
} from "@/test/render-app";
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

  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_001);
  onTestFinished(() => clock.mockRestore());
  loadDashboard();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(requests).toHaveLength(5);
});

test("Home handles failures of all four reads", async () => {
  let failed = true;
  const fail = () => problem(500);
  const requests = familyNetwork({
    "GET /dashboard": () =>
      failed ? fail() : { latest: null, recent: [], processingCount: 0, retests: [] },
    "GET /dashboard/family": fail,
    [`GET /profiles/${selfProfile.id}/episodes`]: fail,
    [`GET /profiles/${selfProfile.id}/year-review`]: fail,
  });
  expect(loadDashboard()).toBeUndefined();
  await waitFor(() => expect(requests).toHaveLength(5));
  for (const path of [
    `/dashboard?profileId=${selfProfile.id}`,
    "/dashboard/family",
    `/profiles/${selfProfile.id}/episodes`,
    `/profiles/${selfProfile.id}/year-review`,
  ]) {
    expect(requests.filter((r) => r.path === path)).toMatchObject([{ method: "GET" }]);
  }

  await renderApp("/");
  await screen.findByText(messages.en.dashboard.loadError);
  const reads = () => requests.filter((r) => r.path === `/dashboard?profileId=${selfProfile.id}`);
  const before = reads().length;
  failed = false;
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  await waitFor(() => expect(reads()).toHaveLength(before + 1));
  await screen.findByText(messages.en.dashboard.empty.title);
  expect(screen.queryByText(messages.en.dashboard.loadError)).toBeNull();
}, 15_000);
