/** @vitest-environment jsdom */
import { screen, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { messages } from "@/test/messages";
import { familyNetwork, renderApp, resetApp } from "@/test/render-app";

afterEach(resetApp);

test("the phone and desktop rows show Stable when a change rounds to zero", async () => {
  const marker = {
    markerKey: "tsh",
    name: "TSH",
    category: "thyroid",
    unit: "µIU/mL",
    precision: 2,
    points: [{ value: 2.341 }, { value: 2.344, labName: "Lab A" }],
    latestStatus: "optimal",
    change: { absolute: 0.003, percent: 0.1 },
    direction: "improving",
  };
  familyNetwork({
    "GET /trends": () => ({ reportCount: 2, categories: [], markers: [marker], attention: [] }),
  });
  await renderApp("/trends");

  const link = await screen.findByTestId("trend-row");
  expect(link.getAttribute("href")).toBe("/trends/tsh");
  const row = within(link);
  expect(row.getByText("Stable, No change")).toBeTruthy();
  expect(row.getByText("Stable")).toBeTruthy();
  expect(row.getByText("No change")).toBeTruthy();
  expect(within(link.parentElement!).queryByText("Lab A")).toBeNull();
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

test.each([
  {
    locale: "en",
    caveat:
      "MediWise could not check one of these results against a range, so this change may not be real. Ask your doctor to check both results.",
  },
  {
    locale: "hi",
    caveat:
      "MediWise इनमें से एक नतीजे को रेंज से नहीं जाँच सका, इसलिए यह बदलाव असली न भी हो। अपने डॉक्टर से दोनों नतीजे जाँचने को कहें।",
  },
] as const)(
  "both layouts warn about unchecked comparisons in $locale",
  async ({ locale, caveat }) => {
    const marker = {
      category: "blood_count",
      unit: "gm%",
      precision: 1,
      points: [{ value: 21 }, { value: 8 }],
      latestStatus: "risk",
      comparisonUnchecked: true,
    };
    familyNetwork({
      "GET /trends": () => ({
        reportCount: 2,
        categories: [],
        attention: [],
        markers: [
          {
            ...marker,
            markerKey: "stable",
            name: "Stable marker",
            direction: "stable",
            change: { absolute: 0, percent: 0 },
          },
          {
            ...marker,
            markerKey: "improving",
            name: "Improving marker",
            direction: "improving",
            change: { absolute: 2, percent: 10 },
          },
          {
            ...marker,
            markerKey: "hb",
            name: "Haemoglobin",
            direction: "worsening",
            change: { absolute: -13, percent: -61.9 },
          },
        ],
      }),
    });
    await renderApp("/trends", { locale });

    const links = await screen.findAllByTestId("trend-row");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/trends/hb",
      "/trends/improving",
      "/trends/stable",
    ]);
    for (const link of links) {
      const rendered = within(link);
      expect(rendered.getByText(caveat)).toBeTruthy();
      expect(link.textContent).not.toMatch(/61\.9%|10%|−13|\+2/);
      expect(rendered.queryByText(messages[locale].markers.noChange)).toBeNull();
      expect(rendered.queryByText(messages[locale].trends.direction.stable)).toBeNull();
      expect(rendered.queryByText(messages[locale].trends.direction.improving)).toBeNull();
    }
    const worsening = within(links[0]!);
    expect(worsening.getAllByText(messages[locale].trends.direction.worsening)).toHaveLength(2);
    expect(worsening.getByText(messages[locale].common.status.risk)).toBeTruthy();
    expect(worsening.getByText("8")).toBeTruthy();
    expect(links[0]?.querySelector("polyline")).toBeTruthy();
    expect(screen.queryByTestId("watch-none")).toBeNull();
  },
);

test.each([
  { locale: "en", filter: "risk", label: "Readings from this day do not agree" },
  { locale: "hi", filter: "optimal", label: "परस्पर विरोधी रीडिंग" },
] as const)("the $locale conflict matches $filter", async ({ locale, filter, label }) => {
  const marker = {
    markerKey: "heart_rate",
    name: "Heart rate",
    category: "studies",
    unit: "bpm",
    precision: 0,
    latestStatus: "optimal",
    change: { absolute: 0, percent: 0 },
    direction: "stable",
    conflicting: true,
    points: [
      { value: 72 },
      {
        reportId: "a",
        value: 72,
        collectedAt: "2025-06-01",
        createdAt: "2025-06-01T08:00:00Z",
        conflict: {
          unit: "bpm",
          readings: [{ reportId: "b", value: 150, unit: "bpm", status: "risk" }],
        },
      },
    ],
  };
  familyNetwork({
    "GET /trends": () => ({
      reportCount: 2,
      categories: [],
      markers: [marker],
      attention: [],
      latestConflictKeys: ["heart_rate"],
    }),
  });
  await renderApp(`/trends?status=${filter}`, { locale });

  const link = await screen.findByTestId("trend-row");
  const row = within(link.parentElement!);
  expect(row.getByText(label)).toBeTruthy();
  expect(row.getByText("150")).toBeTruthy();
  expect(row.getAllByText("bpm")).toHaveLength(2);
  expect(row.getByText(messages[locale].common.status.risk)).toBeTruthy();
  expect(row.queryByText(messages[locale].trends.direction.stable)).toBeNull();
  expect(screen.queryByTestId("watch-none")).toBeNull();
});

test.each([true, false])("Risk keeps both readings with risk first: %s", async (riskFirst) => {
  const base = { reportId: "earlier", unit: "bpm" };
  const risk = { ...base, value: 150, status: "risk" as const, labName: "Lab B" };
  const optimal = { ...base, value: 72, status: "optimal" as const, labName: "Lab A" };
  const marker = {
    markerKey: "heart_rate",
    name: "Heart rate",
    category: "studies",
    unit: "bpm",
    precision: 0,
    latestStatus: "watch",
    direction: "stable",
    conflictDirection: null,
    points: [
      {
        ...(riskFirst ? risk : optimal),
        collectedAt: "2026-01-10",
        createdAt: "2026-01-10T08:00:00Z",
        conflict: { unit: "bpm", readings: [optimal], ...(!riskFirst && { primary: risk }) },
      },
      { ...risk, reportId: "later", value: 105, status: "watch" },
    ],
  };
  familyNetwork({
    "GET /trends": () => ({ reportCount: 2, categories: [], markers: [marker], attention: [] }),
  });
  await renderApp("/trends?status=risk");

  const link = await screen.findByTestId("trend-row");
  const row = within(link.parentElement!);
  expect(row.getByText(messages.en.trends.earlierConflict)).toBeTruthy();
  expect(screen.getByRole("link", { name: /Heart rate/ })).toBe(link);
  const latest = within(link);
  expect(latest.getByText("105")).toBeTruthy();
  expect(latest.getByText("Lab B")).toBeTruthy();
  for (const reading of [risk, optimal]) {
    const status = messages.en.common.status[reading.status];
    const name = new RegExp(`${reading.value}.*bpm.*${status}.*${reading.labName}`);
    expect(row.getByRole("link", { name }).getAttribute("href")).toBe("/reports/earlier");
  }
});
