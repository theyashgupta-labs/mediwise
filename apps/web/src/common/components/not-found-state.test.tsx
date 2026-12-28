/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { familyNetwork, problem, renderApp, resetApp } from "@/test/render-app";

vi.setConfig({ testTimeout: 15_000 });

afterEach(resetApp);

test("the not found state titles the page when access changes after the route guard", async () => {
  familyNetwork({
    "GET /admin/failed-reports": () => [],
    "GET /admin/credits": () => problem(404),
  });
  await renderApp("/admin");
  expect(
    await screen.findByRole("heading", { level: 1, name: "We could not find this page" }),
  ).toBeTruthy();
});
