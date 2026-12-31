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

for (const locale of ["en", "hi"] as const) {
  const t = messages[locale];
  const { unchecked, unreadRanges } = t.trends.watch;
  test.each([
    { checks: {}, warning: "" },
    { checks: { unchecked: true }, warning: unchecked },
    { checks: { unchecked: true, uncheckedCause: "range" }, warning: unreadRanges },
    {
      checks: { unchecked: true, uncheckedCause: "both" },
      warning: `${unreadRanges} ${unchecked}`,
    },
  ])(`an episode shows the warning in ${locale} for $checks`, async ({ checks, warning }) => {
    const visit = {
      reportId: "00000000-0000-4000-8000-0000000000a1",
      date: episode.from,
      title: "Sample panel",
      markerCount: 1,
      flaggedCount: 0,
      studies: [],
    };
    familyNetwork({
      [`GET ${path}`]: () => ({ ...episode, timeline: [visit], ...checks }),
    });
    await renderApp(path, { locale });
    await screen.findByText(visit.title);
    if (warning) {
      expect(screen.queryByText(t.episodes.page.outstanding.empty)).toBeNull();
      expect(screen.getByText(warning)).toBeTruthy();
    }
    expect(document.body.textContent?.includes(unchecked)).toBe(warning.includes(unchecked));
    expect(document.body.textContent?.includes(unreadRanges)).toBe(warning.includes(unreadRanges));
  });
}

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

const { fields, settings } = messages.en.episodes;
const savedName = "Winter visits";

function saveButton() {
  return screen.getByRole("button", { name: settings.save });
}

async function startNameSave(savedNote: string | null = null) {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let saved = false;
  const patches: unknown[] = [];
  familyNetwork({
    [`GET ${path}`]: () => (saved ? { ...episode, name: savedName, note: savedNote } : episode),
    [`PATCH ${path}`]: async ({ body }) => {
      patches.push(body);
      await pending;
      saved = true;
      return {};
    },
  });
  await renderApp(path);
  const name = await screen.findByRole("textbox", { name: fields.name });
  await userEvent.clear(name);
  await userEvent.type(name, savedName);
  await userEvent.click(saveButton());
  await waitFor(() => expect(patches).toEqual([{ name: savedName, note: "" }]));
  return { finish, patches };
}

test("a note typed during a name save stays and is sent on the next save", async () => {
  const { finish, patches } = await startNameSave();
  const note = "Spring visits";
  await userEvent.type(screen.getByRole("textbox", { name: fields.note }), note);
  finish();

  await screen.findByRole("heading", { name: savedName });
  await waitFor(() => expect(saveButton().hasAttribute("disabled")).toBe(false));
  expect(screen.getByDisplayValue(note)).toBeTruthy();
  await userEvent.click(saveButton());
  await waitFor(() => expect(patches[1]).toEqual({ name: savedName, note }));
});

test.each(["Summer visits", episode.name])(
  "changing the name to %s during a save keeps the new draft and enables Save",
  async (draft) => {
    const { finish } = await startNameSave();
    const name = screen.getByRole("textbox", { name: fields.name });
    await userEvent.clear(name);
    await userEvent.type(name, draft);
    finish();

    await screen.findByRole("heading", { name: savedName });
    await waitFor(() => expect(saveButton().hasAttribute("disabled")).toBe(false));
    expect(screen.getByDisplayValue(draft)).toBeTruthy();
  },
);

test("a save refreshes an untouched note and disables Save without further edits", async () => {
  const { finish } = await startNameSave("Updated note");
  finish();

  await screen.findByDisplayValue("Updated note");
  await waitFor(() =>
    expect(screen.getByRole("button", { name: settings.end }).hasAttribute("disabled")).toBe(false),
  );
  expect(screen.getByDisplayValue(savedName)).toBeTruthy();
  expect(saveButton().hasAttribute("disabled")).toBe(true);
});

test("a name saved with a trailing space follows later changes from another device", async () => {
  let serverName = episode.name;
  familyNetwork({
    [`GET ${path}`]: () => ({ ...episode, name: serverName }),
    [`PATCH ${path}`]: () => {
      serverName = savedName;
      return {};
    },
  });
  await renderApp(path);
  const name = await screen.findByRole("textbox", { name: fields.name });
  await userEvent.clear(name);
  await userEvent.type(name, `${savedName} `);
  await userEvent.click(saveButton());
  await screen.findByRole("heading", { name: savedName });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: settings.end }).hasAttribute("disabled")).toBe(false),
  );

  serverName = "Annual review";
  await act(() => queryClient.refetchQueries({ queryKey: ["episodes", episode.id], exact: true }));
  await screen.findByRole("heading", { name: serverName });
  expect(screen.getByRole("textbox", { name: fields.name })).toHaveProperty("value", serverName);
  expect(saveButton().hasAttribute("disabled")).toBe(true);
});

