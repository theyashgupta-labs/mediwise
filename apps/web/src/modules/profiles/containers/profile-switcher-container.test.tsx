/** @vitest-environment jsdom */
import { screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { messages } from "@/config/messages";
import { familyNetwork, problem, renderApp, resetApp } from "@/test/render-app";

afterEach(resetApp);

test("the profile switcher stops showing loading after a profile failure", async () => {
  familyNetwork({ "GET /profiles": () => problem(500) });
  await renderApp("/credits");
  const trigger = await screen.findByTestId("profile-switcher-inline");
  await waitFor(() => expect(trigger.textContent).toContain(messages.en.profiles.page.title));
});
