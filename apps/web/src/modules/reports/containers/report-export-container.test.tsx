/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { familyNetwork, problem, renderApp, resetApp, selfProfile } from "@/test/render-app";

vi.mock("../components/report-export", () => ({
  ReportExport: ({ actions }: { actions: ReactNode }) => actions,
}));

afterEach(resetApp);

test("the standalone export opens the share tooltip on hover", async () => {
  familyNetwork({
    "GET /reports/r1": () => ({ status: "done", profileId: selfProfile.id }),
    "GET /compare/earlier": () => [],
  });
  await renderApp("/reports/r1/export");
  const trigger = await screen.findByTestId("report-share");
  await userEvent.hover(trigger);
  expect(await screen.findByRole("tooltip")).toBeTruthy();
  expect(trigger.getAttribute("data-state")).toBe("delayed-open");
});

test("an unavailable export has a page heading", async () => {
  familyNetwork({ "GET /reports/r1": () => ({ status: "failed", profileId: selfProfile.id }) });
  await renderApp("/reports/r1/export");
  expect(
    await screen.findByRole("heading", { level: 1, name: "This report is not ready" }),
  ).toBeTruthy();
});

test.each([
  ["GET /reports/r1", "We could not load this report."],
  ["GET /profiles", "We could not load the profile."],
  ["GET /compare/earlier", "We could not load the previous values."],
])("a failed %s request gives the export a page heading", async (request, name) => {
  familyNetwork({
    "GET /reports/r1": () => ({ status: "done", profileId: selfProfile.id }),
    "GET /compare/earlier": () => [],
    [request]: () => problem(500),
  });
  await renderApp("/reports/r1/export");
  expect(await screen.findByRole("heading", { level: 1, name })).toBeTruthy();
});
