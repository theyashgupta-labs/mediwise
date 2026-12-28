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

const ranges = {
  labRange: { low: 4, high: 12 },
  calibratedRange: { low: 6, high: 10 },
};

test("the range bar draws both edges above both soft fills", () => {
  render(<RangeBar value={8} status="optimal" {...ranges} />);
  const bar = screen.getByRole("img");
  const fills = bar.querySelectorAll(
    'rect[class~="fill-muted-foreground/25"], rect[class~="fill-optimal/45"]',
  );
  expect(fills).toHaveLength(2);
  for (const colour of ["muted-foreground", "optimal"]) {
    const edge = bar.querySelector(`rect.fill-none.stroke-${colour}`);
    expect(edge).toBeTruthy();
    for (const fill of fills) {
      expect(edge?.compareDocumentPosition(fill)).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    }
  }
});

test("only the lab bound inside the calibrated band gets a separator between the edges", () => {
  render(
    <RangeBar
      value={120}
      status="optimal"
      labRange={{ low: 40, high: 80 }}
      calibratedRange={{ low: 60 }}
    />,
  );
  const bar = screen.getByRole("img");
  const lines = bar.querySelectorAll("line");
  expect(lines).toHaveLength(2);
  expect(lines[0]?.classList.contains("stroke-card")).toBe(true);
  expect(lines[0]?.getAttribute("stroke-width")).toBe("3");
  expect(lines[1]?.classList.contains("stroke-muted-foreground")).toBe(true);
  expect(lines[1]?.getAttribute("stroke-width") ?? "1").toBe("1");
  for (const line of lines) {
    expect(line.getAttribute("x1")).toBe("50%");
    expect(line.getAttribute("x2")).toBe("50%");
    expect(line.getAttribute("y1")).toBe("3");
    expect(line.getAttribute("y2")).toBe("11");
  }
  const lab = bar.querySelector("rect.fill-none.stroke-muted-foreground");
  const calibrated = bar.querySelector("rect.fill-none.stroke-optimal");
  expect(lab && lines[0]?.compareDocumentPosition(lab)).toBe(Node.DOCUMENT_POSITION_PRECEDING);
  expect(calibrated && lines[1]?.compareDocumentPosition(calibrated)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
});

test("the lab bounds need no separators when they surround the calibrated band", () => {
  render(<RangeBar value={8} status="optimal" {...ranges} />);
  expect(screen.getByRole("img").querySelectorAll("line")).toHaveLength(0);
});

test("the range bar outlines each legend swatch in its band colour", () => {
  const { container } = render(<RangeBar value={8} status="optimal" {...ranges} />);
  const lab = container.querySelector('dt [class~="bg-muted-foreground/25"]');
  const calibrated = container.querySelector('dt [class~="bg-optimal/45"]');
  expect(lab?.matches(".border.border-muted-foreground")).toBe(true);
  expect(calibrated?.matches(".border.border-optimal")).toBe(true);
});
