/** @vitest-environment jsdom */
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { queryClient } from "@/config/query-client";
import { messages } from "@/config/messages";
import { fakeNetwork, problem, renderInApp, resetApp } from "@/test/render-app";
import { SharedLinksContainer } from "./shared-links-container";

afterEach(resetApp);

test("retry distinguishes unavailable share links from an empty list", async () => {
  let failed = true;
  const requests = fakeNetwork({ "GET /reports/r1/share": () => (failed ? problem(500) : []) });
  await renderInApp(<SharedLinksContainer reportId="r1" />);
  expect(await screen.findByText(messages.en.reports.share.listTitle)).toBeTruthy();
  failed = false;
  await userEvent.click(await screen.findByRole("button", { name: messages.en.common.retry }));
  await waitFor(() => expect(requests).toHaveLength(2));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

test("a failed refresh keeps the action to end a shared link", async () => {
  const link = {
    id: "s1",
    createdAt: "2026-01-01T00:00:00Z",
    expiresAt: "2026-01-08T00:00:00Z",
    openCount: 0,
    lastOpenedAt: null,
  };
  let failed = false;
  fakeNetwork({ "GET /reports/r1/share": () => (failed ? problem(500) : [link]) });
  await renderInApp(<SharedLinksContainer reportId="r1" />);
  const action = { name: messages.en.reports.share.end };
  await screen.findByRole("button", action);
  failed = true;
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ["reports"] });
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(screen.getByRole("button", action)).toBeTruthy();
});
