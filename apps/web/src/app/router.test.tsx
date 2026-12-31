/** @vitest-environment jsdom */
import { policyVersion } from "@mediwise/shared";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { useCrumbLabel, useCrumbLabels } from "@/common/hooks/use-crumb-label";
import { getLocale, setLocale, useLocaleSaveError } from "@/common/hooks/use-locale";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { startNewAccount } from "@/common/utils/account-generation";
import { messages } from "@/config/messages";
import { queryClient } from "@/config/query-client";
import { supabase } from "@/lib/supabase";
import { meQuery } from "@/modules/me";
import { messages as testMessages } from "@/test/messages";
import {
  fakeNetwork,
  familyNetwork,
  me,
  memberProfile,
  never,
  problem,
  renderApp,
  selfProfile,
} from "@/test/render-app";
import { router, showStartupLoading } from "./router";
import { routeTree } from "@/routeTree.gen";

const token = "a".repeat(43);

const shared = {
  expiresAt: "2026-10-20T06:00:00.000Z",
  person: { firstName: "Arjun", age: 36 },
  report: {
    header: {
      title: "1 Sep 2026 · blood panel (24 markers)",
      labName: "Made-up Labs",
      collectedAt: "2026-09-01",
      reportedAt: null,
    },
    labs: ["Made-up Labs"],
    moveFirst: [],
    patterns: [],
    findings: [],
    settled: [],
    doctorQuestions: ["Should I repeat the HbA1c test in three months?"],
    categories: [],
    derived: [],
    unmapped: [],
    studies: [],
    files: { images: [] },
  },
  previous: null,
};

async function renderSharePage(seed: (client: QueryClient) => void) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed(queryClient);
  const router = createRouter({
    routeTree,
    isServer: true,
    history: createMemoryHistory({ initialEntries: [`/share/${token}`] }),
  });
  await router.load();
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

test("the shared page renders the export without a session", async () => {
  expect((await supabase.auth.getSession()).data.session).toBeNull();

  const html = await renderSharePage((client) =>
    client.setQueryData(["reports", "shared", token], shared),
  );

  expect(html).toContain('<meta name="robots" content="noindex, nofollow"/>');
  expect(html).toContain('data-theme="light"');
  expect(html).toContain("This link ends on 20 Oct 2026.");
  expect(html).toContain("Arjun");
  expect(html).toContain("36 years");
  expect(html).not.toContain("Date of birth");
  expect(html).toContain("Should I repeat the HbA1c test in three months?");
  expect(html).toContain("It does not replace a doctor.");
  expect(html).not.toContain("<nav");
  expect(html).toContain('data-testid="export-download-pdf"');
  expect(html).toContain("Download PDF");
});

const auth = vi.hoisted(() => {
  type Session = { user: { id: string; user_metadata: { locale: string } } } | null;
  let session: Session = null;
  let error: Error | null = null;
  const outages = new Set<() => void>();
  const listeners = new Set<(event: string, session: Session) => void>();
  return {
    sessionStorageKey: "sb-localhost-auth-token",
    getSession: async () => ({ data: { session }, error }),
    onRefreshOutage(listener: () => void) {
      outages.add(listener);
      return () => outages.delete(listener);
    },
    expireDuringOutage() {
      session = null;
      error = Object.assign(new Error(), { name: "AuthRetryableFetchError" });
      outages.forEach((listener) => listener());
    },
    async signInWithPassword() {
      this.enter("B");
      return { data: { session }, error: null };
    },
    forgetRefreshFailure: vi.fn(),
    cancelCallbackExchange: vi.fn(),
    updateUser: vi.fn(async () => ({ error: null })),
    onAuthStateChange(listener: (event: string, session: Session) => void) {
      listeners.add(listener);
      return { data: { subscription: { unsubscribe: () => listeners.delete(listener) } } };
    },
    reset() {
      session = null;
      error = null;
    },
    store(id: string | null) {
      session = id ? { user: { id, user_metadata: { locale: "en" } } } : null;
    },
    enter(id: string | null, event = id ? "SIGNED_IN" : "SIGNED_OUT") {
      this.store(id);
      for (const listener of listeners) listener(event, session);
    },
  };
});

vi.mock("@/lib/supabase", () => ({ supabase: { auth } }));

const startTransitionWithoutProvider = router.startTransition;

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  for (const { id } of toast.getToasts()) toast.dismiss(id);
  router.startTransition = startTransitionWithoutProvider;
  vi.unstubAllGlobals();
  localStorage.removeItem(auth.sessionStorageKey);
  if (document.documentElement.style.opacity === "0") {
    auth.reset();
    pageTransition("pageshow");
    await vi.waitFor(() => expect(document.documentElement.style.opacity).toBe(""));
  } else if (
    (await auth.getSession()).data.session ||
    document.body.hasAttribute("data-account-paused")
  ) {
    await signOut();
  }
  auth.reset();
  startNewAccount();
  document.documentElement.style.opacity = "";
  signInUnavailable.set(undefined);
  queryClient.clear();
});

async function signOut() {
  queryClient.setQueryData(["owner"], "A");
  expect(queryClient.getQueryData(["owner"])).toBe("A");
  auth.enter(null);
  await vi.waitFor(() => expect(queryClient.getQueryState(["owner"])).toBeUndefined(), {
    timeout: 4000,
  });
  expect(router.state.location.pathname).toBe("/login");
  expect((await auth.getSession()).data.session).toBeNull();
}

test.each(["sign-out", "account language adopted", "successful save", "failure after sign-out"])(
  "the language save warning is clear after %s",
  async (event) => {
    auth.enter("A");
    const { result } = renderHook(useLocaleSaveError);
    let failSave = () => {};
    const pending = new Promise<never>((_, reject) => {
      failSave = () => reject(new Error("Update unavailable"));
    });
    auth.updateUser.mockClear().mockReturnValueOnce(pending);
    await act(async () => {
      const save = setLocale("hi");
      await vi.waitFor(() => expect(auth.updateUser).toHaveBeenCalled());
      if (event === "failure after sign-out") await signOut();
      failSave();
      await save;
    });

    if (event === "failure after sign-out") {
      expect(getLocale()).toBe("hi");
    } else {
      expect(result.current).toBe(messages.hi.common.localeSaveError);
      if (event === "sign-out") await act(signOut);
      if (event === "account language adopted") {
        act(() => auth.enter("A"));
        expect(getLocale()).toBe("en");
      }
      if (event === "successful save") {
        await act(async () => {
          await setLocale("hi");
        });
      }
    }
    expect(result.current).toBeUndefined();
  },
);

