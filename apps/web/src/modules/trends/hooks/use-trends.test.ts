/** @vitest-environment jsdom */
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/test/messages";
import { queryClient } from "@/config/query-client";
import {
  familyNetwork,
  memberProfile,
  problem,
  renderApp,
  resetApp,
  selfProfile,
} from "@/test/render-app";
import { loadTrends } from "./use-trends";

vi.setConfig({ testTimeout: 15_000 });

afterEach(() => {
  resetApp();
  vi.restoreAllMocks();
});

function trends(name: string) {
  return {
    reportCount: 2,
    categories: [{ key: "lipids", label: "Lipids" }],
    attention: [],
    markers: [
      {
        markerKey: "ldl_cholesterol",
        name,
        category: "lipids",
        unit: "mg/dL",
        precision: 0,
        points: [{ value: 100 }, { value: 101 }],
        latestStatus: "optimal",
        change: { absolute: 1, percent: 1 },
        direction: "stable",
      },
    ],
  };
}

test.each([
  [memberProfile.id, memberProfile.id],
  ["removed", selfProfile.id],
])("Trends validates %s before requesting markers and reuses stale data", async (stored, id) => {
  localStorage.setItem("activeProfileId", stored);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  let refresh = false;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = familyNetwork({
    "GET /trends": () =>
      refresh ? pending.then(() => trends("Updated LDL")) : trends("Saved LDL"),
  });
  const path = `/trends?profileId=${id}&textConflicts=1`;
  expect(loadTrends()).toBeUndefined();
  await waitFor(() => expect(requests.map((r) => r.path)).toEqual(["/profiles", path]));
  const page = await renderApp("/trends");
  await screen.findByText("Saved LDL");
  page.unmount();
  expect(requests.filter((r) => r.path === path)).toHaveLength(1);

  clock.mockReturnValue(now + 30_001);
  const before = requests.length;
  loadTrends();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(requests.slice(before)).toEqual([]);

  refresh = true;
  try {
    await renderApp("/trends");
    await waitFor(() => expect(requests.filter((r) => r.path === path)).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText("Saved LDL")).toBeTruthy());
  } finally {
    release();
  }
  await screen.findByText("Updated LDL");
  expect(screen.queryByText("Saved LDL")).toBeNull();
});

test("Trends handles a failed marker request", async () => {
  let failed = true;
  const requests = familyNetwork({
    "GET /trends": () => (failed ? problem(500) : trends("Recovered LDL")),
  });
  const path = `/trends?profileId=${selfProfile.id}&textConflicts=1`;
  expect(loadTrends()).toBeUndefined();
  await waitFor(() =>
    expect(requests).toMatchObject([
      { method: "GET", path: "/profiles" },
      { method: "GET", path },
    ]),
  );

  await renderApp("/trends");
  await screen.findByText(messages.en.trends.list.loadError);
  const reads = () => requests.filter((r) => r.method === "GET" && r.path === path);
  const before = reads().length;
  failed = false;
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  await waitFor(() => expect(reads()).toHaveLength(before + 1));
  await screen.findByText("Recovered LDL");
  expect(screen.queryByText(messages.en.trends.list.loadError)).toBeNull();
});
