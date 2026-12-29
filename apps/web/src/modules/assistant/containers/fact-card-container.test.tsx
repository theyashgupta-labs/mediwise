/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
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

async function openFactCard() {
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
  let status = 0;
  familyNetwork({
    "GET /me": () => ({ ...me, assistant: { ...me.assistant, enabled: true } }),
    [`GET /profiles/${selfProfile.id}/questions`]: () => [question],
    "GET /reports/r1/markers/tsh": () => (status ? problem(status) : detail),
  });
  await renderApp("/ask");
  await userEvent.click(await screen.findByTestId("assistant-chip"));
  expect(within(await screen.findByTestId("assistant-fact")).getByText("3")).toBeTruthy();
  const queryKey = ["markers", "r1", "tsh"];
  return async (nextStatus: number) => {
    status = nextStatus;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey, exact: true });
      await new Promise((resolve) => setTimeout(resolve));
    });
    await waitFor(() =>
      expect(queryClient.getQueryState(queryKey)).toMatchObject({
        error: { status: nextStatus },
        fetchStatus: "idle",
      }),
    );
  };
}

test("a 500 refresh keeps the marker value in the open fact card", async () => {
  const refresh = await openFactCard();
  await refresh(500);
  expect(within(screen.getByTestId("assistant-fact")).getByText("3")).toBeTruthy();
  expect(screen.queryByText(messages.en.markers.page.loadError)).toBeNull();
});

test("a fact card hides the marker after a 403 and keeps it hidden after a 500", async () => {
  const refresh = await openFactCard();
  for (const status of [403, 500]) {
    await refresh(status);
    expect(await screen.findByText(messages.en.markers.page.loadError)).toBeTruthy();
    expect(screen.queryByTestId("assistant-fact")).toBeNull();
  }
});
