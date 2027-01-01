/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
import { familyNetwork, problem, renderApp, resetApp, selfProfile } from "@/test/render-app";

vi.setConfig({ testTimeout: 15_000 });

const text = messages.en.trends;
const common = messages.en.common;

const marker = (i: number) => ({
  markerKey: `marker_${i}`,
  name: `Marker ${String(i).padStart(2, "0")}`,
  shortName: null,
  category: i % 2 ? "lipids" : "kidney",
  unit: "mg/dL",
  precision: 0,
  points: [{ value: 100 }, { value: 100 + i }],
  labCount: 1,
  latestStatus: i === 1 ? "risk" : "optimal",
  change: { absolute: i, percent: i },
  direction: i === 1 ? "worsening" : "stable",
  calibratedRange: null,
  suggestion: "Ask your doctor before you act on this.",
});

const watch = (i: number) => ({
  markerKey: `marker_${i}`,
  name: `Watch ${i}`,
  date: "2025-03-29",
  value: 120,
  unit: "mg/dL",
  precision: 0,
  status: "risk",
  previous: { value: 100, date: "2024-03-09" },
  direction: "worsening",
});

const markers = Array.from({ length: 12 }, (_, i) => marker(i + 1));

function network() {
  familyNetwork({
    "GET /trends": () => ({
      reportCount: 2,
      categories: [
        { key: "lipids", label: "Cholesterol and lipids" },
        { key: "kidney", label: "Kidney" },
      ],
      markers,
      attention: [1, 2, 3, 4, 5].map(watch),
    }),
  });
}

afterEach(resetApp);

test("an unchecked stable comparison remains in All and its status filter, with no Stable classification", async () => {
  familyNetwork({
    "GET /trends": () => ({
      reportCount: 2,
      categories: [],
      attention: [],
      markers: [{ ...marker(2), comparisonUnchecked: true }, marker(3)],
    }),
  });
  const { navigate } = await renderApp("/trends");
  expect(await screen.findByRole("link", { name: /Marker 02/ })).toBeTruthy();

  await navigate("/trends?status=optimal");
  expect(await screen.findByRole("link", { name: /Marker 02/ })).toBeTruthy();

  await navigate("/trends?direction=stable");
  expect(await screen.findByRole("link", { name: /Marker 03/ })).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("link", { name: /Marker 02/ })).toBeNull());
});

test("the trends list shows 10 rows without suggestions, and Show all reveals the rest in the same order", async () => {
  network();
  await renderApp("/trends");

  expect(await screen.findByText(text.list.facts(12, 2))).toBeTruthy();
  expect(await screen.findAllByTestId("trend-row")).toHaveLength(10);
  expect(screen.queryByText("Ask your doctor before you act on this.")).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: common.showAll(12) }));

  const names = screen
    .getAllByTestId("trend-row")
    .map((row) => row.querySelector("span > span")?.textContent);
  expect(screen.getByRole("link", { name: /Marker 01.*Risk/ })).toBeTruthy();
  expect(screen.getByRole("link", { name: /Marker 02.*Optimal/ })).toBeTruthy();
  expect(names).toEqual(markers.toReversed().map((item) => item.name));
});

test.each(["en", "hi"] as const)(
  "Trends warns in %s when no marker is shared and a page is unchecked",
  async (locale) => {
    familyNetwork({
      "GET /trends": () => ({
        reportCount: 2,
        categories: [],
        markers: [],
        attention: [],
        unchecked: true,
      }),
    });
    await renderApp("/trends", { locale });
    const t = messages[locale].trends;
    expect(await screen.findByText(t.list.noSharedTitle)).toBeTruthy();
    expect(screen.getByText(t.watch.unchecked)).toBeTruthy();
  },
);

test.each(["en", "hi"] as const)(
  "an empty watch list in %s replaces the all-clear only when unchecked is true",
  async (locale) => {
    const warning =
      locale === "en"
        ? "We could not check every page of your reports."
        : "हम आपकी रिपोर्टों का हर पेज नहीं जाँच सके।";
    const none = messages[locale].trends.watch.none;
    for (const flags of [{}, { unchecked: false }, { unchecked: true }]) {
      familyNetwork({
        "GET /trends": () => ({
          reportCount: 2,
          categories: [{ key: "kidney", label: "Kidney" }],
          markers: [marker(2)],
          attention: [],
          ...flags,
        }),
      });
      await renderApp("/trends", { locale });
      const empty = await screen.findByTestId("watch-none");
      expect(empty.textContent).toBe(flags.unchecked ? warning : none);
      resetApp();
    }
  },
);

