import type { Session } from "@supabase/auth-js";
import { beforeEach, expect, test, vi } from "vitest";

const auth = vi.hoisted(() => ({
  session: null as Session | null,
  updates: [] as unknown[],
  failure: undefined as "session" | "update" | undefined,
  pendingWrite: undefined as Promise<void> | undefined,
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    auth: {
      getSession: async () => ({
        data: { session: auth.session },
        error: auth.failure === "session" ? new Error("Session unavailable") : null,
      }),
      updateUser: async (attributes: { data: { locale: string } }) => {
        if (auth.failure === "update") throw new Error("Update unavailable");
        auth.updates.push(attributes);
        if (attributes.data.locale === "hi") await auth.pendingWrite;
        if (auth.session) auth.session.user.user_metadata.locale = attributes.data.locale;
        return { data: {}, error: null };
      },
    },
  },
}));

const sessionWith = (metadata: Record<string, unknown>, id = "user-a") =>
  ({ user: { id, user_metadata: metadata } }) as unknown as Session;

/**
 * Loads a fresh copy of the locale store over the given stored value, as a page load does.
 */
async function load(stored?: string) {
  const storage = new Map<string, string>(stored ? [["locale", stored]] : []);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("document", { documentElement: { lang: "en" } });
  vi.resetModules();
  return { store: await import("./use-locale"), storage };
}

beforeEach(() => {
  auth.session = null;
  auth.updates = [];
  auth.failure = undefined;
  auth.pendingWrite = undefined;
});

test.each([
  { request: "a mounted first load", loader: false, mounted: true, cached: false },
  { request: "a refetch with cached data", loader: false, mounted: true, cached: true },
  { request: "a refetch after unmount", loader: false, mounted: false, cached: true },
  { request: "a loader before mount", loader: true, mounted: false, cached: false },
  { request: "a loader shared with a mounted page", loader: true, mounted: true, cached: false },
])("a switch during $request leaves the page with Hindi data", async (scenario) => {
  const { store } = await load();
  const { ensureLoaderQuery, queryClient } = await import("@/config/query-client");
  const { QueryObserver, isCancelledError } = await import("@tanstack/react-query");
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const options = {
    queryKey: ["page"],
    queryFn: async () => {
      const language = store.getLocale();
      if (language === "en") await pending;
      return language;
    },
  };
  if (scenario.cached) queryClient.setQueryData(options.queryKey, "en");
  const loader = scenario.loader
    ? ensureLoaderQuery(options).catch((error: unknown) => error)
    : undefined;
  const observer = new QueryObserver(queryClient, options);
  const mount = () => observer.subscribe(() => undefined);
  let unsubscribe = scenario.mounted || scenario.cached ? mount() : undefined;
  try {
    const refetch = scenario.cached ? observer.refetch() : undefined;
    if (!scenario.mounted) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
    expect(queryClient.isFetching({ queryKey: options.queryKey })).toBe(1);
    await store.setLocale("hi");
    release();
    if (refetch) await refetch;
    if (loader) expect(isCancelledError(await loader)).toBe(true);
    unsubscribe ??= mount();
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe("hi"));
    expect(queryClient.getQueryData(options.queryKey)).toBe("hi");
  } finally {
    release();
    unsubscribe?.();
    queryClient.clear();
  }
});

test("a new visitor gets English", async () => {
  const { store } = await load();
  expect(store.getLocale()).toBe("en");
  expect(store.getT().shell.nav.home).toBe("Home");
});

test("a switch to Hindi persists across a reload and sets the lang attribute", async () => {
  const { store, storage } = await load();
  await store.setLocale("hi");
  expect(document.documentElement.lang).toBe("hi");
  expect(store.getT().shell.nav.home).toBe("होम");

  const reloaded = await load(storage.get("locale"));
  await reloaded.store.initializeLocale();
  expect(reloaded.store.getLocale()).toBe("hi");
});

test("a stored value that is not a locale falls back to English", async () => {
  const { store } = await load("fr");
  await store.initializeLocale();
  expect(store.getLocale()).toBe("en");
});

