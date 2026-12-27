/** @vitest-environment jsdom */
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/config/messages";
import { familyNetwork, problem, renderApp, resetApp } from "@/test/render-app";

afterEach(resetApp);

test("the profile menu stops showing loading after a profile failure", async () => {
  familyNetwork({ "GET /profiles": () => problem(500) });
  await renderApp("/credits");
  const trigger = await screen.findByTestId("profile-menu");
  await waitFor(() => expect(trigger.textContent).toContain(messages.en.profiles.page.title));
});

test("a storage failure during sign-out shows the request error", async () => {
  familyNetwork();
  await renderApp("/credits");
  await userEvent.click(await screen.findByTestId("profile-menu"));
  const signOut = await screen.findByTestId("sign-out");
  const remove = Storage.prototype.removeItem;
  const storage = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (
    this: Storage,
    key: string,
  ) {
    if (key === "sb-localhost-auth-token") throw new Error("Storage unavailable");
    remove.call(this, key);
  });
  try {
    await userEvent.click(signOut);
    expect(await screen.findByText(messages.en.common.requestFailed)).toBeTruthy();
  } finally {
    storage.mockRestore();
  }
});
