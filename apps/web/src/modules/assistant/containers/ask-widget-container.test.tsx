/** @vitest-environment jsdom */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { messages } from "@/test/messages";
import { queryClient } from "@/config/query-client";
import {
  fakeNetwork,
  me,
  memberProfile,
  never,
  renderApp,
  resetApp,
  selfProfile,
  switchProfile,
} from "@/test/render-app";
import type { Question } from "../types";

/** Each test renders the whole app, and the first one loads its route, which can pass 5 s on a loaded 8 GB Mac. */
vi.setConfig({ testTimeout: 15_000 });

const t = messages.en.assistant;
const meOn = {
  ...me,
  questionsLeft: 12,
  assistant: { enabled: true, outOfQuestions: null, reviewRequired: false, consented: false },
};
const reply: Question = {
  id: "9",
  question: "What was my LDL?",
  focusReportId: null,
  createdAt: "2026-10-13T10:00:00.000Z",
  refusalKind: null,
  sentences: [{ text: "Your LDL was 128 mg/dL on 4 Aug 2026.", cites: [] }],
  copy: null,
  flagged: false,
};

function network(extra: Parameters<typeof fakeNetwork>[0] = {}) {
  return fakeNetwork({
    "GET /me": () => meOn,
    "GET /profiles": () => [selfProfile],
    "GET /dashboard": never,
    "GET /dashboard/family": never,
    [`GET /profiles/${selfProfile.id}/questions`]: () => [],
    ...extra,
  });
}

const mascotIn = (element: HTMLElement) => element.querySelector("svg[data-state]");

afterEach(resetApp);

test("after idle time the first tap shows the input immediately without a loading state", async () => {
  let idle: (() => void) | undefined;
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    idle = callback;
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", vi.fn());
  network();
  await renderApp("/");
  const launcher = await screen.findByRole("button", { name: t.widget.open });
  queryClient.setQueryData(["profiles"], [selfProfile]);
  queryClient.setQueryData(["assistant", selfProfile.id], []);
  idle?.();
  await vi.dynamicImportSettled();

  fireEvent.click(launcher);
  const panel = within(screen.getByRole("dialog"));
  expect(panel.getByRole("textbox", { name: t.inputLabel })).toBeTruthy();
  expect(panel.queryByRole("status")).toBeNull();
});