test("a signed-in switch saves the locale to the account", async () => {
  auth.session = sessionWith({});
  const { store } = await load();
  await store.setLocale("hi");
  expect(auth.updates).toEqual([{ data: { locale: "hi" } }]);
});

test("at sign-in the account locale wins over the device", async () => {
  const { store } = await load("en");
  const ready = store.syncLocale(sessionWith({ locale: "hi" }));
  expect(store.getLocale()).toBe("en");
  await ready;
  expect(store.getLocale()).toBe("hi");
  expect(auth.updates).toEqual([]);
});

test("at sign-in an account without a locale takes the device choice", async () => {
  const { store } = await load("hi");
  await store.initializeLocale();
  await store.syncLocale(sessionWith({}));
  expect(store.getLocale()).toBe("hi");
  expect(auth.updates).toEqual([{ data: { locale: "hi" } }]);
});

test("a lang parameter from the landing becomes the device locale and leaves the URL", async () => {
  const { store, storage } = await load("en");
  const url = new URL("https://app.example.com/login?lang=hi&next=%2Freports");
  expect(store.adoptLangParam(url)).toBe(true);
  await store.initializeLocale();
  expect(url.search).toBe("?next=%2Freports");
  expect(store.getLocale()).toBe("hi");
  expect(storage.get("locale")).toBe("hi");
});

test("an unknown or missing lang parameter changes neither the locale nor the URL", async () => {
  const { store } = await load("hi");
  await store.initializeLocale();
  for (const href of ["https://app.example.com/login?lang=fr", "https://app.example.com/login"]) {
    const url = new URL(href);
    expect(store.adoptLangParam(url)).toBe(false);
    expect(url.href).toBe(href);
  }
  expect(store.getLocale()).toBe("hi");
});

test("boot waits for the stored Hindi catalog before publishing Hindi", async () => {
  const { store } = await load("hi");
  const ready = store.initializeLocale();
  expect(store.getT().shell.nav.home).toBe("Home");
  await ready;
  expect(store.getT().shell.nav.home).toBe("होम");
});

test("a switch persists immediately but publishes only the loaded catalog", async () => {
  const { store, storage } = await load("en");
  const ready = store.setLocale("hi");
  expect(storage.get("locale")).toBe("hi");
  expect(store.getT().shell.nav.home).toBe("Home");
  await ready;
  expect(store.getT().shell.nav.home).toBe("होम");
});

test("English supersedes a pending Hindi switch", async () => {
  auth.session = sessionWith({ locale: "en" });
  const { store, storage } = await load();
  await Promise.all([store.setLocale("hi"), store.setLocale("en")]);
  expect(store.getLocale()).toBe("en");
  expect(storage.get("locale")).toBe("en");
  expect(auth.updates).toEqual([]);
});

test("a failed catalog leaves English available and retains the stored preference", async () => {
  vi.doMock("@/config/messages/hi", () => {
    throw new Error("offline");
  });
  try {
    const { store, storage } = await load("hi");
    await store.initializeLocale();
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    function Home() {
      return store.useT().shell.nav.home;
    }
    expect(renderToStaticMarkup(createElement(Home))).toBe("Home");
    expect(document.documentElement.lang).toBe("en");
    expect(storage.get("locale")).toBe("hi");
  } finally {
    vi.doUnmock("@/config/messages/hi");
  }
});

test("the account saves Hindi while the catalog is still downloading", async () => {
  auth.session = sessionWith({ locale: "en" });
  const { store } = await load();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.doMock("@/config/messages/hi", async (importOriginal) => {
    await pending;
    return importOriginal();
  });
  const ready = store.setLocale("hi");
  try {
    await vi.waitFor(() => expect(auth.updates).toEqual([{ data: { locale: "hi" } }]));
    expect(store.getLocale()).toBe("en");
  } finally {
    release();
    await ready;
    vi.doUnmock("@/config/messages/hi");
  }
  expect(store.getLocale()).toBe("hi");
});

