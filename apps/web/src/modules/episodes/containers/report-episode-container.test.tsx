/** @vitest-environment jsdom */
import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { queryClient } from "@/config/query-client";
import { fakeNetwork, never, renderInApp, resetApp, selfProfile } from "@/test/render-app";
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