function delayedMutation(response: object) {
  let release!: () => void;
  const pending = new Promise<object>((resolve) => {
    release = () => resolve(response);
  });
  const handler = vi.fn(() => pending);
  return {
    handler,
    async waitForRequest() {
      await waitFor(() => expect(handler).toHaveBeenCalledOnce());
      const mutation = queryClient.getMutationCache().find({ status: "pending" });
      if (!mutation) throw new Error("Expected a pending mutation");
      return async () => {
        release();
        await vi.waitFor(() => expect(mutation.state.status).not.toBe("pending"));
      };
    },
  };
}

async function loadUploadSession(id: string) {
  await screen.findByRole("heading", { name: testMessages.en.reports.upload.title });
  act(() => auth.enter(id, "INITIAL_SESSION"));
}

test.each(["sign-out", "direct switch", "same account"])(
  "a delayed consent answer applies only to the account that agreed (%s)",
  async (scenario) => {
    auth.enter("A");
    const post = delayedMutation({ policyVersion, consents: [], missing: [] });
    let missing = ["health_data"];
    familyNetwork({
      "GET /me/consents": () => ({ policyVersion, consents: [], missing }),
      "POST /me/consents": post.handler,
    });
    const { navigate } = await renderApp("/reports/upload", { signedIn: false });
    await loadUploadSession("A");
    await userEvent.click(await screen.findByTestId("consent-health_data"));
    await userEvent.click(screen.getByTestId("consent-submit"));
    const answer = await post.waitForRequest();

    if (scenario === "same account") {
      await act(answer);
      expect(await screen.findByTestId("upload-input")).toBeTruthy();
      return;
    }
    missing = ["terms", "health_data"];
    if (scenario === "sign-out") {
      act(() => auth.enter(null));
      await screen.findByTestId("auth-password");
      act(() => auth.enter("B"));
    } else {
      await navigate("/reports");
      await screen.findByText(testMessages.en.reports.list.emptyTitle);
      const reload = vi.fn();
      const originalLocation = location;
      vi.stubGlobal("location", { ...location, reload });
      act(() => auth.enter("B"));
      expect(reload).toHaveBeenCalledOnce();
      vi.stubGlobal("location", originalLocation);
    }
    await act(answer);
    if (scenario === "direct switch") {
      await navigate("/reports/upload");
      await expect(queryClient.fetchQuery(meQuery)).rejects.toMatchObject({
        name: "AccountChangedError",
      });
      expect(screen.queryByTestId("upload-input")).toBeNull();
      act(() => auth.enter(null));
      await screen.findByTestId("auth-password");
      act(() => auth.enter("B"));
    }
    await navigate("/reports/upload");
    await loadUploadSession("B");
    expect(await screen.findByTestId("consent-terms")).toBeTruthy();
    expect(screen.queryByTestId("upload-input")).toBeNull();
  },
  15_000,
);

test("a data export that arrives after another account signs in does not download", async () => {
  auth.enter("A");
  const createObjectURL = vi.fn(() => "blob:export");
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL }));
  const download = delayedMutation({ me, files: [] });
  familyNetwork({ "GET /me/export": download.handler });
  await renderApp("/settings", { signedIn: false });
  const data = messages.en.settings.data;
  await userEvent.click(
    await screen.findByRole("button", { name: data.download, description: data.downloadHint }),
  );
  const answer = await download.waitForRequest();
  act(() => auth.enter(null));
  await screen.findByTestId("auth-password");
  act(() => auth.enter("B"));
  await act(answer);
  expect(createObjectURL).not.toHaveBeenCalled();
}, 15_000);

function shareStorage() {
  const forms = new Map<string, FormData>();
  vi.stubGlobal("caches", {
    match: async (key: string, options: { cacheName: string }) => {
      const form = forms.get(options.cacheName);
      if (key === "/share-target/files" && form) return { formData: async () => form };
    },
    delete: async (name: string) => forms.delete(name),
  });
  return {
    share(name: string, sharedAt?: number) {
      const form = new FormData();
      if (sharedAt !== undefined) form.set("sharedAt", String(sharedAt));
      form.append("files", new File(["Sample panel"], name, { type: "application/pdf" }));
      forms.set("mediwise-share", form);
    },
    names: () => [...forms.keys()],
  };
}

function changeStorage(newValue: string | null, key = auth.sessionStorageKey) {
  window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
}

test.each(["SIGNED_IN", "INITIAL_SESSION", "TOKEN_REFRESHED", "USER_UPDATED", "storage"])(
  "%s clears mounted and inactive data only when the account changes",
  async (event) => {
    const enter = (id: string) => {
      if (event === "storage") changeStorage(JSON.stringify({ user: { id } }));
      else auth.enter(id, event);
    };
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    auth.enter("A", "INITIAL_SESSION");
    reload.mockClear();
    const storage = shareStorage();
    storage.share("sample.pdf", Date.now());
    signInUnavailable.set("Try later.");
    renderHook(() => useCrumbLabel("/reports/a", "Sample panel")).unmount();
    const queryKey = ["mounted"];
    queryClient.setQueryData(queryKey, "A");
    queryClient.setQueryData(["inactive"], "A");
    let finish!: (value: string) => void;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: () => pending,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      const refresh = observer.refetch();
      changeStorage("{");
      changeStorage(null, "other");
      enter("A");
      expect(reload).not.toHaveBeenCalled();
      expect(observer.getCurrentResult().data).toBe("A");
      expect(queryClient.getQueryData(["inactive"])).toBe("A");
      expect(storage.names()).toEqual(["mediwise-share"]);
      expect(signInUnavailable.get()).toBe("Try later.");
      expect(renderHook(useCrumbLabels).result.current.get("/reports/a")).toBe("Sample panel");
      fakeReloadClock();
      toast.success("Private name");
      act(() => enter("B"));
      expect(toast.getToasts()).toEqual([]);
      expect(reload).toHaveBeenCalledOnce();
      expect(observer.getCurrentResult().data).toBeUndefined();
      expect(queryClient.getQueryData(["inactive"])).toBeUndefined();
      expect(renderHook(useCrumbLabels).result.current.size).toBe(0);
      expect(signInUnavailable.get()).toBeUndefined();
      expect(storage.names()).toEqual([]);
      finish("late A");
      await refresh;
      expect(observer.getCurrentResult().data).toBeUndefined();
      expect(queryClient.getQueryState(queryKey)).toBeUndefined();
    } finally {
      unsubscribe();
    }
  },
);

