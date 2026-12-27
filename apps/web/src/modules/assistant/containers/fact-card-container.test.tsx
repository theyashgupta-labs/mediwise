/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { messages } from "@/config/messages";
import { fakeNetwork, problem, renderInApp, resetApp } from "@/test/render-app";
import { FactCardContainer } from "./fact-card-container";

afterEach(resetApp);

test("a fact offers retry on failure and shows missing only after a 404", async () => {
  let status = 500;
  fakeNetwork({ "GET /reports/r1/markers/tsh": () => problem(status) });
  await renderInApp(<FactCardContainer target={{ reportId: "r1", markerKey: "tsh" }} />);
  expect(await screen.findByText(messages.en.markers.page.loadError)).toBeTruthy();
  status = 404;
  await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
  expect(await screen.findByText(messages.en.assistant.fact.missing)).toBeTruthy();
});