test("Keep an eye on shows 3 rows with one status badge each, and Show all reveals the rest", async () => {
  network();
  await renderApp("/trends");

  const rows = await screen.findAllByTestId("watch-row");
  const first = rows[0]!;
  expect(rows).toHaveLength(3);
  expect(within(first).getAllByText(common.status.risk)).toHaveLength(1);
  expect(within(first).getByText(/Worsening, \+20 since/)).toBeTruthy();

  await userEvent.click(screen.getByRole("button", { name: common.showAll(5) }));
  expect(screen.getAllByTestId("watch-row")).toHaveLength(5);
});

test("on a phone the Filter button counts the active filters and its sheet holds every filter", async () => {
  network();
  await renderApp("/trends?direction=worsening&category=lipids");

  const button = await screen.findByTestId("trend-filters");
  expect(button.textContent).toContain(text.controls.active(2));
  expect(screen.queryByTestId("trend-category-all")).toBeNull();

  await userEvent.click(button);
  const sheet = await screen.findByRole("dialog");
  expect(within(sheet).getByTestId("trend-category-lipids").getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(within(sheet).getByTestId("trend-direction-worsening").getAttribute("aria-pressed")).toBe(
    "true",
  );
  const pressed = (id: string) =>
    within(sheet).getByTestId(`trend-${id}`).getAttribute("aria-pressed");
  expect(pressed("sort-change")).toBe("true");
  expect(pressed("sort-name")).toBe("false");
  expect(pressed("category-all")).toBe("false");
  expect(pressed("direction-stable")).toBe("false");

  await userEvent.click(within(sheet).getByTestId("trend-status-risk"));
  expect(window.location.search).toContain("status=risk");
  expect(pressed("status-risk")).toBe("true");
  expect(pressed("status-watch")).toBe("false");
  expect(await within(sheet).findByRole("button", { name: text.controls.show(1) })).toBeTruthy();

  await userEvent.click(within(sheet).getByRole("button", { name: text.list.clearFilters }));
  expect(window.location.search).toBe("");
});

test("a failed profile request offers a retry on /trends", async () => {
  familyNetwork({ "GET /profiles": () => new Response(null, { status: 500 }) });
  await renderApp("/trends");
  expect(await screen.findByText(messages.en.profiles.page.loadError)).toBeTruthy();
  const heading = screen.getByRole("heading", { level: 1 });
  expect(heading.textContent).toBe(messages.en.trends.list.title);
  expect(screen.getByRole("button", { name: messages.en.common.retry })).toBeTruthy();
});

const list = {
  reportCount: 2,
  categories: [{ key: "kidney", label: "Kidney" }],
  markers: [marker(2)],
  attention: [],
};

test.each([404, 403])(
  "a trend that returns %i stays out of the list after a 500",
  async (status) => {
    let failed = false;
    familyNetwork({
      "GET /trends": () => (failed ? problem(500) : list),
      "GET /trends/marker_2": () => problem(status),
    });
    const { navigate } = await renderApp("/trends");
    expect(await screen.findByRole("link", { name: /Marker 02.*Optimal/ })).toBeTruthy();

    await navigate("/trends/marker_2");
    const title = status === 404 ? text.detail.emptyTitle : text.detail.loadError;
    expect(await screen.findByText(title)).toBeTruthy();

    failed = true;
    await navigate("/trends");
    expect(await screen.findByText(text.list.loadError)).toBeTruthy();
    const trends = queryClient.getQueryState(["trends", selfProfile.id]);
    expect(trends?.error).toMatchObject({ status: 500 });
    expect(screen.queryAllByTestId("trend-row")).toHaveLength(0);
    expect(screen.queryByText(text.list.facts(1, 2))).toBeNull();
  },
);

async function loadTrends() {
  let status = 0;
  let requests = 0;
  const reply = () => {
    requests += 1;
    return status ? problem(status) : list;
  };
  familyNetwork({ "GET /trends": reply });
  await renderApp("/trends");
  expect(await screen.findByText(text.list.facts(1, 2))).toBeTruthy();
  expect(await screen.findByRole("link", { name: /Marker 02.*Optimal/ })).toBeTruthy();

  const queryKey = ["trends", selfProfile.id];
  return async (nextStatus: number) => {
    const previous = requests;
    status = nextStatus;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey, exact: true });
      await new Promise((resolve) => setTimeout(resolve));
    });
    expect(requests).toBeGreaterThan(previous);
    return queryKey;
  };
}

