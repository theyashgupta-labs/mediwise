/** @vitest-environment jsdom */
import { screen, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { formatShortPlainDate } from "@/common/utils/date";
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

test.each(["unrelated", "current", "previous"] as const)(
  "the watch row shows evidence only for a %s conflict",
  async (position) => {
    const january10 = "2026-01-10";
    const january20 = "2026-01-20";
    const earlier = position === "previous";
    const date = earlier ? january10 : january20;
    const optimal = {
      reportId: "ecg",
      value: 72,
      unit: "bpm",
      status: "optimal",
      labName: "Lab A",
    };
    const risk = { ...optimal, value: 150, status: "risk", labName: "Lab B" };
    const conflict = { date, readings: [optimal, risk] };
    const item = {
      markerKey: "heart_rate",
      name: "Heart rate",
      date: position === "unrelated" ? january10 : january20,
      value: 150,
      unit: "bpm",
      precision: 0,
      status: "risk",
      previous: earlier ? { reportId: "ecg", value: 72, date: january10 } : null,
      direction: earlier ? "worsening" : "stable",
    };
    const day = {
      ...optimal,
      collectedAt: date,
      createdAt: `${date}T08:00:00Z`,
      conflict: { unit: "bpm", readings: [risk] },
    };
    const other = { ...risk, reportId: "stored" };
    const marker = {
      ...item,
      latestStatus: earlier ? "risk" : "optimal",
      conflicting: !earlier,
      points: earlier ? [day, other] : [other, day],
    };
    const evidence = { markerKey: item.markerKey, [position]: conflict };
    familyNetwork({
      "GET /trends": () => ({
        reportCount: 2,
        categories: [],
        markers: [marker],
        attention: [item],
        latestConflictKeys: position === "previous" ? undefined : [item.markerKey],
        attentionConflictKeys: position === "unrelated" ? undefined : [item.markerKey],
        attentionConflicts: position === "unrelated" ? undefined : [evidence],
      }),
    });
    await renderApp("/trends");

    const row = await screen.findByTestId("watch-row");
    const watch = within(screen.getByRole("region", { name: /Needs attention/ }));
    expect(row.getAttribute("href")).toBe("/trends/heart_rate");
    if (position === "unrelated") {
      expect(row.textContent).toContain(formatShortPlainDate(item.date));
      expect(watch.queryByText(/readings.*do not agree/i)).toBeNull();
      expect(watch.queryByRole("link", { name: /Lab B/ })).toBeNull();
      return;
    }

    const notice =
      position === "current"
        ? "Readings from this day do not agree"
        : "The earlier readings do not agree";
    const evidenceNotice = watch.getByText(notice);
    expect(evidenceNotice.closest("a")).toBeNull();
    expect(evidenceNotice.parentElement?.textContent).toContain(formatShortPlainDate(date));
    for (const lab of ["Lab A", "Lab B"]) {
      const link = watch.getByRole("link", { name: new RegExp(lab) });
      expect(link.getAttribute("href")).toBe("/reports/ecg");
      expect(row.contains(link)).toBe(false);
    }
    if (position === "previous") {
      expect(within(row).getByText(/Worsening, \+78 since/)).toBeTruthy();
    }
  },
);
