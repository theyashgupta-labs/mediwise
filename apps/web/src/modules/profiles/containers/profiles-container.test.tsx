/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/test/messages";
import {
  familyNetwork,
  memberProfile,
  problem,
  renderApp,
  resetApp,
  selfProfile,
} from "@/test/render-app";

vi.setConfig({ testTimeout: 15_000 });

afterEach(resetApp);

const typedName = "Mira Rao";

async function fillProfile(action: "add" | "edit") {
  const t = messages.en.profiles;
  const opener =
    action === "add"
      ? await screen.findByTestId("profile-add")
      : await screen.findByRole("button", { name: t.card.edit(memberProfile.name) });
  await userEvent.click(opener);
  const sheet = within(await screen.findByRole("dialog"));
  const name = sheet.getByTestId("profile-name");
  await userEvent.clear(name);
  await userEvent.type(name, typedName);
  if (action === "add") {
    await userEvent.click(sheet.getByTestId("profile-relation"));
    await userEvent.click(await screen.findByTestId("profile-relation-parent"));
    await userEvent.type(sheet.getByTestId("profile-dob"), "1965-04-12");
    await userEvent.click(sheet.getByTestId("profile-sex"));
    await userEvent.click(await screen.findByTestId("profile-sex-female"));
    await userEvent.click(sheet.getByTestId("profile-ancestry"));
    await userEvent.click(await screen.findByTestId("profile-ancestry-south_asian"));
  }
  await userEvent.click(sheet.getByTestId("profile-permission"));
  return sheet;
}

for (const action of ["add", "edit"] as const) {
  const endpoint = action === "add" ? "POST /profiles" : `PATCH /profiles/${memberProfile.id}`;

  test(`the ${action} sheet ignores Escape until the save fails`, async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests = familyNetwork({
      [`GET /profiles/${selfProfile.id}/episodes`]: () => ({ episodes: [] }),
      [endpoint]: async () => {
        await pending;
        return problem(500);
      },
    });
    await renderApp("/profiles");
    const sheet = await fillProfile(action);
    await userEvent.click(sheet.getByTestId("profile-submit"));
    try {
      await waitFor(() =>
        expect(requests.map(({ method, path }) => `${method} ${path}`)).toContain(endpoint),
      );
      await userEvent.keyboard("{Escape}");
      expect(screen.getByRole("dialog")).toBeTruthy();
    } finally {
      release();
    }

    expect((await sheet.findByRole("alert")).textContent).toBe(messages.en.common.requestFailed);
    expect(sheet.getByTestId("profile-name")).toHaveProperty("value", typedName);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test(`an offline ${action} fails without a write even after reconnect`, async () => {
    const requests = familyNetwork({
      [`GET /profiles/${selfProfile.id}/episodes`]: () => ({ episodes: [] }),
    });
    const writes = () => requests.filter(({ method }) => method !== "GET");
    const { onlineManager } = await renderApp("/profiles");
    const sheet = await fillProfile(action);
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    onlineManager.setOnline(false);
    try {
      await userEvent.click(sheet.getByTestId("profile-submit"));
      expect((await sheet.findByRole("alert")).textContent).toBe(messages.en.common.requestFailed);
      expect(sheet.getByTestId("profile-name")).toHaveProperty("value", typedName);
      expect(writes()).toHaveLength(0);
    } finally {
      onLine.mockRestore();
      await act(async () => onlineManager.setOnline(true));
    }
    expect(writes()).toHaveLength(0);
  });
}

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
