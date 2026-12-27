/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { fakeNetwork, problem, renderApp, resetApp } from "@/test/render-app";

vi.setConfig({ testTimeout: 15_000 });

afterEach(resetApp);

test("an ended share link has a page heading", async () => {
  fakeNetwork({ "GET /share/sample": () => problem(404) });
  await renderApp("/share/sample", { signedIn: false });
  expect(
    await screen.findByRole("heading", { level: 1, name: "This link has ended" }),
  ).toBeTruthy();
});

test("a failed shared report request has a page heading", async () => {
  fakeNetwork({ "GET /share/sample": () => problem(500) });
  await renderApp("/share/sample", { signedIn: false });
  expect(
    await screen.findByRole(
      "heading",
      { level: 1, name: "We could not load this report." },
      { timeout: 10_000 },
    ),
  ).toBeTruthy();
});