test.each([
  ["/ask?q=Sample+question", true],
  ["/reset-password", false],
  ["/auth/callback?next=%2Freports", false],
  [`/share/${token}`, false],
  ["/reports/r1", false],
] as const)("an account switch on %s clears only the Ask destination", (path, replaceAsk) => {
  const storage = shareStorage();
  const reload = vi.fn(() => storage.names());
  const replace = vi.fn(() => storage.names());
  const url = new URL(path, location.href);
  vi.stubGlobal("location", { pathname: url.pathname, search: url.search, reload, replace });
  auth.enter("A");
  reload.mockClear();
  replace.mockClear();
  storage.share("sample.pdf", Date.now());
  fakeReloadClock();
  auth.enter("B");
  expect(replaceAsk ? replace : reload).toHaveReturnedWith([]);
  if (replaceAsk) {
    expect(replace).toHaveBeenCalledExactlyOnceWith("/ask");
    expect(reload).not.toHaveBeenCalled();
  } else {
    expect(reload).toHaveBeenCalledOnce();
    expect(replace).not.toHaveBeenCalled();
  }
});

function fakeReloadClock() {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
  });
}

function pageTransition(type: "pagehide" | "pageshow", persisted = true) {
  const event = new Event(type);
  Object.defineProperty(event, "persisted", { value: persisted });
  window.dispatchEvent(event);
  return document.documentElement.style.opacity;
}

function toastsAtReveal() {
  let names: (string | null)[] | undefined;
  const observer = new MutationObserver(() => {
    if (document.documentElement.style.opacity !== "") return;
    names = Array.from(
      document.querySelectorAll("[data-sonner-toast]"),
      (node) => node.textContent,
    );
    observer.disconnect();
  });
  observer.observe(document.documentElement, { attributeFilter: ["style"] });
  onTestFinished(() => observer.disconnect());
  return () => names;
}

test("signing out without a restore keeps the account deletion confirmation", async () => {
  auth.enter("A");
  familyNetwork();
  await renderApp("/reports", { signedIn: false });
  await screen.findByText(testMessages.en.reports.list.emptyTitle);
  const confirmation = "We deleted your account.";
  act(() => {
    toast.success(confirmation, { id: "account-deleted", duration: Infinity });
    toast.success("We added Sample", { duration: Infinity });
  });
  await screen.findByText(confirmation);
  act(() => auth.enter(null));
  await screen.findByTestId("auth-password");
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  expect(screen.getByText(confirmation)).toBeTruthy();
  await waitFor(() => expect(screen.queryByText("We added Sample")).toBeNull());
}, 15_000);

test.each(["removed", "removed before two restores", "malformed", "missing user", "blocked"])(
  "a cached account stays hidden until login when the session is %s",
  async (state) => {
    auth.enter("A");
    familyNetwork({
      "GET /reports": () => ({
        items: [
          {
            id: "sample",
            status: "done",
            title: "Sample panel",
            fileNames: [],
            createdAt: "2026-08-04T12:00:00Z",
            collectedAt: null,
          },
        ],
        nextCursor: null,
      }),
    });
    await renderApp("/reports", { signedIn: false });
    await screen.findByText("Sample panel");
    localStorage.setItem(auth.sessionStorageKey, JSON.stringify({ user: { id: "A" } }));
    const storage = shareStorage();
    storage.share("sample.pdf", Date.now());
    queryClient.setQueryData(["owner"], "A");
    expect(pageTransition("pagehide")).toBe("0");
    const revealed = state === "removed" ? toastsAtReveal() : undefined;
    auth.reset();
    if (state === "malformed") localStorage.setItem(auth.sessionStorageKey, "{");
    if (state === "missing user") localStorage.setItem(auth.sessionStorageKey, "{}");
    if (state.startsWith("removed")) localStorage.removeItem(auth.sessionStorageKey);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = vi.spyOn(auth, "getSession").mockImplementation(async () => {
      await pending;
      return { data: { session: null }, error: null };
    });
    const read = vi.spyOn(Storage.prototype, "getItem");
    if (state === "blocked") {
      read.mockImplementationOnce(() => {
        throw new Error("Storage unavailable");
      });
    }
    try {
      act(() => {
        expect(pageTransition("pageshow")).toBe("0");
        expect(queryClient.getQueryData(["owner"])).toBeUndefined();
        expect(storage.names()).toEqual([]);
      });
      await waitFor(() => expect(session).toHaveBeenCalled());
      if (state === "removed") {
        act(() => {
          toast("Late private name A", { duration: Infinity });
        });
        await screen.findByText("Late private name A");
      }
      if (state === "removed before two restores") {
        act(() => {
          expect(pageTransition("pagehide")).toBe("0");
          expect(pageTransition("pageshow")).toBe("0");
        });
      }
      expect(document.documentElement.style.opacity).toBe("0");
      expect(screen.queryByTestId("auth-password")).toBeNull();
    } finally {
      read.mockRestore();
      session.mockRestore();
      release();
    }
    await screen.findByTestId("auth-password");
    expect(router.state.location.pathname).toBe("/login");
    await waitFor(() => expect(document.documentElement.style.opacity).toBe(""));
    if (revealed) expect(revealed()).toEqual([]);
    expect(screen.queryByText("Sample panel")).toBeNull();
    expect(queryClient.getQueryState(["owner"])).toBeUndefined();
  },
  15_000,
);

