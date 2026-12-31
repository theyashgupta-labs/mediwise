/** @vitest-environment jsdom */
import { lazyRouteComponent } from "@tanstack/react-router";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { router } from "@/app/router";
import { setLocale } from "@/common/hooks/use-locale";
import { queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
import { formatCount } from "@/config/messages/locales";
import {
  familyNetwork,
  fakeNetwork,
  me,
  memberProfile,
  problem,
  renderApp,
  resetApp,
  selfProfile,
} from "@/test/render-app";

const checkSession = vi.hoisted(() => vi.fn<() => Promise<void>>());
const forget = vi.hoisted(() => vi.fn<() => void>());

vi.mock("@/lib/supabase", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/supabase")>();
  const { auth } = original.supabase;
  checkSession.mockImplementation(async () => {
    await auth.getSession();
  });
  forget.mockImplementation(auth.forgetRefreshFailure.bind(auth));
  auth.forgetRefreshFailure = forget;
  return original;
});

/** Each test renders the whole app, and the first one loads its route, which can pass 5 s on a loaded 8 GB Mac. */
vi.setConfig({ testTimeout: 15_000 });

afterEach(() => {
  vi.restoreAllMocks();
  resetApp();
});

test("the tab title follows navigation from Home to Reports", async () => {
  familyNetwork();
  const { navigate } = await renderApp("/");
  await waitFor(() => expect(document.title).toBe("Home · MediWise"));
  await navigate("/reports");
  await waitFor(() => expect(document.title).toBe("Reports · MediWise"));
});

test("switching to Hindi translates the tab title without navigation", async () => {
  familyNetwork({
    "PUT /auth/v1/user": (request) => ({ id: me.userId, user_metadata: request.body }),
  });
  await renderApp("/");
  await waitFor(() => expect(document.title).toBe("Home · MediWise"));
  await act(async () => {
    await setLocale("hi");
  });
  expect(location.pathname).toBe("/");
  expect(document.title).toBe("होम · MediWise");
});

test("report and marker tab titles omit private names and route parameters", async () => {
  const id = "00000000-0000-4000-8000-0000000000c1";
  const path = `/reports/${id}`;
  const title = "Winter panel";
  const name = "Sample hormone";
  familyNetwork({
    [`GET ${path}`]: () => ({
      id,
      profileId: selfProfile.id,
      status: "failed",
      createdAt: "2026-08-04T12:00:00Z",
      header: { title, collectedAt: null },
      labs: [],
      links: [],
      files: { otherDocuments: [], images: [], duplicates: [], identityRemoved: false },
    }),
    [`GET ${path}/markers/tsh`]: () => ({
      report: { id, title },
      profile: selfProfile,
      marker: { markerKey: "tsh", name, value: null, status: "unknown" },
      watchRange: null,
      calibratedSource: null,
      history: [],
      knowledge: { whatItIs: "Sample.", whyItMatters: "Sample.", whatMovesIt: "Sample." },
      sources: [],
      followUps: [],
      previous: null,
      next: null,
    }),
  });
  const { navigate } = await renderApp(path);
  await screen.findAllByTitle(title);
  expect(document.title).toBe("Report · MediWise");
  await navigate(`${path}/markers/tsh`);
  await screen.findAllByTitle(name);
  expect(document.title).toBe("Marker · MediWise");
});

test.each(["/unknown-page", "/admin", "/settings/foo"])(
  "a 404 at %s restores the plain tab title",
  async (path) => {
    familyNetwork({ "GET /admin/failed-reports": () => problem(404, "Not Found") });
    const { navigate } = await renderApp("/");
    await waitFor(() => expect(document.title).toBe("Home · MediWise"));
    await navigate(path);
    await screen.findByRole("heading", { name: "We could not find this page" });
    expect(document.title).toBe("MediWise");
  },
);

test("signing out restores the plain tab title on login", async () => {
  familyNetwork({ "POST /auth/v1/logout": () => new Response(null, { status: 204 }) });
  await renderApp("/settings");
  await waitFor(() => expect(document.title).toBe("Settings · MediWise"));
  await userEvent.click(await screen.findByTestId("profile-menu"));
  await userEvent.click(await screen.findByTestId("sign-out"));
  await screen.findByTestId("auth-password");
  expect(document.title).toBe("MediWise");
});

