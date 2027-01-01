/** @vitest-environment jsdom */
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/test/messages";
import { renderInApp, resetApp, selfProfile } from "@/test/render-app";
import { formatReviewDate } from "../config/year-review";
import { YearReviewView } from "./year-review-view";

afterEach(resetApp);

test("an incomplete score shows the fallback and a pending intro cannot be requested twice", async () => {
  const write = vi.fn();
  await renderInApp(
    <YearReviewView
      review={{
        from: "2025-03-12",
        to: "2025-11-09",
        reportCount: 2,
        labCount: 1,
        score: { from: 74, to: null },
        intro: null,
        moved: [],
        stillAtRisk: [],
        measuredOnce: [],
      }}
      profileId={selfProfile.id}
      writingIntro
      introError={false}
      onWriteIntro={write}
    />,
  );
  const t = messages.en.yearReview;
  expect(screen.getByText(t.noScore)).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: t.page.writeIntro }));
  expect(write).not.toHaveBeenCalled();
});

test("the review shows both printed text values without a numeric chart link", async () => {
  const from = "2025-03-12";
  const to = "2025-11-09";
  await renderInApp(
    <YearReviewView
      review={{
        from,
        to,
        reportCount: 2,
        labCount: 1,
        score: { from: null, to: null },
        intro: null,
        moved: [
          {
            markerKey: "hbsag",
            name: "HBsAg",
            unit: null,
            precision: 0,
            direction: "worsened",
            from: { value: "Negative", date: from, status: "unknown" },
            to: { value: "Positive", date: to, status: "risk" },
          },
        ],
        stillAtRisk: [],
        measuredOnce: [],
      }}
      profileId={selfProfile.id}
      writingIntro={false}
      introError={false}
      onWriteIntro={vi.fn()}
    />,
  );
  expect(screen.getByText("Negative")).toBeTruthy();
  expect(screen.getByText("Positive")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "HBsAg" })).toBeNull();
});

test("the Hindi heading includes changes within the same status", () => {
  expect(messages.hi.yearReview.moved.title).toBe("जो मार्कर बदले");
});

test.each(["en", "hi"] as const)(
  "the %s review separates recent worsening from the annual readings",
  async (locale) => {
    const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
    const from = "2025-01-01";
    const middle = "2025-04-01";
    const to = "2025-05-01";
    await renderInApp(
      <RouterContextProvider router={router}>
        <YearReviewView
          review={{
            from,
            to,
            reportCount: 3,
            labCount: 1,
            score: { from: null, to: null },
            intro: null,
            moved: [],
            measuredOnce: [],
            stillAtRisk: [
              {
                markerKey: "calcium",
                name: "Calcium",
                unit: "mg/dL",
                precision: 1,
                direction: "worsened",
                from: { date: from, value: 15, status: "risk" },
                recentFrom: { date: middle, value: 12, status: "risk" },
                to: { date: to, value: 14, status: "risk" },
              },
            ],
          }}
          profileId={selfProfile.id}
          writingIntro={false}
          introError={false}
          onWriteIntro={vi.fn()}
        />
      </RouterContextProvider>,
      { locale },
    );
    const t = messages[locale].yearReview;
    const risk = within(screen.getByRole("region", { name: t.risk.title }));
    const annual = within(risk.getByRole("group", { name: t.risk.annual }));
    const recent = within(risk.getByRole("group", { name: t.risk.recent }));
    expect(annual.getByText("15")).toBeTruthy();
    expect(annual.getByText("14")).toBeTruthy();
    expect(annual.getByText(t.period(formatReviewDate(from), formatReviewDate(to)))).toBeTruthy();
    expect(annual.queryByText(t.direction.worsened)).toBeNull();
    expect(recent.getByText("12")).toBeTruthy();
    expect(recent.getByText("14")).toBeTruthy();
    expect(recent.getByText(t.period(formatReviewDate(middle), formatReviewDate(to)))).toBeTruthy();
    expect(recent.getByText(t.direction.worsened)).toBeTruthy();
    expect(screen.getByText(t.stats.moved).nextElementSibling?.textContent).toBe("1");
  },
);

