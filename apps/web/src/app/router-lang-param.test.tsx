/** @vitest-environment jsdom */
import { act, render, screen } from "@testing-library/react";
import { RouterProvider } from "@tanstack/react-router";
import { afterEach, expect, test, vi } from "vitest";
import { Providers } from "@/app/providers";
import { router } from "@/app/router";
import { initializeLocale } from "@/common/hooks/use-locale";
import * as catalogs from "@/config/messages";
import { fakeNetwork, resetApp } from "@/test/render-app";

/** Each test renders the whole app, and the first one loads its route, which can pass 5 s on a loaded 8 GB Mac. */
vi.setConfig({ testTimeout: 15_000 });

const { messages } = catalogs;

vi.hoisted(() =>
  window.history.replaceState(
    { key: "sample01", __TSR_key: "sample01", __TSR_index: 1, signInRequired: true },
    "",
    "/login?lang=hi&next=%2Freports",
  ),
);

afterEach(resetApp);

test("reloading login clears the account switch exception and adopts the landing language", async () => {
  expect(window.history.state.signInRequired).toBeUndefined();
  expect(router.state.location.state.signInRequired).toBeUndefined();
  fakeNetwork({ "GET /health": () => ({}) });
  await initializeLocale();
  render(
    <Providers>
      <RouterProvider router={router} />
    </Providers>,
  );
  await act(() => router.load());

  expect(await screen.findByRole("heading", { name: messages.hi.auth.login.title })).toBeDefined();
  expect(document.documentElement.lang).toBe("hi");
  expect(localStorage.getItem("locale")).toBe("hi");
  expect(window.location.search).toBe("?next=%2Freports");
  expect(router.state.location.search).toEqual({ next: "/reports" });
});

test("the entry shows loading until the device language is ready", async () => {
  fakeNetwork({ "GET /health": () => ({}) });
  await initializeLocale();
  const root = document.createElement("div");
  root.id = "root";
  document.body.append(root);
  const download = vi.spyOn(catalogs, "loadHindi").mockImplementation(() => new Promise(() => {}));
  try {
    await act(async () => {
      await import("../main");
    });
    expect(screen.getByRole("status").textContent).toBe("");
    expect(screen.queryByRole("heading")).toBeNull();
  } finally {
    download.mockRestore();
    root.remove();
  }
});
