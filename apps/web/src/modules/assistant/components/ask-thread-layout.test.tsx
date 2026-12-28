/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test } from "vitest";
import { messages } from "@/test/messages";
import { fakeNetwork, me, renderApp, resetApp, selfProfile } from "@/test/render-app";

afterEach(resetApp);

beforeEach(() => {
  fakeNetwork({
    "GET /me": () => ({ ...me, questionsLeft: 5, assistant: { ...me.assistant, enabled: true } }),
    "GET /profiles": () => [selfProfile],
    [`GET /profiles/${selfProfile.id}/questions`]: () => [],
  });
});

test("the Ask page composer has a solid frame", async () => {
  await renderApp("/ask");
  const input = await screen.findByTestId("assistant-input");
  const frame = input.closest(".sticky");
  expect(frame?.hasAttribute("data-glass")).toBe(false);
  expect(frame?.hasAttribute("data-card")).toBe(true);
  expect(frame?.classList).toContain("bg-card");
}, 15000);

test("editing the page draft keeps the input and thread mounted", async () => {
  await renderApp("/ask");
  const t = messages.en.assistant;
  const input = await screen.findByRole("textbox", { name: t.inputLabel });
  const thread = await screen.findByRole("log");
  await userEvent.type(input, "My draft");
  expect(screen.getByRole("textbox", { name: t.inputLabel })).toBe(input);
  expect(screen.getByDisplayValue("My draft")).toBe(input);
  expect(screen.getByRole("log")).toBe(thread);
  expect(screen.getByText(t.left(5))).toBeTruthy();
}, 15000);
