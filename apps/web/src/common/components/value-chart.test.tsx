/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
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

test("the trend chart names the bounds and unit of the shaded range", () => {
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
  expect(screen.getByText("Optimal range for your profile")).toBeTruthy();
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
