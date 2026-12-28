/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/test/messages";
import { familyNetwork, memberProfile, renderApp, resetApp, selfProfile } from "@/test/render-app";

vi.setConfig({ testTimeout: 15_000 });

afterEach(resetApp);

test("removing a profile offline sends no DELETE, even after reconnect", async () => {
  const t = messages.en.profiles;
  const requests = familyNetwork({
    [`GET /profiles/${selfProfile.id}/episodes`]: () => ({ episodes: [] }),
  });
  const { onlineManager } = await renderApp("/profiles");
  await userEvent.click(
    await screen.findByRole("button", { name: t.card.remove(memberProfile.name) }),
  );
  const dialog = within(
    await screen.findByRole("dialog", { name: t.remove.title(memberProfile.name) }),
  );

  const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onlineManager.setOnline(false);
  try {
    await userEvent.click(dialog.getByRole("button", { name: t.remove.confirm }));

    expect((await dialog.findByRole("alert")).textContent).toBe(messages.en.common.requestFailed);
    expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(0);
    const cancel = dialog.getByRole("button", { name: t.remove.cancel });
    expect(cancel).toHaveProperty("disabled", false);
    await userEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  } finally {
    onLine.mockRestore();
    await act(async () => onlineManager.setOnline(true));
  }
  expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(0);
});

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
