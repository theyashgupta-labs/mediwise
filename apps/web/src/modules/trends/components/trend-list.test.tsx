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

async function stableRow(
  previous: number,
  latest: number,
  percent: number | null,
  locale: "en" | "hi" = "en",
  precision = 0,
) {
  const marker = {
    markerKey: "glucose_fasting",
    name: "Fasting glucose",
    category: "metabolic",
    unit: "mg/dL",
    precision,
    points: [{ value: previous }, { value: latest }],
    latestStatus: "optimal",
    change: { absolute: latest - previous, percent },
    direction: "stable",
  };
  familyNetwork({
    "GET /trends": () => ({ reportCount: 2, categories: [], markers: [marker], attention: [] }),
  });
  await renderApp("/trends", { locale });
  return within(await screen.findByTestId("trend-row"));
}

test("a stable rise shows the percent on phones and the full change on desktop", async () => {
  const row = await stableRow(80, 90, 12.5);
  expect.soft(row.queryByText("Stable, Changed by 12.5%")).toBeTruthy();
  expect.soft(row.queryByText("Changed by 10 mg/dL (12.5%)")).toBeTruthy();
});

test("a stable fall uses unsigned Hindi wording on phones and desktop", async () => {
  const row = await stableRow(80, 70, -12.5, "hi");
  expect.soft(row.queryByText("स्थिर, 12.5% का बदलाव")).toBeTruthy();
  expect.soft(row.queryByText("10 mg/dL (12.5%) का बदलाव")).toBeTruthy();
});

test("both rows show No change when a nonzero percent accompanies a rounded zero", async () => {
  const row = await stableRow(80, 80.3, 0.4);
  expect.soft(row.queryByText("Stable, No change")).toBeTruthy();
  expect.soft(row.queryByText("No change")).toBeTruthy();
});

test("the phone line falls back to the unsigned amount without a percent", async () => {
  const row = await stableRow(0, 80, null);
  expect(row.getByText("Stable, Changed by 80 mg/dL")).toBeTruthy();
});

test("the phone line uses the full stable change when the percent rounds to zero", async () => {
  const row = await stableRow(80, 80.03, 0.04, "en", 2);
  expect(row.getByText("Stable, Changed by 0.03 mg/dL (0%)")).toBeTruthy();
});