describe.each(["en", "hi"] as const)("the shell in %s", (locale) => {
  const t = messages[locale];

  test("a sign-in outage keeps Settings visible and retry reloads the page data", async () => {
    const detail =
      locale === "hi"
        ? "हम आपके सत्र की जाँच नहीं कर पा रहे हैं। बाद में फिर कोशिश करें।"
        : "We cannot check your session. Try again later.";
    const body = { title: "Service Unavailable", code: "sign_in_unavailable", detail };
    const outage = () => new Response(JSON.stringify(body), { status: 503 });
    fakeNetwork({ "GET /me": outage, "GET /profiles": outage });
    await renderApp("/settings", { locale });

    const message = await screen.findByText(detail);
    expect(await screen.findByRole("heading", { level: 1, name: t.settings.title })).toBeTruthy();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const alert = screen.getAllByRole("alert").find((node) => node.contains(message));
    if (!alert) throw new Error("Missing sign-in alert");
    const requests = familyNetwork();
    forget.mockClear();
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
    const invalidateRouter = vi.spyOn(router, "invalidate");
    await userEvent.click(within(alert).getByRole("button", { name: t.common.retry }));
    expect(forget).toHaveBeenCalledOnce();
    expect(forget).toHaveBeenCalledBefore(invalidateQueries);
    expect(forget).toHaveBeenCalledBefore(invalidateRouter);
    expect(invalidateQueries).toHaveBeenCalled();
    expect(invalidateRouter).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText(detail)).toBeNull());
    await waitFor(() => expect(requests.map((request) => request.path)).toContain("/me"));
    expect(location.pathname).toBe("/settings");
  });

  test("offline, the shell shows the offline state and no page content", async () => {
    const onLine = vi.spyOn(Navigator.prototype, "onLine", "get").mockReturnValue(false);
    fakeNetwork({ "GET /me": () => me, "GET /profiles": () => [selfProfile] });
    await renderApp("/settings", { locale });

    expect(
      await screen.findByRole("heading", { level: 1, name: t.shell.offline.title }),
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: t.settings.title })).toBeNull();

    onLine.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(await screen.findByRole("heading", { level: 1, name: t.settings.title })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: t.shell.offline.title })).toBeNull();
  });

  test("the top bar marks the active place and holds the four places, the upload link and the profile menu", async () => {
    familyNetwork();
    await renderApp("/trends", { locale });

    const bar = await screen.findByTestId("app-top-bar");
    const nav = within(bar).getByRole("navigation", { name: t.shell.mainNav });
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      t.shell.nav.home,
      t.shell.nav.reports,
      t.shell.nav.trends,
      t.shell.nav.profiles,
    ]);
    expect(links.filter((link) => link.getAttribute("aria-current") === "page")).toEqual([
      within(nav).getByRole("link", { name: t.shell.nav.trends }),
    ]);
    expect(within(bar).getByRole("link", { name: t.shell.upload }).getAttribute("href")).toBe(
      "/reports/upload",
    );
    expect(within(bar).getByTestId("profile-menu")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /sidebar/i })).toBeNull();
  });

  test("the top bar hides the upload link on the upload page", async () => {
    familyNetwork();
    await renderApp("/reports/upload", { locale });

    const bar = await screen.findByTestId("app-top-bar");
    expect(within(bar).queryByRole("link", { name: t.shell.upload })).toBeNull();
  });

  test("the profile menu holds every profile, Settings, the credits, the theme, the account and sign out", async () => {
    familyNetwork();
    await renderApp("/", { locale });

    await userEvent.click(await screen.findByTestId("profile-menu"));
    const menu = await screen.findByRole("menu");
    const profiles = within(menu).getAllByRole("menuitemradio");
    expect(profiles.map((item) => item.textContent)).toEqual([
      expect.stringContaining(selfProfile.name),
      expect.stringContaining(memberProfile.name),
    ]);
    expect(profiles[0]!.getAttribute("aria-checked")).toBe("true");
    expect(within(menu).getByRole("menuitem", { name: t.profiles.switcher.manage })).toBeTruthy();
    expect(within(menu).getByTestId("menu-settings").getAttribute("href")).toBe("/settings");
    const credits = within(menu).getByTestId("menu-credits");
    expect(credits.getAttribute("href")).toBe("/credits");
    expect(credits.textContent).toBe(`${t.shell.pages.credits}${formatCount(locale, me.credits)}`);
    expect(within(menu).getByTestId("menu-theme").textContent).toContain(t.me.menu.theme);
    expect(within(menu).getByText(me.email)).toBeTruthy();
    expect(within(menu).getByTestId("sign-out").textContent).toBe(t.me.menu.signOut);
  });

  test("the theme submenu in the profile menu changes the theme", async () => {
    familyNetwork();
    await renderApp("/", { locale });

    await userEvent.click(await screen.findByTestId("profile-menu"));
    (await screen.findByTestId("menu-theme")).focus();
    await userEvent.keyboard("{ArrowRight}");
    await userEvent.click(await screen.findByRole("menuitemradio", { name: t.me.menu.dark }));
    expect(localStorage.getItem("theme")).toBe("dark");
  });

  test("the top bar drops its at-top state once the page scrolls away from the top", async () => {
    let report: (entries: { isIntersecting: boolean }[]) => void = () => undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: typeof report) {
          report = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    familyNetwork();
    await renderApp("/", { locale });

    const bar = await screen.findByTestId("app-top-bar");
    expect(bar.hasAttribute("data-at-top")).toBe(true);
    act(() => report([{ isIntersecting: false }]));
    expect(bar.hasAttribute("data-at-top")).toBe(false);
    act(() => report([{ isIntersecting: true }]));
    expect(bar.hasAttribute("data-at-top")).toBe(true);
  });
});