test("with no questions left the preloaded dialog takes focus and closes on one Escape", async () => {
  let idle: (() => void) | undefined;
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    idle = callback;
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", vi.fn());
  network({
    "GET /me": () => ({
      ...meOn,
      questionsLeft: 0,
      assistant: { ...meOn.assistant, outOfQuestions: "buy" },
    }),
  });
  await renderApp("/");
  const launcher = await screen.findByRole("button", { name: t.widget.open });
  idle?.();
  await vi.dynamicImportSettled();

  fireEvent.click(launcher);
  const panel = screen.getByRole("dialog");
  expect(within(panel).getByRole("textbox", { name: t.inputLabel })).toBeTruthy();
  expect(document.activeElement).toBe(panel);
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

describe.each(["en", "hi"] as const)("the chat launcher in %s", (locale) => {
  const text = messages[locale].assistant;

  test("a page shows the labelled launcher, and a tap opens the chat with focus in the input", async () => {
    const requests = network();
    await renderApp("/", { locale });

    const launcher = await screen.findByRole("button", { name: text.widget.open });
    expect(mascotIn(launcher)?.getAttribute("data-state")).toBe("idle");
    expect(requests.some(({ path }) => path.includes("/questions"))).toBe(false);

    await userEvent.click(launcher);
    const panel = await screen.findByRole("dialog", { name: text.titleFor(selfProfile.name) });
    const input = await within(panel).findByRole("textbox", { name: text.inputLabel });
    expect(document.activeElement).toBe(input);
    expect(within(panel).getByRole("log", { name: text.widget.thread })).toBeTruthy();
    expect(await within(panel).findByText(text.empty.title)).toBeTruthy();
  });
});

test("Escape and the close button close the chat and give focus back to the launcher", async () => {
  network();
  await renderApp("/");
  const launcher = await screen.findByRole("button", { name: t.widget.open });

  await userEvent.click(launcher);
  await screen.findByRole("textbox", { name: t.inputLabel });
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(launcher);

  await userEvent.click(launcher);
  await userEvent.click(await screen.findByRole("button", { name: t.widget.close }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("while the assistant is off no page shows the launcher", async () => {
  fakeNetwork({
    "GET /me": () => me,
    "GET /profiles": () => [selfProfile],
    "GET /dashboard": never,
    "GET /dashboard/family": never,
  });
  await renderApp("/");
  await waitFor(() => expect(queryClient.getQueryData(["me"])).toEqual(me));
  expect(screen.queryByTestId("ask-launcher")).toBeNull();
});

test("the full Ask page shows no launcher", async () => {
  network();
  await renderApp("/ask");
  await screen.findByRole("textbox", { name: t.inputLabel });
  expect(screen.queryByTestId("ask-launcher")).toBeNull();
});

test("the mascot listens while the user types, thinks while the question runs, talks when the answer comes, then rests", async () => {
  let answer: (value: Question) => void = () => undefined;
  network({
    [`POST /profiles/${selfProfile.id}/questions`]: () =>
      new Promise<Question>((resolve) => {
        answer = resolve;
      }),
  });
  await renderApp("/");
  await userEvent.click(await screen.findByRole("button", { name: t.widget.open }));
  const panel = await screen.findByRole("dialog");
  const input = await within(panel).findByRole("textbox", { name: t.inputLabel });
  expect(mascotIn(panel)?.getAttribute("data-state")).toBe("idle");

  await userEvent.type(input, "What was my LDL?");
  expect(mascotIn(panel)?.getAttribute("data-state")).toBe("listening");

  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(mascotIn(panel)?.getAttribute("data-state")).toBe("thinking"));
  expect(within(panel).getByRole("status").textContent).toBe(t.writing);

  vi.useFakeTimers({ shouldAdvanceTime: true });
  answer(reply);
  expect(await within(panel).findByText(reply.sentences[0]!.text)).toBeTruthy();
  expect(mascotIn(panel)?.getAttribute("data-state")).toBe("talking");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2400);
  });
  expect(mascotIn(panel)?.getAttribute("data-state")).toBe("idle");
});

const reportId = "00000000-0000-4000-8000-0000000000c1";

async function openHomeQuestion() {
  network({
    "GET /profiles": () => [
      selfProfile,
      { ...memberProfile, permissionConfirmedAt: "2026-08-01T00:00:00Z" },
    ],
    [`GET /profiles/${memberProfile.id}/questions`]: () => [],
    "GET /dashboard": () => ({
      latest: {
        id: reportId,
        date: "2026-08-04",
        score: null,
        coverage: null,
        counts: { optimal: 1, watch: 0, risk: 0 },
      },
      newestFinding: { title: "Sample finding" },
      newSince: [],
      recent: [],
      attention: [],
      patterns: [],
      moveFirst: [],
      suggestions: [],
      retests: [],
      processingCount: 0,
    }),
  });
  await renderApp("/");
  const question = await screen.findByRole("button", {
    name: messages.en.dashboard.ask.finding("Sample finding"),
  });
  await userEvent.click(question);
  await screen.findByRole("textbox", { name: t.inputLabel });
  return question;
}

test("closing a chat opened from Home returns focus to the chosen question", async () => {
  const question = await openHomeQuestion();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(question));
});

test("Back after a profile switch keeps the Home suggestion and report out of the panel", async () => {
  await openHomeQuestion();
  const suggestion = messages.en.dashboard.ask.finding("Sample finding");
  expect(screen.getByTestId("assistant-input")).toHaveProperty("value", suggestion);
  await userEvent.click(screen.getByRole("link", { name: t.widget.fullPage }));
  await screen.findByRole("heading", { name: t.titleFor(selfProfile.name) });
  expect(location.search).toBe(`?report=${reportId}`);
  await switchProfile(/Ravi Rao/);
  await screen.findByRole("heading", { name: t.titleFor(memberProfile.name) });
  await waitFor(() => expect(location.search).toBe(""));

  history.back();
  const launcher = await screen.findByTestId("ask-launcher");
  expect(location.pathname).toBe("/");
  expect(screen.queryByTestId("ask-panel")).toBeNull();
  await userEvent.click(launcher);
  const panel = await screen.findByRole("dialog", { name: t.titleFor(memberProfile.name) });
  expect(within(panel).getByTestId("assistant-input")).toHaveProperty("value", "");
  const link = within(panel).getByRole("link", { name: t.widget.fullPage });
  expect(link.getAttribute("href")).toBe("/ask");
});
