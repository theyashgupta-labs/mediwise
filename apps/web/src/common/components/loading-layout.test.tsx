import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { LoadingState as StartupLoading } from "./loading-layout";
import { LoadingState } from "./loading-state";

test("startup displays the same page skeleton and loading label as a page request", () => {
  const startup = renderToStaticMarkup(<StartupLoading variant="page" />);
  expect(startup).toContain('role="status"');
  expect(startup).toContain("Loading");
  expect(startup).toContain('data-slot="skeleton"');
  expect(startup).toBe(renderToStaticMarkup(<LoadingState variant="page" />));
});

test("startup shows a status and skeleton without text while the locale loads", () => {
  const startup = renderToStaticMarkup(<StartupLoading variant="page" omitLabel />);
  expect(startup).toContain('role="status"');
  expect(startup).toContain('data-slot="skeleton"');
  expect(startup.replace(/<[^>]+>/g, "")).toBe("");
});
