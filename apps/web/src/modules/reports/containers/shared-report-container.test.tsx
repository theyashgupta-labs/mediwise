/** @vitest-environment jsdom */
import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/config/messages";
import { queryClient } from "@/config/query-client";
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
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    fakeNetwork({ "GET /share/sample": () => problem(500) });
    await renderApp("/share/sample", { signedIn: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "We could not load this report." }),
    ).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

test("a paused share offers retry and resumes when the connection returns", async () => {
  const requests = fakeNetwork({ "GET /share/sample": () => problem(404) });
  queryClient.mount();
  window.dispatchEvent(new Event("offline"));
  try {
    await renderApp("/share/sample", { signedIn: false });
    expect(
      await screen.findByRole("heading", { level: 1, name: messages.en.reports.export.loadError }),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
    expect(requests.some(({ path }) => path === "/share/sample")).toBe(false);
  } finally {
    window.dispatchEvent(new Event("online"));
    queryClient.unmount();
  }
  expect(await screen.findByText(messages.en.reports.share.endedTitle)).toBeTruthy();
});
