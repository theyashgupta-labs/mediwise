/** @vitest-environment jsdom */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { renderWithRouter, resetApp } from "@/test/render-app";
import type { EpisodeDetail } from "../types";
import { EpisodeView } from "./episode-view";

afterEach(resetApp);

const dates = ["2025-02-03", "2025-02-10", "2025-02-24", "2025-03-03", "2025-03-17"];
const tsh = [
  { value: 4.6, status: "risk" },
  { value: 3.9, status: "watch" },
  { value: 2.4, status: "optimal" },
] as const;

const episode: EpisodeDetail = {
  id: "e1",
  profileId: "p1",
  name: "Thyroid tests",
  startedOn: "2025-02-03",
  endedOn: null,
  note: "Made-up private reason",
  from: "2025-02-03",
  to: "2025-03-17",
  timeline: dates.map((date, index) => ({
    reportId: `r${index}`,
    date,
    labName: index === 1 ? null : "Made-up Diagnostics",
    title: index === 1 ? "10 Feb 2025 · ultrasound" : null,
    markerCount: index === 1 ? 0 : 4,
    flaggedCount: index === 1 ? 0 : 2,
    studies: index === 1 ? [{ kind: "ultrasound", bodyRegion: "Pelvis" }] : [],
  })),
  repeated: [
    {
      markerKey: "tsh",
      name: "Thyroid stimulating hormone",
      unit: "µIU/mL",
      precision: 2,
      points: tsh.map((point, index) => ({ reportId: `r${index}`, date: dates[index]!, ...point })),
      direction: "improving",
    },
  ],
  studies: [
    {
      studyId: "s1",
      reportId: "r1",
      date: "2025-02-10",
      kind: "ultrasound",
      bodyRegion: "Pelvis",
      impression: "A 34 mm simple cyst in the left ovary.",
    },
  ],
  outstanding: {
    markers: [
      {
        markerKey: "hba1c",
        name: "HbA1c",
        unit: "%",
        precision: 1,
        reportId: "r3",
        date: "2025-03-03",
        value: 5.6,
        valueText: null,
        status: "watch",
      },
    ],
    studies: [],
  },
  summary: ["This episode has 5 reports over 42 days.", "1 marker has more than one value."],
};

test("the page shows the summary, every report in date order, and one row per repeated marker with its values and direction", () => {
  renderWithRouter(<EpisodeView episode={episode} />);
  expect(screen.getByTestId("episode-summary").textContent).toBe(episode.summary.join(" "));
  const timeline = within(screen.getByTestId("episode-timeline"));
  const rows = timeline.getAllByRole("listitem");
  expect(rows.map((row) => within(row).getByText(/^\d+ (Feb|Mar) 2025$/).textContent)).toEqual([
    "3 Feb 2025",
    "10 Feb 2025",
    "24 Feb 2025",
    "3 Mar 2025",
    "17 Mar 2025",
  ]);
  expect(rows.map((row) => within(row).getByRole("link").getAttribute("href"))).toEqual([
    "/reports/r0",
    "/reports/r1",
    "/reports/r2",
    "/reports/r3",
    "/reports/r4",
  ]);
  expect(timeline.getAllByText("4 markers, 2 with watch or risk status")).toHaveLength(4);
  expect(timeline.getByText("Ultrasound, Pelvis")).toBeTruthy();
  const scan = timeline.getByRole("link", { name: "10 Feb 2025 · ultrasound" });
  expect(scan.getAttribute("href")).toBe("/reports/r1");
  expect(document.body.textContent).not.toContain("Made-up Diagnostics");
  expect(document.body.textContent).toContain("4.6 → 3.9 → 2.4 µIU/mL");
  expect(document.body.textContent).not.toContain("Since the episode started");
  expect(screen.getAllByText("Thyroid stimulating hormone")).toHaveLength(1);
  expect(document.body.textContent).toContain("Improving");
  expect(document.body.textContent).toContain("A 34 mm simple cyst in the left ovary.");
});

