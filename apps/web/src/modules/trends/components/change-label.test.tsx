import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ChangeLabel } from "./change-label";

function renderChange(absolute: number, precision = 2) {
  return renderToStaticMarkup(
    <ChangeLabel change={{ absolute, percent: null }} precision={precision} unit={null} />,
  );
}

test("a change that rounds to zero shows the flat arrow", () => {
  for (const absolute of [2.344 - 2.341, 2.341 - 2.344]) {
    const label = renderChange(absolute);
    expect(label).toContain("No change");
    expect(label).toContain("lucide-arrow-right");
  }
});

test("a visible rise keeps the up arrow", () => {
  const label = renderChange(0.003, 3);
  expect(label).toContain("+0.003");
  expect(label).toContain("lucide-arrow-up");
});

test("a visible fall keeps the down arrow", () => {
  const label = renderChange(-0.01, 0);
  expect(label).toContain("−0.01");
  expect(label).toContain("lucide-arrow-down");
});
