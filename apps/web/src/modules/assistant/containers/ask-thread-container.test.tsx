/** @vitest-environment jsdom */
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
import {
  familyNetwork,
  me,
  problem,
  renderApp,
  renderInApp,
  resetApp,
  selfProfile,
} from "@/test/render-app";
import { AskThreadContainer } from "./ask-thread-container";

vi.setConfig({ testTimeout: 15_000 });
afterEach(resetApp);

test.each(["page", "panel"] as const)(
  "a failed account request uses a heading only on the page (%s)",
  async (variant) => {
    familyNetwork({ "GET /me": () => problem(500) });
    await renderInApp(<AskThreadContainer variant={variant} onProfileSwitch={() => {}} />);
    const message = await screen.findByText(messages.en.assistant.loadError);
    expect(message.tagName).toBe(variant === "page" ? "H1" : "P");
  },
);

const enabled = () => ({ ...me, assistant: { ...me.assistant, enabled: true }, questionsLeft: 3 });
const path = `/profiles/${selfProfile.id}/questions`;

test("Ask offers retry when the active profile cannot load", async () => {
  familyNetwork({ "GET /me": enabled, "GET /profiles": () => problem(500) });
  await renderApp("/ask");
  expect(await screen.findByText(messages.en.profiles.page.loadError)).toBeTruthy();
  expect(screen.getByRole("button", { name: messages.en.common.retry })).toBeTruthy();
});

test("a failed flag leaves the action available and shows the failure", async () => {
  familyNetwork({
    "GET /me": enabled,
    [`GET ${path}`]: () => [{ id: "q1", question: "Which report?", sentences: [], flagged: false }],
    "POST /questions/q1/flag": () => problem(500),
  });
  await renderApp("/ask");
  const flag = await screen.findByTestId("assistant-wrong");
  await userEvent.click(flag);
  expect(await screen.findByText(messages.en.common.requestFailed)).toBeTruthy();
  await waitFor(() => expect(flag.hasAttribute("disabled")).toBe(false));
});

test("a chat history error does not hide a failed send", async () => {
  familyNetwork({
    "GET /me": enabled,
    [`GET ${path}`]: () => problem(500),
    [`POST ${path}`]: () => problem(429, "Please wait before you ask another question."),
  });
  await renderApp("/ask");
  await screen.findByText(messages.en.assistant.loadError);
  await userEvent.type(screen.getByTestId("assistant-input"), "Which report?{Enter}");
  expect(await screen.findByText("Please wait before you ask another question.")).toBeTruthy();
});

test("a typed question is hidden while the active profile is unknown", async () => {
  familyNetwork({ "GET /me": enabled, [`GET ${path}`]: () => [] });
  await renderApp("/ask");
  await screen.findByRole("heading", { name: messages.en.assistant.titleFor(selfProfile.name) });
  await userEvent.type(screen.getByTestId("assistant-input"), "Sample question");
  act(() => {
    queryClient.setQueryData(["profiles"], []);
  });
  await screen.findByText(messages.en.profiles.page.loadError);
  expect(screen.getByTestId("assistant-input")).toHaveProperty("value", "");
});
