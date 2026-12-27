/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ValueChart } from "./value-chart";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("the chart names each result's status and the shaded range", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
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
    screen.getByRole("img", { name: /Jan: 8.*Optimal.*Feb: 13.*Watch.*Optimal 5 to 10/ }),
  ).toBeTruthy();
});
