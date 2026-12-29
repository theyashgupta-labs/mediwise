import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ReportStatusBadge } from "./report-status-badge";

function badgeClasses(status: "failed" | "done") {
  const html = renderToStaticMarkup(<ReportStatusBadge status={status} />);
  const classes = html.match(/\bclass="([^"]*)"/)?.[1];
  if (!classes) throw new Error("The report badge has no class attribute");
  return classes.split(/\s+/);
}

test("a failed report badge uses an 8% light tint and a 10% dark tint", () => {
  const classes = badgeClasses("failed");
  expect(classes).toContain("bg-destructive/8");
  expect(classes).toContain("dark:bg-destructive/10");
  expect(classes).not.toContain("bg-destructive/10");
  expect(classes).not.toContain("dark:bg-destructive/20");
});

test("a completed report badge has no destructive tint in either theme", () => {
  const classes = badgeClasses("done");
  expect(classes).not.toContain("bg-destructive/8");
  expect(classes).not.toContain("dark:bg-destructive/10");
  expect(classes).not.toContain("bg-destructive/10");
  expect(classes).not.toContain("dark:bg-destructive/20");
});
