/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
import {
  familyNetwork,
  memberProfile,
  problem,
  renderApp,
  resetApp,
  selfProfile,
  switchProfile,
  switcherText,
} from "@/test/render-app";

vi.setConfig({ testTimeout: 15_000 });

const episode = {
  id: "00000000-0000-4000-8000-0000000000e1",
  profileId: memberProfile.id,
  name: "Thyroid tests",
  startedOn: "2025-02-03",
  endedOn: null,
  note: null,
  from: "2025-02-03",
  to: "2025-02-03",
  timeline: [],
  repeated: [],
  studies: [],
  outstanding: { markers: [], studies: [] },
  summary: [],
};
const path = `/episodes/${episode.id}`;

function network(self = selfProfile) {
  return familyNetwork({
    "GET /profiles": () => [self, memberProfile],
    "GET /dashboard": () => ({
      recent: [],
      latest: null,
      newSince: [],
      attention: [],
      suggestions: [],
      patterns: [],
      retests: [],
      processingCount: 0,
    }),
    "GET /dashboard/family": () => [],
    [`GET ${path}`]: () => episode,
  });
}

afterEach(() => {
  resetApp();
  signInUnavailable.set(undefined);
});

test.each(["en", "hi"] as const)(
  "an episode warns in %s instead of ruling out watch or risk results",
  async (locale) => {
    const visit = {
      reportId: "00000000-0000-4000-8000-0000000000a1",
      date: episode.from,
      title: "Sample panel",
      markerCount: 1,
      flaggedCount: 0,
      studies: [],
    };
    familyNetwork({
      [`GET ${path}`]: () => ({ ...episode, timeline: [visit], unchecked: true }),
    });
    await renderApp(path, { locale });
    await screen.findByText(visit.title);
    const t = messages[locale];
    expect(screen.queryByText(t.episodes.page.outstanding.empty)).toBeNull();
    expect(screen.getByText(t.trends.watch.unchecked)).toBeTruthy();
  },
);