test("a marker with one value and watch status is listed as measured once", () => {
  renderWithRouter(<EpisodeView episode={episode} />);
  expect(screen.getByText("Measured once")).toBeTruthy();
  const once = within(screen.getByTestId("episode-outstanding"));
  expect(once.getByRole("link", { name: "HbA1c" }).getAttribute("href")).toBe("/trends/hba1c");
  expect(once.getByText("5.6 %")).toBeTruthy();
});

test("the repeated markers show the first 3 rows and a Show all button for the rest", () => {
  const many = Array.from({ length: 8 }, (_, index) => ({
    ...episode.repeated[0]!,
    markerKey: `m${index}`,
    name: `Made-up marker ${index}`,
  }));
  renderWithRouter(<EpisodeView episode={{ ...episode, repeated: many }} />);
  const repeated = within(screen.getByTestId("episode-repeated"));
  const rows = repeated.getAllByRole("listitem");
  expect(rows).toHaveLength(3);
  rows.forEach((row, index) => {
    const link = within(row).getByRole("link", { name: `Made-up marker ${index}` });
    expect(link.getAttribute("href")).toBe(`/trends/m${index}`);
  });
  expect(screen.queryByText("Made-up marker 3")).toBeNull();
  expect(repeated.getByRole("button", { name: "Show all 8" })).toBeTruthy();
});

test("an episode with no reports says how to add one", () => {
  const html = renderWithRouter(
    <EpisodeView
      episode={{
        ...episode,
        from: null,
        to: null,
        timeline: [],
        repeated: [],
        studies: [],
        outstanding: { markers: [], studies: [] },
      }}
    />,
  ).container.innerHTML;
  expect(html).toContain("This episode has no reports.");
  expect(html).toContain("No marker has two values in this episode.");
});

test("each repeated marker row shows its starting status as text before the latest status badge", () => {
  renderWithRouter(<EpisodeView episode={episode} />);
  const row = within(screen.getByTestId("episode-repeated")).getByRole("listitem");
  const link = within(row).getByRole("link", { name: "Thyroid stimulating hormone" });
  expect(link.getAttribute("href")).toBe("/trends/tsh");
  expect(row.textContent).toMatch(/4\.6 → 3\.9.*Risk to.*Optimal/);
});

test("a repeated marker whose status did not change shows the status once", () => {
  const steady = {
    ...episode.repeated[0]!,
    points: tsh.map((point, index) => ({
      reportId: `r${index}`,
      date: dates[index]!,
      value: point.value,
      status: "optimal" as const,
    })),
  };
  renderWithRouter(<EpisodeView episode={{ ...episode, repeated: [steady] }} />);
  const row = within(screen.getByTestId("episode-repeated")).getByRole("listitem");
  const link = within(row).getByRole("link", { name: "Thyroid stimulating hormone" });
  expect(link.getAttribute("href")).toBe("/trends/tsh");
  expect(row.textContent).not.toContain("Optimal to");
  expect(row.textContent?.match(/Optimal/g)).toHaveLength(1);
});

test("measured once shows the first 3 results and a Show all button for the rest", async () => {
  const markers = Array.from({ length: 5 }, (_, index) => ({
    ...episode.outstanding.markers[0]!,
    markerKey: `once${index}`,
    name: `Made-up result ${index}`,
  }));
  renderWithRouter(<EpisodeView episode={{ ...episode, outstanding: { markers, studies: [] } }} />);
  const once = within(screen.getByTestId("episode-outstanding"));
  const links = () =>
    once.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")]);
  const expected = markers.map(({ name, markerKey }) => [name, `/trends/${markerKey}`]);
  expect(links()).toEqual(expected.slice(0, 3));
  await userEvent.click(once.getByRole("button", { name: "Show all 5" }));
  expect(links()).toEqual(expected);
});