test("a cached episode with the same name and note does not inherit drafts", async () => {
  const first = { ...episode, note: "Autumn visits" };
  const other = {
    ...first,
    id: "00000000-0000-4000-8000-0000000000e2",
    profileId: selfProfile.id,
    endedOn: first.to,
  };
  const otherPath = `/episodes/${other.id}`;
  familyNetwork({
    [`GET ${path}`]: () => first,
    [`GET ${otherPath}`]: () => other,
  });
  const { navigate } = await renderApp(path);
  await userEvent.type(await screen.findByRole("textbox", { name: fields.name }), " draft");
  await userEvent.type(screen.getByRole("textbox", { name: fields.note }), "Spring visits");
  queryClient.setQueryData(["episodes", other.id], other);
  await navigate(otherPath);

  await screen.findByRole("button", { name: settings.reopen });
  expect(screen.getByDisplayValue(other.name)).toBeTruthy();
  expect(screen.getByDisplayValue(other.note)).toBeTruthy();
  expect(saveButton().hasAttribute("disabled")).toBe(true);
});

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

test("episode validation failure waits for a retry or invalidation", async () => {
  const text = messages.en;
  const queryKey = ["episodes", episode.id];
  let recovered = false;
  const requests = familyNetwork({
    [`GET ${path}`]: () =>
      recovered
        ? episode
        : Response.json(
            { title: "Internal Server Error", code: "episode_validation_failed" },
            { status: 500 },
          ),
  });
  const reads = () =>
    requests.filter((request) => request.method === "GET" && request.path === path);
  const loadError = { level: 1, name: text.episodes.page.loadError };
  const view = await renderApp(path);
  await screen.findByRole("heading", loadError);

  function expectNoRefetch() {
    expect(queryClient.getQueryState(queryKey)).toMatchObject({
      data: undefined,
      error: { code: "episode_validation_failed" },
      fetchStatus: "idle",
    });
    expect(reads()).toHaveLength(1);
  }

  try {
    await act(async () => {
      window.dispatchEvent(new Event("visibilitychange"));
    });
    expectNoRefetch();

    await act(async () => {
      view.onlineManager.setOnline(false);
      view.onlineManager.setOnline(true);
    });
    expectNoRefetch();

    view.unmount();
    await renderApp(path);
    expectNoRefetch();
    expect(screen.getByRole("heading", loadError)).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: text.common.retry }));
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey)).toMatchObject({
        errorUpdateCount: 2,
        fetchStatus: "idle",
      });
    });
    expect(reads()).toHaveLength(2);

    recovered = true;
    await act(() => queryClient.invalidateQueries({ queryKey, exact: true }));
    await screen.findByRole("heading", { level: 1, name: episode.name });
    expect(reads()).toHaveLength(3);
  } finally {
    view.onlineManager.setOnline(true);
  }
});

test.each(["focus", "reconnect"])(
  "a loaded episode recovers from a validation failure on %s",
  async (event) => {
    const queryKey = ["episodes", episode.id];
    const updated = { ...episode, name: "Updated thyroid tests" };
    let reply: () => typeof episode | Response = () => episode;
    const requests = familyNetwork({ [`GET ${path}`]: () => reply() });
    const reads = () =>
      requests.filter((request) => request.method === "GET" && request.path === path);
    const view = await renderApp(path);
    await screen.findByRole("heading", { name: episode.name });

    reply = () =>
      Response.json(
        { title: "Internal Server Error", code: "episode_validation_failed" },
        { status: 500 },
      );
    await act(() => queryClient.invalidateQueries({ queryKey, exact: true }));
    expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({
      code: "episode_validation_failed",
    });
    expect(screen.getByRole("heading", { name: episode.name })).toBeTruthy();
    const readsBeforeRecovery = reads().length;

    reply = () => updated;
    try {
      await act(async () => {
        if (event === "focus") {
          window.dispatchEvent(new Event("visibilitychange"));
        } else {
          view.onlineManager.setOnline(false);
          view.onlineManager.setOnline(true);
        }
      });
      await screen.findByRole("heading", { name: updated.name });
      expect(reads()).toHaveLength(readsBeforeRecovery + 1);
    } finally {
      view.onlineManager.setOnline(true);
    }
  },
);
