/** @vitest-environment jsdom */
import { screen, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { familyNetwork, renderApp, resetApp } from "@/test/render-app";

afterEach(resetApp);

test("the phone and desktop rows show Stable when a change rounds to zero", async () => {
  const marker = {
    markerKey: "tsh",
    name: "TSH",
    category: "thyroid",
    unit: "µIU/mL",
    precision: 2,
    points: [{ value: 2.341 }, { value: 2.344 }],
    latestStatus: "optimal",
    change: { absolute: 0.003, percent: 0.1 },
    direction: "improving",
  };
  familyNetwork({
    "GET /trends": () => ({ reportCount: 2, categories: [], markers: [marker], attention: [] }),
  });
  await renderApp("/trends");

  const row = within(await screen.findByTestId("trend-row"));
  expect(row.getByText("Stable, No change")).toBeTruthy();
  expect(row.getByText("Stable")).toBeTruthy();
  expect(row.getByText("No change")).toBeTruthy();
});