test("English wins even when the Hindi account write has already started", async () => {
  auth.session = sessionWith({ locale: "en" });
  const { store } = await load();
  let release!: () => void;
  auth.pendingWrite = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hindi = store.setLocale("hi");
  await vi.waitFor(() => expect(auth.updates).toHaveLength(1));
  const english = store.setLocale("en");
  await new Promise((resolve) => setTimeout(resolve, 0));
  release();
  await Promise.all([hindi, english]);
  expect(auth.session.user.user_metadata.locale).toBe("en");
  expect(store.getLocale()).toBe("en");
});

test("sign-in retries Hindi when the stored catalog failed at boot", async () => {
  const { store } = await load("hi");
  const catalogs = await import("@/config/messages");
  const download = vi.spyOn(catalogs, "loadHindi").mockRejectedValueOnce(new Error("offline"));
  try {
    await store.initializeLocale();
    expect(store.getLocale()).toBe("en");
    await store.syncLocale(sessionWith({ locale: "hi" }));
    expect(store.getT().shell.nav.home).toBe("होम");
  } finally {
    download.mockRestore();
  }
});

test.each(["session", "update"] as const)(
  "a failed %s warns once and does not block the next language save",
  async (failure) => {
    auth.session = sessionWith({ locale: "en" });
    const { store, storage } = await load();
    auth.failure = failure;
    const error = await store.setLocale("hi");
    expect(storage.get("locale")).toBe("hi");
    expect(store.getLocale()).toBe("hi");
    expect(error).toBe("हम आपके खाते में आपकी चुनी हुई भाषा सेव नहीं कर सके।");
    auth.failure = undefined;
    expect(await store.setLocale("hi")).toBeUndefined();
    expect(auth.updates).toEqual([{ data: { locale: "hi" } }]);
  },
);

test("a failed save survives reload and retries until the account accepts it", async () => {
  const session = sessionWith({ locale: "en" });
  auth.session = session;
  const { store } = await load();
  auth.failure = "update";
  await store.setLocale("hi");

  vi.resetModules();
  const reloaded = await import("./use-locale");
  await reloaded.initializeLocale();
  await reloaded.syncLocale(session);
  expect(reloaded.getLocale()).toBe("hi");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  function Warning() {
    return reloaded.useLocaleSaveError() ?? null;
  }
  expect(renderToStaticMarkup(createElement(Warning))).toBe(reloaded.getT().common.localeSaveError);

  auth.failure = undefined;
  await reloaded.syncLocale(session);
  expect(auth.updates).toEqual([{ data: { locale: "hi" } }]);
  expect(renderToStaticMarkup(createElement(Warning))).toBe("");
  await reloaded.syncLocale(sessionWith({ locale: "en" }));
  expect(reloaded.getLocale()).toBe("en");
  expect(auth.updates).toHaveLength(1);
});

test("another account cannot inherit or erase a pending language choice", async () => {
  const first = sessionWith({ locale: "en" });
  auth.session = first;
  const { store } = await load();
  auth.failure = "update";
  await store.setLocale("hi");
  auth.failure = undefined;
  auth.session = sessionWith({}, "user-b");
  await store.syncLocale(auth.session);
  expect(store.getLocale()).toBe("en");
  expect(auth.updates).toEqual([]);
  auth.session = first;
  await store.syncLocale(first);
  expect(store.getLocale()).toBe("hi");
  expect(auth.updates).toEqual([{ data: { locale: "hi" } }]);
});

test("a failed switch to English retries on the next sign-in for the same user", async () => {
  const session = sessionWith({ locale: "hi" });
  auth.session = session;
  const { store } = await load("hi");
  await store.syncLocale(session);
  auth.failure = "session";
  const message = await store.setLocale("en");
  expect(message).toBe("We could not save your language choice to your account.");
  auth.failure = undefined;
  await store.syncLocale(session);
  expect(store.getLocale()).toBe("en");
  expect(auth.updates).toEqual([{ data: { locale: "en" } }]);
});
