/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { RangeBar } from "./range-bar";

afterEach(cleanup);

test("the range bar names the value and status even without a legend", () => {
  const view = render(<RangeBar value={8} unit="mg/L" status="optimal" legend={false} />);
  expect(screen.getByRole("img", { name: "Value 8 mg/L, Optimal." })).toBeTruthy();
  view.rerender(<RangeBar value={13} unit="mg/L" status="watch" legend={false} />);
  expect(screen.getByRole("img", { name: "Value 13 mg/L, Watch." })).toBeTruthy();
});
