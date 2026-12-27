/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { messages } from "@/config/messages";
import { familyNetwork, problem, renderApp, resetApp, selfProfile } from "@/test/render-app";

afterEach(resetApp);

test.each([() => problem(403), () => []])(
  "retry loads reports after an unavailable profile list %#",
  async (reply) => {
    let recovered = false;
    familyNetwork({ "GET /profiles": () => (recovered ? [selfProfile] : reply()) });
    await renderApp("/reports");
    expect(await screen.findByText(messages.en.profiles.page.loadError)).toBeTruthy();
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading.textContent).toBe(messages.en.reports.list.title);
    recovered = true;
    await userEvent.click(screen.getByRole("button", { name: messages.en.common.retry }));
    expect(await screen.findByText(messages.en.reports.list.emptyTitle)).toBeTruthy();
  },
);