test.each(["/reports", "/ask", "signed out", "switched again"])(
  "a stalled account change opens login safely after restore (%s)",
  async (scenario) => {
    const path = scenario === "/ask" ? "/ask" : "/reports";
    const title = "Private panel A";
    auth.enter("A");
    familyNetwork({
      "GET /dashboard": never,
      "GET /dashboard/family": never,
      "GET /me": () => ({
        ...me,
        questionsLeft: 12,
        assistant: { ...me.assistant, enabled: true },
      }),
      "GET /reports": () => ({
        items: [
          {
            id: "sample",
            status: "done",
            title,
            fileNames: [],
            createdAt: "2026-08-04T12:00:00Z",
            collectedAt: null,
          },
        ],
        nextCursor: null,
      }),
      [`GET /profiles/${selfProfile.id}/questions`]: () => [
        {
          id: "sample",
          question: title,
          focusReportId: null,
          createdAt: "2026-10-13T10:00:00.000Z",
          refusalKind: null,
          sentences: [],
          copy: null,
          flagged: false,
        },
      ],
    });
    await renderApp(path, { signedIn: false });
    await screen.findByText(title);
    act(() => {
      toast("Private name A", { duration: Infinity });
    });
    await screen.findByText("Private name A");
    const original = location;
    const reload = vi.fn();
    const replace = vi.fn();
    vi.stubGlobal("location", { ...location, pathname: path, reload, replace });
    expect(pageTransition("pagehide")).toBe("0");
    localStorage.setItem(auth.sessionStorageKey, JSON.stringify({ user: { id: "B" } }));
    const revealed = toastsAtReveal();
    fakeReloadClock();
    act(() => {
      expect(pageTransition("pageshow")).toBe("0");
      auth.enter("B");
      if (scenario === "switched again") toast("Private name B", { duration: Infinity });
    });
    if (path === "/ask") expect(replace).toHaveBeenCalledExactlyOnceWith("/ask");
    else expect(reload).toHaveBeenCalledOnce();
    if (scenario === "switched again") {
      act(() => {
        vi.advanceTimersByTime(5000);
        auth.enter("C");
      });
      expect(toast.getToasts()).toEqual([]);
    }
    act(() => {
      toast("Late private name A", { duration: Infinity });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9999 - 50);
    });
    expect(document.documentElement.style.opacity).toBe("0");
    expect(screen.queryByTestId("auth-password")).toBeNull();
    expect(screen.getByText("Late private name A")).toBeTruthy();
    vi.stubGlobal("location", original);
    act(() => {
      if (scenario === "signed out") auth.enter(null);
      vi.advanceTimersByTime(1);
    });
    vi.useRealTimers();
    const password = await screen.findByTestId("auth-password");
    await waitFor(() => expect(document.documentElement.style.opacity).toBe(""));
    expect(revealed()).toEqual([]);
    expect(getComputedStyle(password).visibility).toBe("visible");
    expect(router.state.location.pathname).toBe("/login");
    expect(window.location.pathname).toBe("/login");
    expect(screen.queryByText(title)).toBeNull();
    expect(screen.queryByText("Private name A")).toBeNull();
    expect(replace).toHaveBeenCalledTimes(path === "/ask" ? 1 : 0);
    if (scenario === "/reports") {
      expect((await auth.getSession()).data.session?.user.id).toBe("B");
      await userEvent.type(screen.getByTestId("auth-email"), "b@example.com");
      await userEvent.type(password, "password");
      await userEvent.click(screen.getByTestId("auth-submit"));
      await waitFor(() => expect(router.state.location.pathname).toBe("/"));
      await waitFor(() => expect(screen.queryByTestId("auth-password")).toBeNull());
    }
  },
  15_000,
);

test("a stalled reload in a visible tab offers one manual reload", async () => {
  auth.enter("A");
  familyNetwork();
  await renderApp("/reports", { signedIn: false });
  await screen.findByText(testMessages.en.reports.list.emptyTitle);
  const reload = vi.fn();
  vi.stubGlobal("location", { ...location, pathname: "/reports", reload });
  fakeReloadClock();
  await act(async () => {
    auth.enter("B");
    expect(document.body.hasAttribute("data-account-paused")).toBe(true);
    auth.enter("B", "TOKEN_REFRESHED");
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(reload).toHaveBeenCalledOnce();
  expect(document.documentElement.style.opacity).toBe("");
  expect(router.state.location.pathname).toBe("/reports");
  expect(screen.queryByTestId("auth-password")).toBeNull();
  expect(screen.getByText("Your account changed.")).toBeTruthy();
  const retry = screen.getByRole("button", { name: "Reload page" });
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(reload).toHaveBeenCalledOnce();
  act(() => retry.click());
  expect(reload).toHaveBeenCalledTimes(2);
}, 15_000);

test("a signed-in visit to login still redirects home", async () => {
  auth.enter("B");
  familyNetwork({ "GET /dashboard": never, "GET /dashboard/family": never });
  await renderApp("/login", { signedIn: false });
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  expect(screen.queryByTestId("auth-password")).toBeNull();
}, 15_000);

test("a cached account stays hidden through a reload for another account", async () => {
  const reload = vi.fn(() => document.documentElement.style.opacity);
  vi.stubGlobal("location", { ...location, pathname: "/reports", reload });
  auth.enter("A");
  reload.mockClear();
  const storage = shareStorage();
  storage.share("sample.pdf", Date.now());
  queryClient.setQueryData(["owner"], "A");
  expect(pageTransition("pagehide")).toBe("0");
  localStorage.setItem(auth.sessionStorageKey, JSON.stringify({ user: { id: "B" } }));
  fakeReloadClock();
  expect(pageTransition("pageshow")).toBe("0");
  expect(reload).toHaveBeenCalledOnce();
  expect(reload).toHaveReturnedWith("0");
  expect(pageTransition("pagehide")).toBe("0");
  expect(pageTransition("pageshow")).toBe("0");
  expect(reload).toHaveBeenCalledTimes(2);
  expect(reload).toHaveLastReturnedWith("0");
  expect(storage.names()).toEqual([]);
  expect(queryClient.getQueryState(["owner"])).toBeUndefined();
  await Promise.resolve();
  expect(document.documentElement.style.opacity).toBe("0");
});

test("a session held only in memory forces a fresh login as soon as navigation redirects", async () => {
  auth.enter("A");
  familyNetwork({ "GET /dashboard": never, "GET /dashboard/family": never });
  await renderApp("/reports", { signedIn: false });
  await screen.findByText(testMessages.en.reports.list.emptyTitle);
  const replace = vi.fn(() => ({
    path: router.state.location.pathname,
    opacity: document.documentElement.style.opacity,
  }));
  vi.stubGlobal("location", { ...location, replace });
  expect(pageTransition("pagehide")).toBe("0");
  localStorage.removeItem(auth.sessionStorageKey);
  act(() => {
    expect(pageTransition("pageshow")).toBe("0");
  });
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith("/login"));
  expect(replace).toHaveReturnedWith({ path: "/", opacity: "0" });
  expect(document.documentElement.style.opacity).toBe("0");
}, 15_000);

test.each(["same account", "no prior account"])(
  "a cached page with %s is visible immediately after restore",
  async (state) => {
    if (state === "no prior account") await signOut();
    else auth.enter("A");
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, pathname: "/reports", reload });
    queryClient.setQueryData(["retained"], "sample");
    expect(pageTransition("pagehide")).toBe("0");
    localStorage.setItem(auth.sessionStorageKey, JSON.stringify({ user: { id: "A" } }));
    expect(pageTransition("pageshow")).toBe("");
    await Promise.resolve();
    expect(document.documentElement.style.opacity).toBe("");
    expect(queryClient.getQueryData(["retained"])).toBe("sample");
    expect(reload).not.toHaveBeenCalled();
  },
);

test("ordinary page transitions leave the document opacity alone", () => {
  document.documentElement.style.opacity = "0.5";
  expect(pageTransition("pagehide", false)).toBe("0.5");
  expect(pageTransition("pageshow", false)).toBe("0.5");
});

