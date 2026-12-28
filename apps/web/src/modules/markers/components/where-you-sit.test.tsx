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

test("the vertical edges stay visible on both sides of each cut", () => {
  render(<WhereYouSit {...props} />);
  const bar = screen.getByRole("img");
  const segments = bar.querySelectorAll("svg[x][width]");
  expect(segments).toHaveLength(5);
  segments.forEach((segment, index) => {
    const left = segment.querySelectorAll("line:not([x1]):not([x2])");
    const right = segment.querySelectorAll('line[x1="100%"][x2="100%"]');
    expect(left).toHaveLength(index === 0 ? 0 : 1);
    expect(right).toHaveLength(index === segments.length - 1 ? 0 : 1);
  });
  const counts = { optimal: 2, watch: 4, risk: 2 };
  for (const [kind, count] of Object.entries(counts)) {
    const lines = bar.querySelectorAll(`svg[x][width] line.stroke-${kind}`);
    expect(lines).toHaveLength(count);
    for (const line of lines) {
      expect(line.getAttribute("stroke-width")).toBe("4");
    }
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

test("an unread range does not imply that no range applies to the profile", () => {
  const missing = { ...props, optimal: null, watch: null, calibrated: false };
  const { rerender } = render(<WhereYouSit {...missing} />);
  const message = "No range applies to your profile.";
  expect(screen.getByText(message)).toBeTruthy();
  rerender(<WhereYouSit {...missing} unreadLabRange />);
  expect(screen.queryByText(message)).toBeNull();
});
