/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/config/messages";
import { fakeNetwork, familyNetwork, renderApp, resetApp } from "@/test/render-app";

vi.hoisted(() => vi.resetModules());

afterEach(() => {
  delete window.mediwiseNative;
  vi.unstubAllEnvs();
  resetApp();
});

test("login wakes the API once across a trip to signup and back", async () => {
  const requests = fakeNetwork({ "GET /health": () => ({}) });
  const healthRequests = () => requests.filter(({ path }) => path === "/health");
  const { login, signup } = messages.en.auth;
  await renderApp("/login", { signedIn: false });
  const createAccount = await screen.findByRole("link", { name: login.createAccount });
  expect(healthRequests()).toMatchObject([{ method: "GET" }]);

  await userEvent.click(createAccount);
  await userEvent.click(await screen.findByRole("link", { name: signup.signIn }));
  await screen.findByRole("link", { name: login.createAccount });
  expect(healthRequests()).toHaveLength(1);
});

test("forgot password stays in the app without a bridge and opens the site with one", async () => {
  vi.stubEnv("MODE", "native");
  fakeNetwork({});
  const name = messages.en.auth.fields.forgotPassword;
  await renderApp("/login", { signedIn: false });
  await userEvent.click(await screen.findByRole("link", { name }));
  expect(await screen.findByText(messages.en.auth.forgot.title)).toBeTruthy();
  resetApp();

  fakeNetwork({});
  const openBrowser = vi.fn();
  window.mediwiseNative = { platform: "android", getAppId: vi.fn(), openBrowser };
  await renderApp("/login", { signedIn: false });
  await userEvent.click(await screen.findByRole("link", { name }));
  expect(openBrowser).toHaveBeenCalledExactlyOnceWith(
    `${import.meta.env.VITE_APP_ORIGIN}/forgot-password`,
  );
  expect(screen.getByTestId("auth-password")).toBeTruthy();
}, 15_000);

test("a browser failure keeps the login page open and shows the translated error", async () => {
  vi.stubEnv("MODE", "native");
  fakeNetwork({});
  window.mediwiseNative = {
    platform: "android",
    getAppId: vi.fn(),
    openBrowser: vi.fn().mockRejectedValue(new Error("unavailable")),
  };
  await renderApp("/login", { signedIn: false });
  const name = messages.en.auth.fields.forgotPassword;
  await userEvent.click(await screen.findByRole("link", { name }));
  expect(await screen.findByText(messages.en.auth.errorFallback)).toBeTruthy();
  expect(screen.getByTestId("auth-password")).toBeTruthy();
});

test.each([
  ["native", "ios", false],
  ["native", "android", true],
  ["production", "ios", true],
] as const)(
  "login in %s mode with an %s bridge shows Google = %s",
  async (mode, platform, visible) => {
    vi.stubEnv("MODE", mode);
    window.mediwiseNative = { platform, getAppId: vi.fn(), openBrowser: vi.fn() };
    fakeNetwork({});
    await renderApp("/login", { signedIn: false });
    await screen.findByTestId("auth-password");
    const button = screen.queryByRole("button", { name: messages.en.auth.google.continue });
    expect(Boolean(button)).toBe(visible);
  },
);

test.each([
  { outcome: "fails", locale: "en", skip: "Skip to content" },
  { outcome: "loads", locale: "hi", skip: "सीधे सामग्री पर जाएँ" },
] as const)(
  "the first signed-in shell uses $locale when the Hindi catalog $outcome",
  async ({ outcome, locale, skip }) => {
    const requests = familyNetwork({
      "POST /auth/v1/token": () => ({
        access_token: "test-access-token",
        refresh_token: "test-refresh-token",
        expires_in: 3600,
        token_type: "bearer",
        user: { id: "u1", email: "asha@example.com", user_metadata: { locale: "hi" } },
      }),
    });
    await renderApp("/login?next=%2Fsettings", { signedIn: false });
    await userEvent.type(await screen.findByTestId("auth-email"), "asha@example.com");
    await userEvent.type(screen.getByTestId("auth-password"), "password");
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.doMock("@/config/messages/hi", async (importOriginal) => {
      await pending;
      if (outcome === "fails") throw new Error("offline");
      return importOriginal();
    });
    const renders: string[] = [];
    const observer = new MutationObserver(() => {
      const link = document.querySelector('a[href="#content"]');
      if (link) renders.push(link.textContent ?? "");
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    try {
      await userEvent.click(screen.getByTestId("auth-submit"));
      await vi.waitFor(() =>
        expect(requests.some(({ path }) => path.startsWith("/auth/v1/token"))).toBe(true),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const signIn = requests.findIndex(({ path }) => path.startsWith("/auth/v1/token"));
      expect(signIn).toBeGreaterThanOrEqual(0);
      expect(requests.slice(signIn).some(({ path }) => path === "/me")).toBe(false);
      expect(renders).toEqual([]);
      release();
      await screen.findByTestId("app-top-bar");
      expect(document.documentElement.lang).toBe(locale);
      expect(renders[0]).toBe(skip);
      expect(new Set(renders)).toEqual(new Set([skip]));
    } finally {
      release();
      vi.doUnmock("@/config/messages/hi");
      observer.disconnect();
    }
  },
  15_000,
);

test("an unreadable Google settings response shows the sign-in error", async () => {
  fakeNetwork({ "GET /auth/v1/settings": () => new Response(null, { status: 204 }) });
  await renderApp("/login", { signedIn: false });
  await userEvent.click(
    await screen.findByRole("button", { name: messages.en.auth.google.continue }),
  );
  expect(await screen.findByText(messages.en.auth.errorFallback)).toBeTruthy();
});

test("the login address and history forget the Ask question but keep its report", async () => {
  const report = "00000000-0000-4000-8000-0000000000c1";
  fakeNetwork({ "GET /health": () => ({}) });
  await renderApp(`/ask?q=SampleText+PrivateWord&report=${report}`, { signedIn: false });
  await screen.findByTestId("auth-password");
  expect(location.pathname).toBe("/login");
  expect(location.href).not.toMatch(/SampleText|PrivateWord/);
  expect(JSON.stringify(history.state)).not.toMatch(/SampleText|PrivateWord/);
  expect(new URLSearchParams(location.search).get("next")).toBe(`/ask?report=${report}`);
}, 15_000);