test("removing the stored session signs out and forgets the last account", async () => {
  auth.enter("A");
  queryClient.setQueryData(["owner"], "A");
  const observer = new QueryObserver(queryClient, { queryKey: ["owner"], enabled: false });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    expect(observer.getCurrentResult().data).toBe("A");
    auth.reset();
    changeStorage(null);
    expect(observer.getCurrentResult().data).toBeUndefined();
    await vi.waitFor(() => expect(queryClient.getQueryState(["owner"])).toBeUndefined(), {
      timeout: 4000,
    });
    expect(router.state.location.pathname).toBe("/login");
  } finally {
    unsubscribe();
  }
  queryClient.setQueryData(["owner"], "signed out");
  auth.enter("B");
  expect(queryClient.getQueryData(["owner"])).toBe("signed out");
});

test("a mounted page empties without fetching again while sign-out opens login", async () => {
  auth.enter("A");
  const queryFn = vi.fn(async () => "A");
  const options = { queryKey: ["mounted"], queryFn };
  const observer = new QueryObserver(queryClient, options);
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe("A"));
    auth.enter(null);
    expect(observer.getCurrentResult().data).toBeUndefined();
    observer.setOptions(options);
    renderHook(() => useCrumbLabel("/reports/a", "Sample panel")).unmount();
    await vi.waitFor(() => expect(queryClient.getQueryState(options.queryKey)).toBeUndefined(), {
      timeout: 4000,
    });
    expect(router.state.location.pathname).toBe("/login");
    expect(queryFn).toHaveBeenCalledOnce();
    expect(renderHook(useCrumbLabels).result.current.size).toBe(0);
  } finally {
    unsubscribe();
  }
});

test("another tab signing in before login commits reloads and blocks the old view", async () => {
  auth.enter("A");
  familyNetwork();
  await renderApp("/reports", { signedIn: false });
  await screen.findByText(testMessages.en.reports.list.emptyTitle);
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  const requests = familyNetwork();
  const reload = vi.fn();
  vi.stubGlobal("location", { ...location, pathname: "/reports", reload });
  const unblock = router.history.block({
    blockerFn: ({ nextLocation }) => nextLocation.pathname === "/login",
  });
  try {
    act(() => {
      auth.store(null);
      changeStorage(null);
      auth.store("B");
      changeStorage(JSON.stringify({ user: { id: "B" } }));
    });
    expect(reload).toHaveBeenCalledOnce();
    await expect(queryClient.fetchQuery(meQuery)).rejects.toMatchObject({
      name: "AccountChangedError",
    });
    expect(router.state.location.pathname).toBe("/reports");
    expect(requests).toEqual([]);
  } finally {
    unblock();
  }
}, 15_000);

test("a restore while sign-out is opening login keeps the previous page hidden", async () => {
  auth.enter("A");
  familyNetwork();
  await renderApp("/reports", { signedIn: false });
  await screen.findByText(testMessages.en.reports.list.emptyTitle);
  act(() => {
    auth.enter(null);
    expect(pageTransition("pagehide")).toBe("0");
    expect(pageTransition("pageshow")).toBe("0");
  });
  await screen.findByTestId("auth-password");
  await waitFor(() => expect(document.documentElement.style.opacity).toBe(""));
}, 15_000);

test("login clears a removal toast released by the profile refetch during sign-out", async () => {
  auth.enter("A");
  const t = testMessages.en.profiles;
  let removed = false;
  const refetch = vi.fn(never);
  familyNetwork({
    "GET /profiles": () => (removed ? refetch() : [selfProfile, memberProfile]),
    [`GET /profiles/${selfProfile.id}/episodes`]: () => ({ episodes: [] }),
    [`DELETE /profiles/${memberProfile.id}`]: () => {
      removed = true;
      return new Response(null, { status: 204 });
    },
  });
  await renderApp("/profiles", { signedIn: false });
  await userEvent.click(
    await screen.findByRole("button", { name: t.card.remove(memberProfile.name) }),
  );
  await userEvent.click(await screen.findByRole("button", { name: t.remove.confirm }));
  await waitFor(() => expect(refetch).toHaveBeenCalled());
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const login = vi.spyOn(auth, "getSession").mockImplementation(async () => {
    await pending;
    return { data: { session: null }, error: null };
  });
  const message = t.page.removed(memberProfile.name);
  try {
    act(() => auth.enter(null));
    await screen.findByText(message);
  } finally {
    login.mockRestore();
    release();
  }
  await screen.findByTestId("auth-password");
  await waitFor(() => expect(screen.queryByText(message)).toBeNull());
}, 15_000);

test("resuming a paused account clears late private toasts", async () => {
  auth.enter("A");
  familyNetwork();
  const { navigate } = await renderApp("/reports", { signedIn: false });
  await screen.findByText(testMessages.en.reports.list.emptyTitle);
  const original = location;
  vi.stubGlobal("location", { ...location, reload: vi.fn() });
  act(() => {
    auth.enter("B");
    toast.success("Private name A", { duration: Infinity });
  });
  vi.stubGlobal("location", original);
  await navigate("/credits");
  await waitFor(() => expect(toast.getToasts()).toEqual([]));
}, 15_000);

test("a stalled switch from login back to login resumes the new account", async () => {
  familyNetwork();
  await renderApp("/login", { signedIn: false });
  await screen.findByTestId("auth-password");
  act(() => auth.enter("A"));
  const original = location;
  vi.stubGlobal("location", { ...location, reload: vi.fn() });
  fakeReloadClock();
  expect(pageTransition("pagehide")).toBe("0");
  localStorage.setItem(auth.sessionStorageKey, JSON.stringify({ user: { id: "B" } }));
  act(() => {
    expect(pageTransition("pageshow")).toBe("0");
    auth.enter("B");
  });
  vi.stubGlobal("location", original);
  act(() => {
    vi.advanceTimersByTime(10_000);
  });
  vi.useRealTimers();
  await waitFor(() => expect(document.documentElement.style.opacity).toBe(""));
  expect(router.state.location.pathname).toBe("/login");
  await expect(queryClient.fetchQuery(meQuery)).resolves.toMatchObject({ userId: me.userId });
}, 15_000);

test("sign-out clears the sign-in outage message", async () => {
  auth.enter("A");
  signInUnavailable.set("Try later.");
  expect(signInUnavailable.get()).toBe("Try later.");
  await signOut();
  expect(signInUnavailable.get()).toBeUndefined();
});