test("the trends list stays visible when a background refresh fails", async () => {
  const refresh = await loadTrends();
  const queryKey = await refresh(500);

  expect(queryClient.getQueryState(queryKey)?.status).toBe("error");
  expect(screen.queryByText(text.list.loadError)).toBeNull();
  expect(screen.getByRole("link", { name: /Marker 02.*Optimal/ })).toBeTruthy();
});

test("the trends list shows a load error and hides a removed profile's markers after a 404 refresh", async () => {
  const refresh = await loadTrends();
  await refresh(404);

  expect(await screen.findByText(text.list.loadError)).toBeTruthy();
  expect(screen.queryAllByTestId("trend-row")).toHaveLength(0);
  expect(screen.queryByText(text.list.facts(1, 2))).toBeNull();
});

test("the trends list stays hidden when a 500 follows a 403", async () => {
  const refresh = await loadTrends();
  const queryKey = await refresh(403);

  expect(await screen.findByText(text.list.loadError)).toBeTruthy();
  expect(screen.queryAllByTestId("trend-row")).toHaveLength(0);
  expect(screen.queryByText(text.list.facts(1, 2))).toBeNull();
  await waitFor(() =>
    expect(queryClient.getQueryState(queryKey)).toMatchObject({
      data: undefined,
      error: { status: 403 },
      fetchStatus: "idle",
    }),
  );

  await refresh(500);
  expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({ status: 500 });
  expect(screen.getByText(text.list.loadError)).toBeTruthy();
  expect(screen.queryAllByTestId("trend-row")).toHaveLength(0);
  expect(screen.queryByText(text.list.facts(1, 2))).toBeNull();
});

test.each([
  { shared: false, populated: false },
  { shared: true, populated: false },
  { shared: true, populated: true },
])("Trends warns about ranges with lists %j", async ({ shared, populated }) => {
  familyNetwork({
    "GET /trends": () => ({
      reportCount: 2,
      categories: [],
      markers: shared ? [marker(2)] : [],
      attention: populated ? [watch(2)] : [],
      unchecked: true,
      uncheckedCause: "range",
    }),
  });
  await renderApp("/trends");
  expect(
    await screen.findByText("We could not read every lab range in your reports."),
  ).toBeTruthy();
  expect(screen.queryByText(text.watch.unchecked)).toBeNull();
});

test("the watch list hides No change and keeps warning rows", async () => {
  familyNetwork({
    "GET /trends": () => ({
      reportCount: 2,
      categories: [],
      markers: [marker(1)],
      attention: [{ ...watch(1), value: 100, direction: "stable" }, watch(2)],
      latestConflictKeys: ["marker_1", "marker_2"],
      attentionConflicts: [
        { markerKey: "marker_1", current: { date: watch(1).date, readings: [] } },
      ],
    }),
  });
  await renderApp("/trends");

  const [conflict, worsening] = await screen.findAllByTestId("watch-row");
  expect(within(conflict!).getByText(common.status.risk)).toBeTruthy();
  expect(within(conflict!).queryByText(/No change/)).toBeNull();
  expect(screen.getByText(text.conflict).closest("a")).toBeNull();
  expect(within(worsening!).getByText(/Worsening, \+20 since/)).toBeTruthy();
  expect(within(worsening!).queryByText(text.conflict)).toBeNull();
});

test.each([
  { values: [150, 72], selectedRisk: false },
  { values: [72, 150], selectedRisk: true },
])("the optimal filter includes earlier ECG readings $values", async ({ values, selectedRisk }) => {
  const [value] = values;
  const optimal = { reportId: "earlier", value: 72, status: "optimal", unit: "bpm", labName: null };
  const risk = { ...optimal, value: 150, status: "risk" };
  const heartRate = {
    ...marker(1),
    markerKey: "heart_rate",
    name: "Heart rate",
    unit: "bpm",
    points: [
      {
        ...risk,
        value,
        status: selectedRisk ? "optimal" : "risk",
        collectedAt: "2024-03-09",
        conflict: { unit: "bpm", readings: [optimal], ...(selectedRisk && { primary: risk }) },
      },
      { ...risk, reportId: "latest", collectedAt: "2025-03-29" },
    ],
  };
  familyNetwork({ "GET /trends": () => ({ ...list, markers: [heartRate, marker(2)] }) });
  await renderApp("/trends?status=optimal");

  expect(await screen.findByRole("link", { name: /Heart rate.*Risk/ })).toBeTruthy();
  expect(screen.getByText(text.earlierConflict)).toBeTruthy();
  for (const name of [/72.*Optimal/, /150.*Risk/]) {
    expect(screen.getByRole("link", { name }).getAttribute("href")).toBe("/reports/earlier");
  }
});