test.each(["en", "hi"] as const)(
  "the %s review keeps a disputed comparison neutral and still counts worsening",
  async (locale) => {
    const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
    const from = "2025-01-10";
    const to = "2025-03-10";
    const glucose = { markerKey: "glucose_fasting", name: "Fasting glucose", unit: "mg/dL" };
    const heartRate = { markerKey: "heart_rate", name: "Heart rate", unit: "bpm" };
    const clear = "Fasting glucose moved from risk to watch status.";
    await renderInApp(
      <RouterContextProvider router={router}>
        <YearReviewView
          review={{
            from,
            to,
            reportCount: 3,
            labCount: 1,
            score: { from: null, to: null },
            intro: [clear],
            conflicts: [
              {
                markerKey: glucose.markerKey,
                name: glucose.name,
                days: [
                  {
                    date: from,
                    readings: [
                      { reportId: "a", value: 90, unit: "mg/dL", status: "optimal", labName: null },
                      { reportId: "b", value: 160, unit: "mg/dL", status: "risk", labName: null },
                    ],
                  },
                ],
              },
            ],
            moved: [
              {
                ...glucose,
                precision: 0,
                direction: "improved",
                from: { date: from, value: 160, status: "risk" },
                to: { date: to, value: 105, status: "watch" },
              },
              {
                ...heartRate,
                precision: 0,
                direction: "worsened",
                from: { date: from, value: 72, status: "optimal" },
                to: { date: to, value: 105, status: "watch" },
              },
            ],
            stillAtRisk: [],
            measuredOnce: [
              {
                markerKey: "ldl_cholesterol",
                name: "LDL cholesterol",
                precision: 0,
                unit: "mg/dL",
                date: to,
                value: 190,
                status: "risk",
              },
            ],
          }}
          profileId={selfProfile.id}
          writingIntro={false}
          introError={false}
          onWriteIntro={vi.fn()}
        />
      </RouterContextProvider>,
      { locale },
    );

    const { yearReview: t, trends, common } = messages[locale];
    expect(screen.queryByText(clear)).toBeNull();
    expect(screen.queryByText(t.risk.empty)).toBeNull();
    expect(screen.queryByRole("button", { name: t.page.writeIntro })).toBeNull();
    expect(screen.queryByText(trends.watch.title)).toBeNull();
    expect(screen.getByText(t.stats.moved).nextElementSibling?.textContent).toBe("1");
    const moved = within(screen.getByRole("region", { name: t.moved.title }));
    expect(moved.getByText(heartRate.name)).toBeTruthy();
    expect(moved.getByText(t.direction.worsened)).toBeTruthy();
    expect(moved.queryByText(glucose.name)).toBeNull();
    expect(screen.queryByText(t.direction.improved)).toBeNull();

    const conflict = within(
      screen.getByText(trends.conflict, { selector: "li span" }).closest("li")!,
    );
    const comparison = within(conflict.getByRole("group", { name: t.risk.annual }));
    const period = t.period(formatReviewDate(from), formatReviewDate(to));
    expect(comparison.getByText(period)).toBeTruthy();
    expect(comparison.getByText("160")).toBeTruthy();
    expect(comparison.getByText(common.status.risk)).toBeTruthy();
    expect(comparison.getByText("105")).toBeTruthy();
    expect(comparison.getByText(common.status.watch)).toBeTruthy();
    expect(conflict.getByRole("link", { name: /90/ }).getAttribute("href")).toBe("/reports/a");
    expect(conflict.getByRole("link", { name: /160/ }).getAttribute("href")).toBe("/reports/b");
    const once = within(screen.getByRole("region", { name: t.once.titleOn(formatReviewDate(to)) }));
    expect(once.getByText("190")).toBeTruthy();
    expect(once.getByText(common.status.risk)).toBeTruthy();
  },
);

test.each([
  { locale: "en", mixed: false, label: "Numeric reading" },
  { locale: "hi", mixed: false, label: "संख्यात्मक रीडिंग" },
  { locale: "en", mixed: true, label: "Numeric reading" },
  { locale: "hi", mixed: true, label: "संख्यात्मक रीडिंग" },
] as const)(
  "the $locale review shows text evidence with mixed=$mixed",
  async ({ locale, mixed, label }) => {
    const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
    const from = "2025-01-10";
    const to = "2025-03-10";
    const marker = { markerKey: "hbsag", name: "HBsAg", unit: null, precision: 0 };
    const day = {
      date: to,
      readings: mixed
        ? [
            {
              reportId: "numeric",
              value: 3,
              unit: null,
              status: "optimal" as const,
              labName: "Lab A",
            },
          ]
        : [],
      textReadings: [
        ...(!mixed
          ? [
              {
                reportId: "negative",
                valueText: "Negative",
                status: "optimal" as const,
                labName: "Lab A",
              },
            ]
          : []),
        { reportId: "positive", valueText: "Positive", status: "risk" as const, labName: "Lab B" },
      ],
    };
    await renderInApp(
      <RouterContextProvider router={router}>
        <YearReviewView
          review={{
            from,
            to,
            reportCount: 3,
            labCount: 2,
            score: { from: null, to: null },
            intro: null,
            conflicts: [{ markerKey: marker.markerKey, name: marker.name, days: [day] }],
            moved: [],
            stillAtRisk: [],
            measuredOnce: [{ ...marker, value: 2, date: from, status: "watch" }],
          }}
          profileId={selfProfile.id}
          writingIntro={false}
          introError={false}
          onWriteIntro={vi.fn()}
        />
      </RouterContextProvider>,
      { locale },
    );

    const t = messages[locale];
    const conflict = within(
      screen.getByText(t.trends.conflict, { selector: "li span" }).closest("li")!,
    );
    const result = conflict.getByRole("link", { name: /Positive/ });
    expect(result.getAttribute("href")).toBe("/reports/positive");
    expect(within(result).getByText(t.common.status.risk)).toBeTruthy();
    expect(within(result).getByText("Lab B")).toBeTruthy();
    expect(result.closest(".print\\:hidden")).toBeNull();
    expect(conflict.getByText(formatReviewDate(to))).toBeTruthy();
    expect(conflict.getByText(formatReviewDate(from))).toBeTruthy();
    expect(conflict.getByText(label)).toBeTruthy();
    expect(conflict.getByText("2")).toBeTruthy();
    expect(conflict.getByText(t.common.status.watch)).toBeTruthy();
    expect(
      screen.queryByRole("heading", { name: t.yearReview.once.titleOn(formatReviewDate(from)) }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: t.yearReview.page.writeIntro })).toBeNull();
  },
);
