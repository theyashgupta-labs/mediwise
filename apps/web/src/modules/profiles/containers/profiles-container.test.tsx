/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/config/messages";
import { familyNetwork, renderApp, resetApp, selfProfile } from "@/test/render-app";

afterEach(resetApp);

test("an interrupted CSV download shows the request error on the profile", async () => {
  const response = new Response("sample");
  vi.spyOn(response, "blob").mockRejectedValue(new TypeError("Body read failed"));
  familyNetwork({
    "GET /profiles": () => [selfProfile],
    [`GET /profiles/${selfProfile.id}/episodes`]: () => ({ episodes: [] }),
    [`GET /profiles/${selfProfile.id}/export.csv`]: () => response,
  });
  await renderApp("/profiles");
  await userEvent.click(await screen.findByTestId("profile-csv"));
  expect((await screen.findByRole("alert")).textContent).toBe(messages.en.common.requestFailed);
});