test("the Trends header uses the singular for one report", async () => {
  familyNetwork({
    "GET /trends": () => ({
      reportCount: 1,
      categories: [],
      markers: [],
      conflictMarkers: [marker(1)],
      attention: [],
    }),
  });
  await renderApp("/trends");

  expect(await screen.findByText("1 marker, 1 report")).toBeTruthy();
});

test.each(["en", "hi"] as const)(
  "Trends lists and filters text conflicts in %s",
  async (locale) => {
    const t = messages[locale].trends;
    const name = "HBsAg";
    const date = "2025-03-29";
    const day = {
      date,
      readings: [],
      textReadings: [
        {
          reportId: "negative",
          valueText: "Negative",
          status: "optimal" as const,
          labName: "Lab A",
        },
        { reportId: "positive", valueText: "Positive", status: "risk" as const, labName: "Lab B" },
      ],
    };
    familyNetwork({
      "GET /trends": ({ path }) => {
        expect(path).not.toContain("textConflicts");
        return {
          reportCount: 2,
          categories: [],
          markers: [],
          textConflictMarkers: [
            {
              ...marker(1),
              markerKey: "hbsag",
              name,
              unit: null,
              points: [],
              latestStatus: "unknown",
              change: null,
              direction: "stable",
              conflicting: true,
              suggestion: null,
              textConflicts: [day],
            },
          ],
          conflictCategories: [{ key: "lipids", label: "Test category" }],
          latestConflictKeys: ["hbsag"],
          attention: [],
        };
      },
    });

    await renderApp("/trends?category=lipids&status=risk", { locale });
    expect(await screen.findByText(t.list.facts(1, 2))).toBeTruthy();
    const row = await screen.findByTestId("trend-row");
    expect(row.getAttribute("href")).toBe("/trends/hbsag");
    expect(row.textContent).toBe(name);
    expect(row.querySelector("svg polyline")).toBeNull();
    expect(screen.queryByText(t.watch.none)).toBeNull();
    for (const reading of day.textReadings) {
      const link = screen.getByRole("link", { name: new RegExp(reading.valueText) });
      expect(link.getAttribute("href")).toBe(`/reports/${reading.reportId}`);
      expect(within(link).getByText(reading.labName)).toBeTruthy();
      expect(within(link).getByText(messages[locale].common.status[reading.status])).toBeTruthy();
    }
  },
);

test.each(["en", "hi"] as const)(
  "Trends watch shows mixed conflict evidence in %s",
  async (locale) => {
    const item = watch(1);
    familyNetwork({
      "GET /trends": () => ({
        reportCount: 2,
        categories: [{ key: "lipids", label: "Test category" }],
        markers: [marker(1)],
        attention: [item],
        attentionConflicts: [
          {
            markerKey: item.markerKey,
            current: {
              date: item.date,
              readings: [
                {
                  reportId: "numeric",
                  value: 120,
                  unit: "mg/dL",
                  status: "risk",
                  labName: "Lab A",
                },
              ],
              textReadings: [
                { reportId: "text", valueText: "Negative", status: "optimal", labName: "Lab B" },
              ],
            },
          },
        ],
      }),
    });
    await renderApp("/trends", { locale });
    const t = messages[locale];
    const watchRegion = within(
      await screen.findByRole("region", { name: new RegExp(t.trends.watch.title) }),
    );
    const negative = watchRegion.getByRole("link", { name: /Negative/ });
    expect(negative.getAttribute("href")).toBe("/reports/text");
    expect(within(negative).getByText(t.common.status.optimal)).toBeTruthy();
    expect(watchRegion.getByRole("link", { name: /120.*Lab A/ }).getAttribute("href")).toBe(
      "/reports/numeric",
    );
    expect(
      within(watchRegion.getByTestId("watch-row")).getByText(t.common.status.risk),
    ).toBeTruthy();
  },
);

