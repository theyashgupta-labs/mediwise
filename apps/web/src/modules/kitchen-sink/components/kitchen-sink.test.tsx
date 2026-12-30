/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { renderInApp, resetApp } from "@/test/render-app";
import { KitchenSink } from "./kitchen-sink";

vi.setConfig({ testTimeout: 15_000 });

afterEach(resetApp);

test("both themes name the tab list and nest the sample headings", async () => {
  await renderInApp(
    <TooltipProvider>
      <KitchenSink />
    </TooltipProvider>,
  );
  expect(
    screen.getAllByRole("tablist", { name: "Tabs, Progress, Separator and Skeleton" }),
  ).toHaveLength(2);
  for (const tab of screen.getAllByRole("tab")) {
    expect(tab.classList).toContain("focus-visible:ring-ring");
  }
  expect(screen.getByRole("heading", { level: 1, name: "Kitchen sink" })).toBeTruthy();
  for (const name of ["Blood panel", "Reports", "Sunrise Diagnostics", "No reports yet"]) {
    expect(screen.getAllByRole("heading", { level: 4, name })).toHaveLength(2);
  }
});
