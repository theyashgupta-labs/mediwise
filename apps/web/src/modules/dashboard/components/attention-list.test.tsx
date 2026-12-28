/** @vitest-environment jsdom */
import { screen, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { familyNetwork, renderApp, resetApp } from "@/test/render-app";

afterEach(resetApp);

test("the attention list shows Worsening only when the change is visible", async () => {
  const item = {
    kind: "marker",
    group: "worsening",
    markerKey: "marker_1",
    name: "Marker 1",
    reportId: "r2",
    date: "2026-05-10",
    value: 100.6,
    unit: "mg/dL",
    precision: 0,
    status: "watch",
    previous: { reportId: "r1", value: 100.4, date: "2026-03-01" },
    direction: "worsening",
  };
  familyNetwork({
    "GET /dashboard/family": () => [],
    "GET /dashboard": () => ({
      latest: {
        id: item.reportId,
        date: item.date,
        score: null,
        coverage: null,
        counts: { optimal: 0, watch: 2, risk: 0 },
      },
      newSince: [],
      attention: [item, { ...item, markerKey: "marker_2", name: "Marker 2", value: 101.4 }],
      suggestions: [],
      patterns: [],
      retests: [],
      recent: [],
      processingCount: 0,
    }),
  });
  await renderApp("/");

  const stable = within(await screen.findByRole("link", { name: /Marker 1/ }));
  expect(stable.getByText(/Stable, No change since/)).toBeTruthy();
  expect(stable.queryByText(/Worsening, /)).toBeNull();
  expect(screen.getByText(/Worsening, \+1 since/)).toBeTruthy();
});