test.each(["none", "optimal", "unknown"] as const)(
  "a text disagreement without a comparison has no direction, numeric point %s",
  async (numeric) => {
    familyNetwork({
      "GET /trends": () => ({
        reportCount: 3,
        categories: [],
        markers: [],
        attention: [],
        textConflictMarkers: [
          {
            ...marker(1),
            name: "HBsAg",
            markerKey: "hbsag",
            unit: null,
            latestStatus: numeric === "none" ? "unknown" : numeric,
            change: null,
            direction: "stable",
            suggestion: null,
            points:
              numeric !== "none"
                ? [
                    {
                      reportId: "later",
                      collectedAt: "2026-02-10",
                      createdAt: "2026-02-10T12:00:00Z",
                      value: 2,
                      status: numeric,
                      labName: null,
                      labRange: null,
                      calibratedRange: null,
                      labChange: false,
                      sameDay: [],
                      linked: false,
                      episode: null,
                    },
                  ]
                : [],
            textConflicts: [
              {
                date: "2026-01-10",
                readings: [],
                textReadings: [
                  { reportId: "a", valueText: "Negative", status: "optimal", labName: null },
                  { reportId: "b", valueText: "Positive", status: "risk", labName: null },
                ],
              },
            ],
          },
        ],
      }),
    });

    const { navigate } = await renderApp("/trends");
    const row = await screen.findByTestId("trend-row");
    expect.soft(row.textContent).not.toContain(text.direction.stable);
    expect.soft(row.textContent).not.toContain(messages.en.markers.noChange);
    expect.soft(screen.queryByText(text.watch.none)).toBeNull();

    await navigate("/trends?direction=stable");
    expect(await screen.findByText(text.list.noMatchTitle)).toBeTruthy();
  },
);

test("a one-day numeric disagreement stays visible above ten unchanged markers", async () => {
  const date = "2026-01-10";
  const optimal = {
    reportId: "glucose-optimal",
    value: 90,
    unit: "mg/dL",
    status: "optimal",
    labName: null,
  };
  familyNetwork({
    "GET /trends": () => ({
      ...list,
      reportCount: 3,
      markers: markers
        .slice(0, 10)
        .map((item) => ({ ...item, change: { absolute: 0, percent: 0 } })),
      conflictMarkers: [
        {
          ...marker(1),
          markerKey: "glucose_fasting",
          name: "Fasting glucose",
          change: null,
          direction: "stable",
          conflicting: true,
          points: [
            {
              ...optimal,
              reportId: "glucose-risk",
              value: 190,
              status: "risk",
              collectedAt: date,
              createdAt: date,
              labChange: false,
              labRange: null,
              calibratedRange: null,
              sameDay: [],
              linked: false,
              episode: null,
              conflict: { unit: "mg/dL", readings: [optimal] },
            },
          ],
        },
      ],
      latestConflictKeys: ["glucose_fasting"],
    }),
  });
  await renderApp("/trends");

  const rows = await screen.findAllByTestId("trend-row");
  expect(rows).toHaveLength(10);
  expect(rows[0]?.getAttribute("href")).toBe("/trends/glucose_fasting");
  expect(screen.getByRole("link", { name: /90.*Optimal/ })).toBeTruthy();
});

test("a text-only disagreement leaves all ten numeric rows visible", async () => {
  const numeric = markers
    .slice(0, 10)
    .map((item) => ({ ...item, change: { absolute: 0, percent: 0 } }));
  familyNetwork({
    "GET /trends": () => ({
      ...list,
      reportCount: 3,
      markers: numeric,
      latestConflictKeys: ["hbsag"],
      textConflictMarkers: [
        {
          ...marker(1),
          markerKey: "hbsag",
          name: "HBsAg",
          unit: null,
          points: [],
          latestStatus: "unknown",
          change: null,
          direction: "stable",
          suggestion: null,
          conflicting: true,
          textConflicts: [
            {
              date: "2026-01-10",
              readings: [],
              textReadings: [
                { reportId: "negative", valueText: "Negative", status: "optimal", labName: null },
                { reportId: "positive", valueText: "Positive", status: "risk", labName: null },
              ],
            },
          ],
        },
      ],
    }),
  });
  await renderApp("/trends");

  const rows = await screen.findAllByTestId("trend-row");
  expect(rows).toHaveLength(11);
  expect(rows.slice(1).map((row) => row.getAttribute("href"))).toEqual(
    numeric.map(({ markerKey }) => `/trends/${markerKey}`),
  );
  expect(screen.queryByRole("button", { name: common.showAll(11) })).toBeNull();
});
