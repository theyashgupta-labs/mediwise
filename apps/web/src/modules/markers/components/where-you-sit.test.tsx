/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { WhereYouSit } from "./where-you-sit";

afterEach(cleanup);

const props = {
  value: 8,
  precision: 0,
  status: "optimal",
  optimal: { low: 6, high: 10 },
  watch: { low: 4, high: 12 },
  lab: null,
  calibrated: true,
} as const;

const statuses = [
  ["optimal", 70, 1],
  ["watch", 40, 2],
  ["risk", 55, 2],
] as const;

test("each status segment keeps its soft fill and clips its edge to its own width", () => {
  render(<WhereYouSit {...props} />);
  const bar = screen.getByRole("img");
  for (const [kind, opacity, count] of statuses) {
    const fills = bar.querySelectorAll(`rect[class~="fill-${kind}/${opacity}"]`);
    const edges = bar.querySelectorAll(`svg[x][width] rect.fill-none.stroke-${kind}`);
    expect(fills).toHaveLength(count);
    expect(edges).toHaveLength(count);
  }
});

test("only the optimal segment gets an edge when the outer segments have no status", () => {
  render(<WhereYouSit {...props} watch={null} />);
  const edges = screen.getByRole("img").querySelectorAll("rect.fill-none");
  expect(edges).toHaveLength(1);
  expect(edges[0]?.classList.contains("stroke-optimal")).toBe(true);
});

test("each legend swatch has a border in its status colour", () => {
  const { container } = render(<WhereYouSit {...props} />);
  for (const [kind, opacity] of statuses) {
    const swatch = container.querySelector(`dt [class~="bg-${kind}/${opacity}"]`);
    expect(swatch?.matches(`.border.border-${kind}`)).toBe(true);
  }
});
