/** @vitest-environment jsdom */
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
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