test("sign-out removes the pending report from the share cache", async () => {
  const storage = shareStorage();
  auth.enter("A");
  storage.share("A-private-panel.pdf", Date.now());
  expect(storage.names()).toEqual(["mediwise-share"]);
  await signOut();
  expect(storage.names(), "A-private-panel.pdf remains in Cache Storage").toEqual([]);
}, 10000);

test("the next account cannot take an unstamped report shared while signed out", async () => {
  const storage = shareStorage();
  auth.enter("A");
  await signOut();
  storage.share("signed-out-panel.pdf");
  expect(storage.names()).toEqual(["mediwise-share"]);
  auth.enter("B");
  expect((await auth.getSession()).data.session?.user.id).toBe("B");
  await vi.waitFor(() => expect(storage.names()).toEqual([]));
}, 10000);

test("the next account keeps a fresh report shared while signed out", async () => {
  const storage = shareStorage();
  auth.enter("A");
  await signOut();
  storage.share("signed-out-panel.pdf", Date.now());
  auth.enter("B");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(storage.names()).toEqual(["mediwise-share"]);
}, 10000);

test("sign-out removes the previous account's report title from breadcrumbs", async () => {
  const path = "/reports/owner-a";
  const title = "A private thyroid panel";
  auth.enter("A");
  const page = renderHook(() => useCrumbLabel(path, title));
  page.unmount();
  const before = renderHook(useCrumbLabels);
  expect(before.result.current.get(path)).toBe(title);
  before.unmount();
  await signOut();
  const after = renderHook(useCrumbLabels);
  expect(after.result.current.get(path)).toBeUndefined();
}, 10000);

test("a fresh share survives the initial session and sign-in", async () => {
  await signOut();
  const storage = shareStorage();
  storage.share("fresh.pdf", Date.now());
  auth.enter(null, "INITIAL_SESSION");
  auth.enter("B");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(storage.names()).toEqual(["mediwise-share"]);
});

test.each(["INITIAL_SESSION", "SIGNED_IN"])("%s removes an expired share", async (event) => {
  const storage = shareStorage();
  storage.share("expired.pdf", Date.now() - 600_001);
  auth.enter(event === "SIGNED_IN" ? "B" : null, event);
  await vi.waitFor(() => expect(storage.names()).toEqual([]));
});

test("an unknown URL shows a page heading and one link home", async () => {
  const app = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/unknown-page"] }),
    defaultNotFoundComponent: router.options.defaultNotFoundComponent,
  });
  render(<RouterProvider router={app} />);
  expect(
    await screen.findByRole("heading", { level: 1, name: "We could not find this page" }),
  ).toBeTruthy();
  expect(screen.getByText("The page does not exist, or your account cannot open it.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Go to Home" }).getAttribute("href")).toBe("/");
  expect(screen.getAllByRole("link")).toHaveLength(1);
});

function renderFailedRoute(message: string) {
  const app = createRouter({
    routeTree: createRootRoute({
      loader: () => {
        throw new Error(message);
      },
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    defaultErrorComponent: router.options.defaultErrorComponent,
  });
  render(<RouterProvider router={app} />);
}

test("a route error shows a page heading and a link home without error details", async () => {
  renderFailedRoute("Sample loader failure");
  expect(
    await screen.findByRole("heading", { level: 1, name: "We could not show this page" }),
  ).toBeTruthy();
  expect(screen.getByRole("link", { name: "Go to Home" }).getAttribute("href")).toBe("/");
  expect(screen.getAllByRole("link")).toHaveLength(1);
  expect(screen.queryByRole("paragraph")).toBeNull();
  expect(screen.queryByText(/Sample loader failure/)).toBeNull();
});

test("a chunk error gives the update message a page heading", async () => {
  renderFailedRoute("Failed to fetch dynamically imported module");
  expect(
    await screen.findByRole("heading", { level: 1, name: "MediWise has a new version." }),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();
});

function renderStartup(path: string) {
  const app = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  showStartupLoading(app);
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={app} />
    </QueryClientProvider>,
  );
  return app;
}

test.each(["/auth/callback", "/admin", "/credits"])("loading appears on cold %s", async (path) => {
  auth.enter("sample");
  const requests = fakeNetwork({ "GET /admin/failed-reports": never });
  const session = vi.spyOn(auth, "getSession");
  if (path !== "/admin") session.mockImplementation(() => new Promise(() => {}));
  try {
    renderStartup(path);
    if (path === "/admin") {
      await vi.waitFor(() =>
        expect(requests.some(({ path }) => path === "/admin/failed-reports")).toBe(true),
      );
    }
    const loading = await screen.findAllByText("Loading", {}, { timeout: 500 });
    expect(loading.length).toBeGreaterThan(0);
  } finally {
    session.mockRestore();
  }
});

const callbackPath = "/auth/callback?code=sample&next=%2Fprivacy#sample";
const callbackTimeoutMessage = "We could not complete sign-in in time.";
const callbackWaitMs = 15_000;

async function renderPhoneCallback(path = callbackPath, previousPath?: string) {
  vi.stubEnv("MODE", "native");
  window.mediwiseNative = { platform: "android", getAppId: vi.fn(), openBrowser: vi.fn() };
  auth.cancelCallbackExchange.mockClear();
  onTestFinished(() => {
    delete window.mediwiseNative;
    vi.unstubAllEnvs();
  });
  const initialEntries = previousPath ? [previousPath, path] : [path];
  const app = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries, initialIndex: initialEntries.length - 1 }),
  });
  await app.load();
  vi.useFakeTimers();
  type Result = Awaited<ReturnType<typeof auth.getSession>>;
  let finishExchange!: (result: Result) => void;
  const exchange = new Promise<Result>((resolve) => {
    finishExchange = resolve;
  });
  const session = vi.spyOn(auth, "getSession").mockReturnValueOnce(exchange);
  onTestFinished(() => session.mockRestore());
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={app} />
    </QueryClientProvider>,
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByRole("status").textContent).toBe("Loading");
  return { app, view, finishExchange, session };
}

function callbackResult(id?: string) {
  return {
    data: { session: id ? { user: { id, user_metadata: { locale: "en" } } } : null },
    error: id ? null : new Error("The link expired"),
  };
}

