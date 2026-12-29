/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
import {
  familyNetwork,
  memberProfile,
  problem,
  refuseAfterTokenChange,
  renderApp,
  resetApp,
  selfProfile,
} from "@/test/render-app";
import { loadDashboard } from "./use-dashboard";

vi.setConfig({ testTimeout: 15_000 });

afterEach(resetApp);

test.each([
  [memberProfile.id, memberProfile.id],
  ["removed", selfProfile.id],
])("Home checks %s after profiles arrive and reuses stale data", async (stored, id) => {
  const report = { id: "r1", date: "2026-08-04", status: "done", score: null, fileNames: [] };
  const home = (title: string) => ({
    latest: null,
    recent: [{ ...report, title }],
    processingCount: 0,
    retests: [],
  });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let refresh = false;
  const requests = familyNetwork({
    "GET /profiles": () => {
      localStorage.setItem("activeProfileId", stored);
      return [memberProfile, selfProfile];
    },
    "GET /dashboard": () =>
      refresh ? pending.then(() => home("Updated panel")) : home("Saved panel"),
    "GET /dashboard/family": () => [],
    [`GET /profiles/${id}/episodes`]: () => ({ episodes: [], proposal: null }),
    [`GET /profiles/${id}/year-review`]: () => problem(404),
  });
  localStorage.setItem("activeProfileId", "unchecked");
  expect(loadDashboard()).toBeUndefined();
  await waitFor(() => expect(requests).toHaveLength(5));
  expect(requests[0]?.path).toBe("/profiles");
  const paths = requests.slice(1).map((r) => r.path);
  expect(paths.sort()).toEqual([
    "/dashboard/family",
    `/dashboard?profileId=${id}`,
    `/profiles/${id}/episodes`,
    `/profiles/${id}/year-review`,
  ]);

  const page = await renderApp("/");
  await screen.findByText("Saved panel");
  page.unmount();
  const reads = () => requests.filter((r) => r.path === `/dashboard?profileId=${id}`);
  expect(reads()).toHaveLength(1);

  const before = requests.length;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_001);
  onTestFinished(() => clock.mockRestore());
  loadDashboard();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(requests).toHaveLength(before);

  refresh = true;
  try {
    await renderApp("/");
    await waitFor(() => expect(reads()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText("Saved panel")).toBeTruthy());
  } finally {
    release();
  }
  await screen.findByText("Updated panel");
  expect(screen.queryByText("Saved panel")).toBeNull();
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

test.each(["dashboard", "dashboard-status"])("a 401 on %s clears Home", async (source) => {
  const report = {
    id: "r1",
    date: "2026-08-04",
    status: "done",
    title: "Sample panel",
    score: null,
    fileNames: [],
  };
  let refused = false;
  familyNetwork({
    "GET /dashboard": () =>
      refused
        ? refuseAfterTokenChange()
        : { latest: null, recent: [report], processingCount: 1, retests: [] },
    "GET /dashboard/status": () => (refused ? refuseAfterTokenChange() : { processingCount: 1 }),
    "GET /dashboard/family": () => [
      { ...selfProfile, latest: null },
      { ...memberProfile, latest: { date: report.date, score: 78, riskCount: 0 } },
    ],
    [`GET /profiles/${selfProfile.id}/episodes`]: () => ({ episodes: [], proposal: null }),
    [`GET /profiles/${selfProfile.id}/year-review`]: () => problem(404),
  });
  await renderApp("/");
  await screen.findByText("Sample panel");
  const family = { name: messages.en.dashboard.family.title };
  const section = within(await screen.findByRole("region", family));
  expect(section.getByText(memberProfile.name)).toBeTruthy();
  expect(section.getByText("78")).toBeTruthy();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  refused = true;
  await act(() => queryClient.refetchQueries({ queryKey: [source, selfProfile.id] }));
  await screen.findByText(messages.en.dashboard.loadError);
  expect(screen.queryByText("Sample panel")).toBeNull();
  expect(screen.queryByRole("region", family)).toBeNull();
  expect(screen.queryByText(messages.en.dashboard.empty.title)).toBeNull();
  expect(queryClient.getQueryData(["dashboard", selfProfile.id])).toBeUndefined();
  expect(queryClient.getQueryData([source, selfProfile.id])).toBeUndefined();
  refused = false;
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  await screen.findByText("Sample panel");
});