test.each([
  { status: 429, respond: () => problem(429) },
  { status: 540, respond: () => problem(540, "Project paused") },
])(
  "a $status on refresh after expiry closes the profile sheet and keeps the session for retry",
  async ({ status, respond }) => {
    familyNetwork({
      [`GET /profiles/${selfProfile.id}/episodes`]: () => ({ episodes: [] }),
    });
    await renderApp("/profiles");
    const edit = await screen.findByRole("button", { name: `Edit ${memberProfile.name}` });
    await userEvent.click(edit);
    const sheet = await screen.findByRole("dialog", { name: "Edit profile" });
    expect(within(sheet).getByDisplayValue(memberProfile.name)).toBeTruthy();
    const birth = memberProfile.dateOfBirth ?? "";
    expect(within(sheet).getByDisplayValue(birth)).toBeTruthy();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    const key = "sb-localhost-auth-token";
    const session = JSON.parse(localStorage.getItem(key) ?? "null");
    const expired = JSON.stringify({
      ...session,
      refresh_token: `refresh-${status}`,
      expires_at: 1,
    });
    localStorage.setItem(key, expired);
    fakeNetwork({
      "POST /auth/v1/token": respond,
      "GET /me": () => problem(401),
      "GET /profiles": () => problem(401),
    });
    await act(async () => {
      await checkSession();
    });

    const message = await screen.findByText(messages.en.common.signInUnavailable);
    const alert = message.closest<HTMLElement>('[role="alert"]');
    if (!alert) throw new Error("The outage message has no alert.");
    expect(within(alert).getByRole("button", { name: messages.en.common.retry })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Edit profile" })).toBeNull();
    expect(screen.queryByDisplayValue(memberProfile.name)).toBeNull();
    expect(screen.queryByDisplayValue(birth)).toBeNull();
    expect(location.pathname).toBe("/profiles");
    expect(localStorage.getItem(key)).toBe(expired);
  },
);

test("reconnecting forgets the cached refresh failure before rerunning the guards", async () => {
  familyNetwork();
  await renderApp("/settings");
  await screen.findByTestId("app-top-bar");
  forget.mockClear();
  const invalidate = vi.spyOn(router, "invalidate");
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    await invalidate.mock.results[0]?.value;
  });
  expect(forget).toHaveBeenCalledOnce();
  expect(invalidate).toHaveBeenCalled();
  expect(forget).toHaveBeenCalledBefore(invalidate);
});

test("the shell opens the profile tooltip on hover", async () => {
  familyNetwork();
  await renderApp("/settings");
  const trigger = await screen.findByTestId("profile-menu");
  await userEvent.hover(trigger);
  expect(await screen.findByRole("tooltip")).toBeTruthy();
  expect(trigger.getAttribute("data-state")).toBe("delayed-open");
});

test.each([
  ["invalid", 204],
  ["deleted account", 403],
] as const)("a 401 clears the session and opens login for a token marked %s", async (_, status) => {
  fakeNetwork({
    "GET /me": () => problem(401, "Unauthorized"),
    "POST /auth/v1/logout": () => new Response(null, { status }),
    "GET /profiles": () => [selfProfile],
  });
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  await renderApp("/settings");
  await screen.findByTestId("auth-password");
  const tokens = fetchSpy.mock.calls
    .map(([input, init]) => new Request(input, init))
    .filter((request) => new URL(request.url).pathname === "/me")
    .map((request) => request.headers.get("Authorization"));
  expect(tokens).toContain("Bearer test-access-token");
  expect(localStorage.getItem("sb-localhost-auth-token")).toBeNull();
  expect(location.pathname).toBe("/login");
});

test("sign-out clears the cache when the login page fails to load", async ({ onTestFinished }) => {
  familyNetwork({ "POST /auth/v1/logout": () => new Response(null, { status: 204 }) });
  await renderApp("/settings");
  await userEvent.click(await screen.findByTestId("profile-menu"));

  const login = router.routesById["/_auth/login"];
  const original = login.options.component;
  const importLogin = vi
    .fn<() => Promise<{ default: () => null }>>()
    .mockRejectedValue(new TypeError("Failed to fetch dynamically imported module"));
  login.update({ ...login.options, component: lazyRouteComponent(importLogin) });
  onTestFinished(() => {
    login.update({ ...login.options, component: original });
  });

  queryClient.setQueryData(["private-record"], { id: "sample-report" });
  await userEvent.click(await screen.findByTestId("sign-out"));
  await waitFor(() => expect(importLogin).toHaveBeenCalled());
  await waitFor(() => expect(queryClient.getQueryCache().getAll()).toEqual([]));
});
