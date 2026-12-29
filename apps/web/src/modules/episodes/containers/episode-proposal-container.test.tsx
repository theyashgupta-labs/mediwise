/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { fakeNetwork, never, problem, renderInApp, resetApp, selfProfile } from "@/test/render-app";
import { EpisodeProposalContainer } from "./episode-proposal-container";

afterEach(resetApp);

const proposal = {
  reportIds: ["report-1", "report-2", "report-3"],
  from: "2026-03-01",
  to: "2026-03-15",
};
const path = `POST /profiles/${selfProfile.id}/episodes`;
const save = {
  name: "Save as an episode",
  path,
  error: "We could not save the episode. Try again.",
};
const close = {
  name: "Close",
  path: `${path}/dismiss`,
  error: "We could not save the change. Try again.",
};

test.each([
  { first: close, next: save, other: save },
  { first: save, next: close, other: close },
  { first: close, next: close, other: save },
  { first: save, next: save, other: close },
])("$next.name clears the $first.name error", async ({ first, next, other }) => {
  let failed = false;
  fakeNetwork({
    [next.path]: never,
    [first.path]: () => {
      if (failed) return never();
      failed = true;
      return problem(500);
    },
  });
  await renderInApp(<EpisodeProposalContainer profileId={selfProfile.id} proposal={proposal} />);
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Spring visits");
  await userEvent.click(screen.getByRole("button", { name: first.name }));
  expect(await screen.findByText(first.error)).toBeTruthy();
  expect(screen.queryByText(other.error)).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: next.name }));
  expect(await screen.findByRole("button", { name: "Saving" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});
