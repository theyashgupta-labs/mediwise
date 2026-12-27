/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { fakeNetwork, problem, renderApp, resetApp } from "@/test/render-app";

afterEach(resetApp);

test("an ended share link has a page heading", async () => {
  fakeNetwork({ "GET /share/sample": () => problem(404) });
  await renderApp("/share/sample", { signedIn: false });
  expect(
    await screen.findByRole("heading", { level: 1, name: "This link has ended" }),
  ).toBeTruthy();
});
