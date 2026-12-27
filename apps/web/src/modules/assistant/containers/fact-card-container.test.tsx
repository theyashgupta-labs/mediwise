/** @vitest-environment jsdom */
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { queryClient } from "@/config/query-client";
import { messages } from "@/config/messages";
import {
  fakeNetwork,
  familyNetwork,
  me,
  problem,
  renderApp,
  renderInApp,
  resetApp,
  selfProfile,
} from "@/test/render-app";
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

test("a failed refresh keeps the marker value in the open fact card", async () => {
  const cite = { kind: "value", reportId: "r1", target: "tsh", label: "TSH" };
  const question = {
    id: "q1",
    question: "What was my TSH?",
    sentences: [{ text: "Here is the result.", cites: [cite] }],
  };
  const detail = {
    report: { id: "r1", labName: "Example Lab", collectedAt: "2026-01-01" },
    marker: {
      markerKey: "tsh",
      name: "TSH",
      value: 3,
      precision: 0,
      unit: "mIU/L",
      status: "optimal",
      labRange: null,
      calibratedRange: null,
    },
  };
  let failed = false;
  familyNetwork({
    "GET /me": () => ({ ...me, assistant: { ...me.assistant, enabled: true } }),
    [`GET /profiles/${selfProfile.id}/questions`]: () => [question],
    "GET /reports/r1/markers/tsh": () => (failed ? problem(500) : detail),
  });
  await renderApp("/ask");
  await userEvent.click(await screen.findByTestId("assistant-chip"));
  expect(within(await screen.findByTestId("assistant-fact")).getByText("3")).toBeTruthy();
  failed = true;
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ["markers"] });
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(within(screen.getByTestId("assistant-fact")).getByText("3")).toBeTruthy();
});
