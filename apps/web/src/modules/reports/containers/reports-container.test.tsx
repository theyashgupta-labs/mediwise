/** @vitest-environment jsdom */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { messages } from "@/test/messages";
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

async function failOlderPage(status: number) {
  const recent = { id: "recent", title: "Recent panel", fileNames: [], status: "done" };
  const older = { ...recent, id: "older", title: "Older panel" };
  let failed = false;
  familyNetwork({
    "GET /reports": ({ path }) => {
      if (!path.includes("cursor=older")) return { items: [recent], nextCursor: "older" };
      if (failed) return { items: [older], nextCursor: null };
      failed = true;
      return problem(status);
    },
  });
  await renderApp("/reports");
  await screen.findByText(recent.title);
  const button = await screen.findByRole("button", { name: messages.en.reports.list.showOlder });
  await userEvent.click(button);
  return screen.findByRole("alert");
}

test("a 429 keeps the list above the error and retry loads the older page", async () => {
  const alert = await failOlderPage(429);
  const list = screen.getByText("Recent panel").closest("ul");
  expect(list?.compareDocumentPosition(alert)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(screen.queryByRole("button", { name: messages.en.reports.list.showOlder })).toBeNull();
  await userEvent.click(within(alert).getByRole("button", { name: messages.en.common.retry }));
  expect(await screen.findByText("Older panel")).toBeTruthy();
  expect(screen.getByText("Recent panel")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a 403 on Show older removes the reports", async () => {
  await failOlderPage(403);
  expect(screen.queryByText("Recent panel")).toBeNull();
});
