/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { NextSteps } from "./next-steps";

test("the next steps heading names the tab list", () => {
  const tab = { value: "a", label: "Tasks", count: 1, source: "", note: "", body: null };
  const view = render(<NextSteps tabs={[tab]} vertical={false} />);
  try {
    expect(screen.getByRole("tablist", { name: "Next steps" })).toBeTruthy();
    expect(screen.getByRole("tab").classList).toContain("focus-visible:ring-ring");
  } finally {
    view.unmount();
  }
});
