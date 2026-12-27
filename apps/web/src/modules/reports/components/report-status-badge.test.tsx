import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ReportStatusBadge } from "./report-status-badge";

test("a failed report badge uses the 10% destructive tint in dark mode", () => {
  const html = renderToStaticMarkup(<ReportStatusBadge status="failed" />);
  expect(html).toContain("dark:bg-destructive/10");
  expect(html).not.toContain("dark:bg-destructive/20");
});

test("a completed report badge has no dark destructive tint", () => {
  const html = renderToStaticMarkup(<ReportStatusBadge status="done" />);
  expect(html).not.toContain("dark:bg-destructive/10");
  expect(html).not.toContain("dark:bg-destructive/20");
});