test("a phone callback offers sign-in after its deadline and replaces the callback history entry", async () => {
  fakeNetwork({});
  const reload = vi.fn();
  vi.stubGlobal("location", Object.assign(new URL(location.href), { reload }));
  const { app, session } = await renderPhoneCallback();

  await act(() => vi.advanceTimersByTimeAsync(callbackWaitMs - 1));
  expect(screen.queryByRole("link", { name: "Go to sign in" })).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByRole("heading", { name: callbackTimeoutMessage })).toBeTruthy();
  expect(screen.getByRole("alert").matches("main[data-callback-recovery]")).toBe(true);

  await act(async () => {
    fireEvent.click(screen.getByRole("link", { name: "Go to sign in" }));
  });
  expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
  expect(app.state.location.href).toBe("/login");
  expect(app.history.length).toBe(1);
  expect(reload).not.toHaveBeenCalled();
  expect(session).toHaveBeenCalledOnce();
});

test.each([
  { name: "success", user: "sample", destination: "/privacy", search: {} },
  { name: "failure", user: undefined, destination: "/login", search: { error: "oauth_failed" } },
])(
  "a phone callback replaces its history entry after $name",
  async ({ user, destination, search }) => {
    fakeNetwork({});
    const previousPath = "/terms";
    const { app, finishExchange, session } = await renderPhoneCallback(callbackPath, previousPath);
    expect(session).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(callbackWaitMs - 1));
    await act(async () => finishExchange(callbackResult(user)));
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(app.state.location.pathname).toBe(destination);
    expect(app.state.location.search).toMatchObject(search);
    expect(screen.queryByText(callbackTimeoutMessage)).toBeNull();
    expect(auth.cancelCallbackExchange).not.toHaveBeenCalled();
    expect.soft(app.history.length).toBe(2);

    const sessionReads = session.mock.calls.length;
    await act(async () => app.history.back());

    expect.soft(app.state.location.href).toBe(previousPath);
    expect(session).toHaveBeenCalledTimes(sessionReads);
  },
);

test.each(["success", "failure"])(
  "a phone callback keeps its recovery visible after a late %s",
  async (result) => {
    const { app, finishExchange, session } = await renderPhoneCallback();
    await act(() => vi.advanceTimersByTimeAsync(callbackWaitMs));
    const outcome = callbackResult(result === "success" ? "sample" : undefined);
    await act(async () => finishExchange(outcome));

    expect(screen.getByRole("link", { name: "Go to sign in" })).toBeTruthy();
    expect(app.state.location.pathname).toBe("/auth/callback");
    expect(auth.cancelCallbackExchange).toHaveBeenCalledOnce();
    expect(session).toHaveBeenCalledOnce();
  },
);

test("unmounting a phone callback clears its deadline", async () => {
  const { view, finishExchange } = await renderPhoneCallback();
  view.unmount();
  await act(() => vi.advanceTimersByTimeAsync(callbackWaitMs));
  expect(auth.cancelCallbackExchange).not.toHaveBeenCalled();
  await act(async () => finishExchange(callbackResult("sample")));
});

test("a second phone sign-in link stops the old wait and gets a fresh deadline", async () => {
  const first = await renderPhoneCallback();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  act(() => window.dispatchEvent(new Event("mediwise:native-navigation")));
  await act(async () => first.finishExchange(callbackResult("sample")));
  expect(first.app.state.location.pathname).toBe("/auth/callback");
  first.view.unmount();

  const second = await renderPhoneCallback("/auth/callback?code=second&next=%2Fterms");
  await act(() => vi.advanceTimersByTimeAsync(callbackWaitMs - 1));
  expect(screen.queryByText(callbackTimeoutMessage)).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByRole("link", { name: "Go to sign in" })).toBeTruthy();
  expect(second.app.state.location.pathname).toBe("/auth/callback");
});

test("a report link can take over a phone callback while sign-in is pending", async () => {
  const { app, finishExchange } = await renderPhoneCallback();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  act(() => window.dispatchEvent(new Event("mediwise:native-navigation")));
  await act(() => vi.advanceTimersByTimeAsync(callbackWaitMs));
  await act(async () => finishExchange(callbackResult("sample")));

  expect(app.state.location.pathname).toBe("/auth/callback");
  expect(screen.queryByText(callbackTimeoutMessage)).toBeNull();
  expect(auth.cancelCallbackExchange).not.toHaveBeenCalled();
});

test("Try again on the export clears the refresh failure before checking the session", async () => {
  auth.enter("sample");
  familyNetwork({ "GET /reports/r1": () => problem(500) });
  renderStartup("/reports/r1/export");
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByRole("heading", { name: "We could not load this report." })).toBeTruthy();

  familyNetwork({ "GET /reports/r1": () => ({ status: "failed" }) });
  auth.forgetRefreshFailure.mockClear();
  const session = vi.spyOn(auth, "getSession");
  try {
    await userEvent.click(retry);
    expect(await screen.findByRole("heading", { name: "This report is not ready" })).toBeTruthy();
    expect(auth.forgetRefreshFailure).toHaveBeenCalledOnce();
    expect(auth.forgetRefreshFailure).toHaveBeenCalledBefore(session);
  } finally {
    session.mockRestore();
  }
});

