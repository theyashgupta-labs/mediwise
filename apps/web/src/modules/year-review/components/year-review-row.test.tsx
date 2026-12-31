/** @vitest-environment jsdom */
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { messages } from "@/test/messages";
import { memberProfile, renderInApp, resetApp } from "@/test/render-app";
import type { YearReview } from "../types";
import { YearReviewRow } from "./year-review-row";

afterEach(resetApp);

test("the row links to the selected profile and omits zero counts", async () => {
  const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  const from = "2025-04-01";
  const to = "2026-04-01";
  const review: YearReview = {
    from,
    to,
    reportCount: 2,
    labCount: 1,
    score: { from: null, to: null },
    intro: null,
    moved: [],
    measuredOnce: [],
    stillAtRisk: [
      {
        markerKey: "sample",
        name: "Sample",
        precision: 1,
        unit: null,
        from: { date: from, value: 12, status: "risk" },
        to: { date: to, value: 11, status: "risk" },
      },
    ],
  };
  await renderInApp(
    <RouterContextProvider router={router}>
      <YearReviewRow review={review} profileId={memberProfile.id} />
    </RouterContextProvider>,
  );
  const link = screen.getByRole("link");
  const t = messages.en.yearReview;
  expect(link.getAttribute("href")).toBe(`/year-review?profileId=${memberProfile.id}`);
  expect(link.textContent).toContain(t.card.stillAtRisk(1));
  expect(link.textContent).not.toContain(t.card.moved(0));
});

test.each(["en", "hi"] as const)(
  "the %s review row flags a conflict without counting the disputed improvement",
  async (locale) => {
    const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
    const from = "2025-04-01";
    const to = "2026-04-01";
    const marker = { markerKey: "heart_rate", name: "Heart rate", unit: "bpm", precision: 0 };
    await renderInApp(
      <RouterContextProvider router={router}>
        <YearReviewRow
          profileId={memberProfile.id}
          review={{
            from,
            to,
            reportCount: 3,
            labCount: 1,
            score: { from: null, to: null },
            intro: null,
            stillAtRisk: [],
            measuredOnce: [],
            moved: [
              {
                ...marker,
                direction: "improved",
                from: { date: from, value: 105, status: "watch" },
                to: { date: to, value: 72, status: "optimal" },
              },
            ],
            conflicts: [
              {
                markerKey: marker.markerKey,
                name: marker.name,
                days: [
                  {
                    date: to,
                    readings: [
                      { reportId: "a", value: 72, unit: "bpm", status: "optimal", labName: null },
                      { reportId: "b", value: 105, unit: "bpm", status: "watch", labName: null },
                    ],
                  },
                ],
              },
            ],
          }}
        />
      </RouterContextProvider>,
      { locale },
    );
    const summary = screen.getByRole("link").textContent;
    expect(summary).toContain(messages[locale].trends.conflict);
    expect(summary).not.toContain(messages[locale].yearReview.card.moved(1));
  },
);
