/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/test/messages";
import { renderInApp, resetApp } from "@/test/render-app";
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