test("a failed delete shows an alert inside the episode delete dialog", async () => {
  familyNetwork({
    [`GET ${path}`]: () => episode,
    [`DELETE ${path}`]: () => problem(500),
  });
  await renderApp(path);
  await userEvent.click(await screen.findByRole("button", { name: "Delete the episode" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Delete this episode?" }));
  await userEvent.click(dialog.getByRole("button", { name: "Delete" }));

  expect((await dialog.findByRole("alert")).textContent).toBe(
    "We could not delete the episode. Try again.",
  );
});

test("the dialog stays open during deletion and shows an alert if the request fails", async () => {
  let failDelete!: () => void;
  const response = new Promise<Response>((resolve) => {
    failDelete = () => resolve(problem(500));
  });
  familyNetwork({
    [`GET ${path}`]: () => episode,
    [`DELETE ${path}`]: () => response,
  });
  await renderApp(path);
  await userEvent.click(await screen.findByRole("button", { name: "Delete the episode" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete this episode?" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  try {
    await within(dialog).findByRole("button", { name: "Deleting" });
    await userEvent.keyboard("{Escape}");

    expect(screen.getByRole("dialog", { name: "Delete this episode?" })).toBe(dialog);
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    expect(cancel.hasAttribute("disabled")).toBe(true);
  } finally {
    failDelete();
  }

  expect((await within(dialog).findByRole("alert")).textContent).toBe(
    "We could not delete the episode. Try again.",
  );
});

test("deleting an episode offline shows an alert inside the delete dialog", async () => {
  familyNetwork({
    [`GET ${path}`]: () => episode,
    [`DELETE ${path}`]: () => Promise.reject(new TypeError("Failed to fetch")),
  });
  const { onlineManager } = await renderApp(path);
  const openDelete = await screen.findByRole("button", { name: "Delete the episode" });
  onlineManager.setOnline(false);
  try {
    await userEvent.click(openDelete);
    const dialog = within(await screen.findByRole("dialog", { name: "Delete this episode?" }));
    await userEvent.click(dialog.getByRole("button", { name: "Delete" }));

    expect((await dialog.findByRole("alert")).textContent).toBe(
      "We could not delete the episode. Try again.",
    );
  } finally {
    onlineManager.setOnline(true);
  }
});

test("opening a family member's episode makes that member the active profile", async () => {
  network();
  await renderApp(path);

  expect(await screen.findByRole("heading", { name: episode.name })).toBeTruthy();
  await waitFor(() => expect(switcherText()).toContain(memberProfile.name));
});

test("switching to a profile with no reports on an episode page opens home", async () => {
  network({ ...selfProfile, reportCount: 0 });
  await renderApp(path);
  await waitFor(() => expect(switcherText()).toContain(memberProfile.name));

  await switchProfile(/Asha Rao/);

  await waitFor(() => expect(window.location.pathname).toBe("/"));
  expect(switcherText()).toContain(selfProfile.name);
  await waitFor(() => expect(screen.queryByRole("heading", { name: episode.name })).toBeNull());
});

test("a missing episode has a page heading", async () => {
  familyNetwork({ [`GET ${path}`]: () => problem(404) });
  await renderApp(path);
  expect(
    await screen.findByRole("heading", { level: 1, name: "We could not find this episode" }),
  ).toBeTruthy();
});

test.each([200, 500, "network", 401] as const)(
  "a token swap retries the episode once and keeps the draft unless refused (%s)",
  async (status) => {
    let refreshing = false;
    let attempts = 0;
    familyNetwork({
      [`GET ${path}`]: () => {
        if (!refreshing) return episode;
        attempts++;
        if (attempts === 1 || status === 401) {
          const key = "sb-localhost-auth-token";
          const session = JSON.parse(localStorage.getItem(key) ?? "null");
          const token = attempts === 1 ? "new" : "latest";
          localStorage.setItem(key, JSON.stringify({ ...session, access_token: token }));
          return problem(401);
        }
        if (status === "network") throw new TypeError("Failed to fetch");
        return status === 200 ? episode : problem(status);
      },
    });
    await renderApp(path);
    const name = messages.en.episodes.fields.note;
    await userEvent.type(await screen.findByRole("textbox", { name }), "Spring visits");
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    refreshing = true;
    const queryKey = ["episodes", episode.id];
    await act(async () => {
      await queryClient.refetchQueries({ queryKey, exact: true });
      await new Promise((resolve) => setTimeout(resolve));
    });
    expect(attempts).toBe(2);
    if (status === 401) {
      await screen.findByRole("heading", { level: 1, name: messages.en.episodes.page.loadError });
      expect(queryClient.getQueryData(queryKey)).toBeUndefined();
      expect(screen.queryByDisplayValue("Spring visits")).toBeNull();
      expect(screen.queryByText(episode.name)).toBeNull();
      return;
    }
    expect(queryClient.getQueryState(queryKey)?.status).toBe(status === 200 ? "success" : "error");
    expect(screen.getByRole("heading", { name: episode.name })).toBeTruthy();
    expect(screen.getByDisplayValue("Spring visits")).toBeTruthy();
  },
);

test("a failed refresh keeps the loaded episode and settings note draft", async () => {
  let failed = false;
  familyNetwork({ [`GET ${path}`]: () => (failed ? problem(500) : episode) });
  await renderApp(path);
  const name = messages.en.episodes.fields.note;
  await userEvent.type(await screen.findByRole("textbox", { name }), "Spring visits");

  failed = true;
  const queryKey = ["episodes", episode.id];
  await act(async () => {
    await queryClient.refetchQueries({ queryKey, exact: true });
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(queryClient.getQueryState(queryKey)?.status).toBe("error");
  expect(screen.getByDisplayValue("Spring visits")).toBeTruthy();
});

test("a 404 on refresh removes the draft and the episode name from the breadcrumb", async () => {
  let deleted = false;
  familyNetwork({ [`GET ${path}`]: () => (deleted ? problem(404) : episode) });
  await renderApp(path);
  const name = messages.en.episodes.fields.note;
  await userEvent.type(await screen.findByRole("textbox", { name }), "Spring visits");

  const breadcrumb = screen.getByRole("navigation", { name: messages.en.shell.breadcrumb });
  expect(within(breadcrumb).getByText(episode.name)).toBeTruthy();
  deleted = true;
  await act(() => queryClient.refetchQueries({ queryKey: ["episodes", episode.id], exact: true }));
  await screen.findByRole("heading", { level: 1, name: messages.en.episodes.page.notFoundTitle });
  expect(within(breadcrumb).queryByText(episode.name)).toBeNull();
  expect(screen.queryByDisplayValue("Spring visits")).toBeNull();
});

test("a 401 during a sign-in outage clears the episode and draft", async () => {
  let refused = false;
  familyNetwork({
    [`GET ${path}`]: () => {
      if (!refused) return episode;
      const key = "sb-localhost-auth-token";
      const session = JSON.parse(localStorage.getItem(key) ?? "null");
      const expired = { ...session, refresh_token: "episode-refresh", expires_at: 1 };
      localStorage.setItem(key, JSON.stringify(expired));
      signInUnavailable.set(undefined);
      return problem(401);
    },
    "POST /auth/v1/token": () => problem(429),
  });
  await renderApp(path);
  const name = messages.en.episodes.fields.note;
  await userEvent.type(await screen.findByRole("textbox", { name }), "Spring visits");
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));

  refused = true;
  const queryKey = ["episodes", episode.id];
  await act(() => queryClient.refetchQueries({ queryKey, exact: true }));
  await waitFor(() => {
    expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({
      status: 401,
      message: messages.en.common.signInUnavailable,
    });
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
    expect(screen.queryByText(episode.name)).toBeNull();
    expect(screen.queryByDisplayValue("Spring visits")).toBeNull();
  });
});

test("a 403 removes the episode and draft and a later 500 cannot restore them", async () => {
  let status = 200;
  familyNetwork({ [`GET ${path}`]: () => (status === 200 ? episode : problem(status)) });
  await renderApp(path);
  const name = messages.en.episodes.fields.note;
  await userEvent.type(await screen.findByRole("textbox", { name }), "Spring visits");

  const queryKey = ["episodes", episode.id];
  status = 403;
  await act(() => queryClient.refetchQueries({ queryKey, exact: true }));
  await screen.findByRole("heading", { level: 1, name: messages.en.episodes.page.loadError });
  expect(screen.queryByDisplayValue("Spring visits")).toBeNull();
  expect(screen.queryByRole("heading", { name: episode.name })).toBeNull();

  status = 500;
  await act(async () => {
    await queryClient.refetchQueries({ queryKey, exact: true });
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({ status: 500 });
  expect(screen.queryByText(episode.name)).toBeNull();
  expect(screen.queryByDisplayValue("Spring visits")).toBeNull();
});

test("a failed episode request has a page heading", async () => {
  familyNetwork({ [`GET ${path}`]: () => problem(500) });
  await renderApp(path);
  expect(
    await screen.findByRole("heading", { level: 1, name: "We could not load this episode." }),
  ).toBeTruthy();
});
