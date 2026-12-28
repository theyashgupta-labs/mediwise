/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ValueChart } from "./value-chart";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

test.each([
  { low: 5, high: 10, bounds: [0, 1] },
  { low: null, high: 10, bounds: [1] },
  { low: 5, high: null, bounds: [0] },
])("the chart outlines only real bounds from $low to $high", async ({ low, high, bounds }) => {
  vi.stubGlobal("ResizeObserver", undefined);
  render(
    <ValueChart
      points={[
        { key: "a", day: "2025-01-01", date: "Jan", value: 5, status: "optimal" },
        { key: "b", day: "2025-02-01", date: "Feb", value: 10, status: "optimal" },
      ]}
      band={{ low, high }}
      bandLabel="Optimal range"
      precision={0}
      today={new Date("2025-02-02")}
    />,
  );
  const chart = screen.getByTestId("value-chart");
  const points = await screen.findAllByTestId("chart-point");
  const lines = [...chart.querySelectorAll('line[stroke="var(--optimal)"]')];
  expect(chart.querySelector('[fill="var(--optimal)"][fill-opacity="0.12"]')).toBeTruthy();
  expect(points).toHaveLength(2);
  expect(lines).toHaveLength(bounds.length);
  for (const index of bounds) {
    const y = points[index]?.getAttribute("cy");
    const edge = lines.find((line) => line.getAttribute("y1") === y);
    expect(edge?.getAttribute("y2")).toBe(y);
  }
});

test("the chart names the bounds and unit and outlines the range swatch", () => {
  render(
    <ValueChart
      points={[
        { key: "a", day: "2025-01-01", date: "Jan", value: 8, status: "optimal" },
        { key: "b", day: "2025-02-01", date: "Feb", value: 13, status: "watch" },
      ]}
      band={{ low: 5, high: 10 }}
      bandLabel="Optimal range for your profile"
      unit="mg/L"
      precision={0}
      today={new Date("2025-02-02")}
    />,
  );
  expect(
    screen.getByRole("img", { name: /Optimal range for your profile 5 to 10 mg\/L$/ }),
  ).toBeTruthy();
  const legend = screen.getByText("Optimal range for your profile");
  expect(legend.querySelector('[class~="bg-optimal/15"].border.border-optimal')).toBeTruthy();
});

test("the chart names each result's status and the shaded range", () => {
  render(
    <ValueChart
      points={[
        { key: "a", day: "2025-01-01", date: "Jan", value: 8, status: "optimal" },
        { key: "b", day: "2025-02-01", date: "Feb", value: 13, status: "watch" },
      ]}
      band={{ low: 5, high: 10 }}
      bandLabel="Optimal 5 to 10"
      precision={0}
      today={new Date("2025-02-02")}
    />,
  );
  expect(
    screen.getByRole("img", { name: /Jan: 8.*Optimal.*Feb: 13.*Watch.*Optimal 5 to 10$/ }),
  ).toBeTruthy();
});

test("the pressed range limits which result names its report", async () => {
  render(
    <ValueChart
      points={[
        { key: "a", day: "2024-01-01", date: "Jan", value: 8, status: "optimal", current: true },
        { key: "b", day: "2025-02-01", date: "Feb", value: 13, status: "watch" },
        { key: "c", day: "2025-03-01", date: "Mar", value: 12, status: "watch" },
        { key: "d", day: "2025-04-01", date: "Apr", value: 9, status: "optimal" },
      ]}
      currentLabel="Winter panel"
      band={null}
      bandLabel=""
      precision={0}
      today={new Date("2025-04-02")}
    />,
  );
  expect(screen.getByRole("button", { name: "Last 90 days", pressed: true })).toBeTruthy();
  expect(screen.getByRole("img").getAttribute("aria-label")).toBe(
    "Feb: 13 (Watch), Mar: 12 (Watch), Apr: 9 (Optimal)",
  );
  await userEvent.click(screen.getByRole("button", { name: "All reports", pressed: false }));
  expect(screen.getByRole("button", { name: "Last 90 days", pressed: false })).toBeTruthy();
  expect(screen.getByRole("button", { name: "All reports", pressed: true })).toBeTruthy();
  expect(screen.getByRole("img").getAttribute("aria-label")).toBe(
    "Jan: 8 (Optimal) (Winter panel), Feb: 13 (Watch), Mar: 12 (Watch), Apr: 9 (Optimal)",
  );
});
