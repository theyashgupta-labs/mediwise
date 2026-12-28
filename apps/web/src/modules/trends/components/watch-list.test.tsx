/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { familyNetwork, preloadAppRoutes, renderApp, resetApp } from "@/test/render-app";

await preloadAppRoutes("/_app", "/_app/", "/_app/trends/");

afterEach(resetApp);

test("the watch list shows Worsening only when the marker precision shows a change", async () => {
  const item = {
    markerKey: "marker_1",
    name: "Marker 1",
    date: "2026-05-10",
    value: 100.4,
    unit: "mg/dL",
    precision: 0,
    status: "risk",
    previous: { value: 100, date: "2026-03-01" },
    direction: "worsening",
  };
  const marker = {
    ...item,
    latestStatus: item.status,
    points: [item.previous, item],
    change: { absolute: 0.4, percent: 0.4 },
  };
  familyNetwork({
    "GET /trends": () => ({
      reportCount: 2,
      categories: [],
      markers: [marker],
      attention: [item, { ...item, markerKey: "marker_2", name: "Marker 2", precision: 1 }],
    }),
  });
  await renderApp("/trends");

  expect(await screen.findByText("Stable, No change")).toBeTruthy();
  expect(screen.getByText(/· No change since/)).toBeTruthy();
  expect(screen.getByText(/Worsening, \+0\.4 since/)).toBeTruthy();
});
