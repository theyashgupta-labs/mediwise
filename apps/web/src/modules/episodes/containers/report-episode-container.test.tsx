/** @vitest-environment jsdom */
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { queryClient } from "@/config/query-client";
import { fakeNetwork, never, problem, renderInApp, resetApp, selfProfile } from "@/test/render-app";
import type { EpisodeItem, EpisodeList } from "../types";
import { ReportEpisodeContainer } from "./report-episode-container";

afterEach(resetApp);

const reportId = "00000000-0000-4000-8000-0000000000a1";
const path = `GET /profiles/${selfProfile.id}/episodes`;

test("the episode fold shows the loading state while the episodes have not loaded", async () => {
  fakeNetwork({ [path]: never });
  await renderInApp(<ReportEpisodeContainer reportId={reportId} profileId={selfProfile.id} bare />);

  expect(screen.getByRole("status").textContent).toContain("Loading");
  expect(screen.queryByText("Choose an episode")).toBeNull();
});

test("the episode fold shows the episode form when the episodes load", async () => {
  fakeNetwork({ [path]: () => ({ episodes: [], proposals: [] }) });
  await renderInApp(<ReportEpisodeContainer reportId={reportId} profileId={selfProfile.id} bare />);

  expect(await screen.findByText("Choose an episode")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});

test("the episode fold can retry a failed request", async () => {
  let failed = true;
  fakeNetwork({
    [path]: () => (failed ? new Response(null, { status: 500 }) : { episodes: [] }),
  });
  await renderInApp(<ReportEpisodeContainer reportId={reportId} profileId={selfProfile.id} bare />);
  expect(await screen.findByText("We could not load the episodes.")).toBeTruthy();
  failed = false;
  await userEvent.click(screen.getByRole("button"));
  expect(await screen.findByText("Choose an episode")).toBeTruthy();
});

test("a failed refresh keeps the loaded episode form and draft", async () => {
  let failed = false;
  fakeNetwork({
    [path]: () => (failed ? new Response(null, { status: 500 }) : { episodes: [] }),
  });
  await renderInApp(<ReportEpisodeContainer reportId={reportId} profileId={selfProfile.id} bare />);
  await userEvent.type(await screen.findByRole("textbox"), "Spring visits");
  failed = true;
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ["episodes"] });
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(screen.getByDisplayValue("Spring visits")).toBeTruthy();
});

const existing: EpisodeItem = {
  id: "00000000-0000-4000-8000-0000000000b1",
  name: "Winter visits",
  startedOn: "2026-01-15",
  endedOn: null,
  note: null,
  reportIds: [],
};

async function renderEpisodeForm() {
  const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  await renderInApp(
    <RouterContextProvider router={router}>
      <ReportEpisodeContainer reportId={reportId} profileId={selfProfile.id} bare />
    </RouterContextProvider>,
  );
}

async function chooseEpisode(name: string) {
  await userEvent.click(await screen.findByRole("combobox"));
  await userEvent.click(await screen.findByRole("option", { name }));
}

test("adding the report to an existing episode clears a failed creation alert", async () => {
  const list: EpisodeList = { episodes: [existing], proposal: null };
  fakeNetwork({
    [path]: () => list,
    [`POST /profiles/${selfProfile.id}/episodes`]: () => problem(500),
    [`PUT /reports/${reportId}/episode`]: () => {
      list.episodes = [{ ...existing, reportIds: [reportId] }];
      return { episodeId: existing.id };
    },
  });
  await renderEpisodeForm();
  await chooseEpisode("New episode");
  await userEvent.type(screen.getByRole("textbox"), "Spring visits");
  await userEvent.click(screen.getByRole("button", { name: "Add to the episode" }));
  expect(await screen.findByRole("alert")).toBeTruthy();

  await chooseEpisode(existing.name);
  await userEvent.click(screen.getByRole("button", { name: "Add to the episode" }));
  expect(await screen.findByRole("link", { name: existing.name })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("creating an episode clears the alert after adding the report failed", async () => {
  const list: EpisodeList = { episodes: [existing], proposal: null };
  const created: EpisodeItem = {
    ...existing,
    id: "00000000-0000-4000-8000-0000000000b2",
    name: "Spring visits",
    reportIds: [reportId],
  };
  fakeNetwork({
    [path]: () => list,
    [`PUT /reports/${reportId}/episode`]: () => problem(500),
    [`POST /profiles/${selfProfile.id}/episodes`]: () => {
      list.episodes.push(created);
      return { id: created.id };
    },
  });
  await renderEpisodeForm();
  await userEvent.click(await screen.findByRole("button", { name: "Add to the episode" }));
  expect(await screen.findByRole("alert")).toBeTruthy();

  await chooseEpisode("New episode");
  await userEvent.type(screen.getByRole("textbox"), created.name);
  await userEvent.click(screen.getByRole("button", { name: "Add to the episode" }));
  expect(await screen.findByRole("link", { name: created.name })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});