test("retry loads the failed route again without going home", async () => {
  let failing = true;
  fakeNetwork({ "GET /sample": () => (failing ? problem(500) : {}) });
  const app = createRouter({
    routeTree: createRootRoute({
      loader: async () => {
        const response = await fetch("https://example.test/sample");
        if (!response.ok) throw new Error("Sample failure");
      },
      component: () => <h1>Sample recovered</h1>,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    defaultErrorComponent: router.options.defaultErrorComponent,
  });
  render(<RouterProvider router={app} />);
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByRole("link", { name: "Go to Home" })).toBeTruthy();
  failing = false;
  auth.forgetRefreshFailure.mockClear();
  const invalidate = vi.spyOn(app, "invalidate");
  await userEvent.click(retry);
  expect(auth.forgetRefreshFailure).toHaveBeenCalledOnce();
  expect(auth.forgetRefreshFailure).toHaveBeenCalledBefore(invalidate);
  expect(await screen.findByRole("heading", { name: "Sample recovered" })).toBeTruthy();
});

test("a warm child navigation keeps the credits page while the admin guard waits", async () => {
  auth.enter("sample");
  let finish = () => {};
  const pending = new Promise<Response>((resolve) => {
    finish = () => resolve(problem(404));
  });
  const requests = familyNetwork({ "GET /admin/failed-reports": () => pending });
  const app = renderStartup("/credits");
  const heading = await screen.findByRole("heading", { level: 1, name: "Report credits" });
  let navigation: Promise<void> | undefined;
  try {
    await act(async () => {
      navigation = app.navigate({ to: "/admin" });
      await vi.waitFor(() =>
        expect(requests.some(({ path }) => path === "/admin/failed-reports")).toBe(true),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.getByRole("heading", { level: 1 })).toBe(heading);
  } finally {
    finish();
    await act(async () => {
      await navigation;
    });
  }
});

test("an expired session during an outage hides an open report on the same page", async () => {
  const path = "/reports/r1";
  const title = "Sample thyroid panel";
  auth.enter("sample");
  familyNetwork({
    "GET /reports/r1": () => ({
      ...shared.report,
      id: "r1",
      profileId: selfProfile.id,
      status: "done",
      header: {
        ...shared.report.header,
        title,
        titleEdited: false,
        dateAmbiguous: false,
        markerCount: 0,
        score: null,
        tier: null,
        coverage: { measured: 0, core: 16, pct: null },
        capped: true,
        formula: "Sample score formula",
      },
      files: { images: [], otherDocuments: [], duplicates: [], identityRemoved: false },
      links: [],
      followUps: [],
      unmeasured: [],
      note: null,
      narrative: null,
    }),
  });
  await renderApp(path, { signedIn: false });
  expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(queryClient.getQueryData(["reports", "r1"])).toBeDefined();

  const unauthorized = () => problem(401);
  fakeNetwork({
    "GET /me": unauthorized,
    "GET /profiles": unauthorized,
    "GET /reports/r1": unauthorized,
    "GET /reports/siblings": unauthorized,
  });
  act(() => auth.expireDuringOutage());

  expect(await screen.findByText(messages.en.common.signInUnavailable)).toBeTruthy();
  await waitFor(() => expect(screen.queryByText(title)).toBeNull());
  expect(screen.queryByTestId("report-done")).toBeNull();
  expect(queryClient.getQueryData(["reports", "r1"])).toBeUndefined();
  expect(router.state.location.pathname).toBe(path);
  expect(window.location.pathname).toBe(path);
}, 15_000);

test.each(["Back", "timeout"])(
  "a hidden restore replaces the document if login cannot finish (%s)",
  async (scenario) => {
    auth.enter("A");
    familyNetwork();
    await renderApp("/credits", { signedIn: false });
    await act(() => router.navigate({ to: "/reports" }));
    await screen.findByText(testMessages.en.reports.list.emptyTitle);
    const replace = vi.fn();
    vi.stubGlobal("location", { ...location, reload: vi.fn(), replace });
    fakeReloadClock();
    pageTransition("pagehide");
    localStorage.setItem(auth.sessionStorageKey, JSON.stringify({ user: { id: "B" } }));
    pageTransition("pageshow");
    const unblock = router.history.block({
      blockerFn: ({ nextLocation }) => nextLocation.pathname === "/login",
    });
    try {
      await act(async () => {
        if (scenario === "timeout") auth.enter(null);
        await vi.advanceTimersByTimeAsync(10_000);
        if (scenario === "Back") {
          vi.useRealTimers();
          history.back();
        } else {
          await vi.advanceTimersByTimeAsync(10_000);
        }
      });
      await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/login"));
      expect(document.documentElement.style.opacity).toBe("0");
    } finally {
      unblock();
    }
  },
  15_000,
);

test("an old view cannot use the new session while a reload is stalled", async () => {
  const requests = familyNetwork();
  vi.stubGlobal("location", { ...location, reload: vi.fn() });
  auth.enter("A");
  auth.store("B");
  await expect(queryClient.fetchQuery(meQuery)).rejects.toMatchObject({
    name: "AccountChangedError",
  });
  changeStorage(JSON.stringify({ user: { id: "B" } }));
  await expect(queryClient.fetchQuery(meQuery)).rejects.toMatchObject({
    name: "AccountChangedError",
  });
  expect(requests).toEqual([]);
  await signOut();
  auth.store("B");
  await expect(queryClient.fetchQuery(meQuery)).rejects.toMatchObject({
    name: "AccountChangedError",
  });
  auth.enter("B");
  await expect(queryClient.fetchQuery(meQuery)).resolves.toMatchObject({ userId: me.userId });
});

test("navigation during a switch cannot resume requests with the next account", async () => {
  auth.enter("A");
  familyNetwork();
  const { navigate } = await renderApp("/reports", { signedIn: false });
  await screen.findByText(testMessages.en.reports.list.emptyTitle);
  const reload = vi.fn();
  const original = location;
  vi.stubGlobal("location", { ...location, reload });
  act(() => auth.enter("B"));
  vi.stubGlobal("location", original);
  const requests = familyNetwork();
  await navigate("/credits");
  await expect(queryClient.fetchQuery(meQuery)).rejects.toMatchObject({
    name: "AccountChangedError",
  });
  expect(requests).toEqual([]);
  expect(reload).toHaveBeenCalledOnce();
}, 15_000);

test("a stalled final login load offers manual retry after one replacement", async () => {
  auth.enter("A");
  familyNetwork();
  await renderApp("/reports", { signedIn: false });
  await screen.findByText(testMessages.en.reports.list.emptyTitle);
  const replace = vi.fn();
  vi.stubGlobal("location", { ...location, replace });
  fakeReloadClock();
  pageTransition("pagehide");
  auth.reset();
  const unblock = router.history.block({
    blockerFn: ({ nextLocation }) => nextLocation.pathname === "/login",
  });
  try {
    await act(async () => {
      pageTransition("pageshow");
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(replace).toHaveBeenCalledExactlyOnceWith("/login");
    expect(document.documentElement.style.opacity).toBe("");
    expect(document.body.hasAttribute("data-account-paused")).toBe(true);
    expect(screen.getByText("The sign-in page did not load.")).toBeTruthy();
    act(() => screen.getByRole("button", { name: "Reload page" }).click());
    expect(replace).toHaveBeenCalledTimes(2);
    expect(replace).toHaveBeenLastCalledWith("/login");
  } finally {
    unblock();
  }
}, 15_000);

test("offline Back during sign-out keeps the private page hidden", async () => {
  auth.enter("A");
  familyNetwork();
  await renderApp("/credits", { signedIn: false });
  await act(() => router.navigate({ to: "/reports" }));
  await screen.findByText(testMessages.en.reports.list.emptyTitle);
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const replace = vi.fn();
  const current = location;
  vi.stubGlobal("location", {
    get pathname() {
      return current.pathname;
    },
    get href() {
      return current.href;
    },
    search: "",
    hash: "",
    origin: current.origin,
    replace,
  });
  const unblock = router.history.block({
    blockerFn: ({ nextLocation }) => nextLocation.pathname === "/login",
  });
  try {
    act(() => auth.enter(null));
    history.back();
    await waitFor(() => expect(router.state.location.pathname).toBe("/credits"));
    expect(document.documentElement.style.opacity).toBe("0");
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith("/login"));
  } finally {
    unblock();
    online.mockRestore();
  }
}, 15_000);
