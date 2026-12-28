/** @vitest-environment jsdom */
import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test } from "vitest";
import { messages } from "@/test/messages";
import {
  fakeNetwork,
  me,
  memberProfile,
  renderApp,
  resetApp,
  selfProfile,
  switchProfile,
} from "@/test/render-app";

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

test("the full-page link keeps a typed question out of another profile", async () => {
  const t = messages.en.assistant;
  fakeNetwork({
    "GET /me": () => ({ ...me, questionsLeft: 5, assistant: { ...me.assistant, enabled: true } }),
    "GET /profiles": () => [selfProfile, memberProfile],
    "GET /reports": () => ({ items: [], nextCursor: null }),
    [`GET /profiles/${selfProfile.id}/questions`]: () => [],
    [`GET /profiles/${memberProfile.id}/questions`]: () => [],
  });
  await renderApp("/reports");
  await userEvent.click(await screen.findByTestId("ask-launcher"));
  await screen.findByText(t.titleFor(selfProfile.name));
  await userEvent.type(screen.getByTestId("assistant-input"), "Panel question");
  const link = screen.getByRole("link", { name: t.widget.fullPage });
  localStorage.setItem("activeProfileId", memberProfile.id);
  fireEvent.click(link);
  await screen.findByRole("heading", { name: t.titleFor(memberProfile.name) });
  expect(screen.getByTestId("assistant-input")).toHaveProperty("value", "");
  await switchProfile(/Asha Rao/);
  expect(screen.getByTestId("assistant-input")).toHaveProperty("value", "");
}, 15_000);
