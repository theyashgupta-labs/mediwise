import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const plugins = vi.hoisted(() => ({
  getInfo: vi.fn(),
  platform: vi.fn(() => "android"),
  close: vi.fn().mockResolvedValue(undefined),
  shareListener: vi.fn().mockResolvedValue({}),
  deleteFile: vi.fn().mockResolvedValue(undefined),
  open: vi.fn().mockResolvedValue(undefined),
  appListener: vi.fn().mockResolvedValue({}),
  keyboardListener: vi.fn().mockResolvedValue({}),
  minimize: vi.fn().mockResolvedValue(undefined),
  background: vi.fn().mockResolvedValue(undefined),
  style: vi.fn().mockResolvedValue(undefined),
  hide: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@capacitor/browser", () => ({ Browser: { close: plugins.close, open: plugins.open } }));
vi.mock("@capacitor/app", () => ({
  App: {
    getInfo: plugins.getInfo,
    addListener: plugins.appListener,
    minimizeApp: plugins.minimize,
  },
}));
vi.mock("@capacitor/keyboard", () => ({ Keyboard: { addListener: plugins.keyboardListener } }));
vi.mock("@capacitor/splash-screen", () => ({ SplashScreen: { hide: plugins.hide } }));
vi.mock("@capacitor/status-bar", () => ({
  StatusBar: { setBackgroundColor: plugins.background },
}));
vi.mock("@capacitor/core", () => ({
  registerPlugin: () => ({ delete: plugins.deleteFile }),
  Capacitor: { getPlatform: plugins.platform, convertFileSrc: (uri: string) => "local/" + uri },
  SystemBars: { setStyle: plugins.style },
  SystemBarsStyle: { Dark: "DARK", Light: "LIGHT" },
}));

vi.mock("@capgo/capacitor-share-target", () => ({
  CapacitorShareTarget: { addListener: plugins.shareListener },
}));

const light = { media: "(prefers-color-scheme: light)", content: "#FBFAF7" };
const dark = { media: "(prefers-color-scheme: dark)", content: "#181715" };
const observe = vi.fn();
const disconnect = vi.fn();
let changed: () => void;
let scheme: EventTarget & { matches: boolean };
let overlay: string | undefined;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  overlay = undefined;
  light.content = "#FBFAF7";
  dark.content = "#181715";
  scheme = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      alert: vi.fn(),
      matchMedia: (query: string) => {
        expect(query).toBe(dark.media);
        return scheme;
      },
    }),
  );
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      readyState: "loading",
      querySelectorAll: vi.fn((selector) =>
        selector === 'meta[name="theme-color"]' ? [light, dark] : [],
      ),
      querySelector: (selector: string) =>
        overlay && selector.includes(`[role="${overlay}"][data-state="open"]`) ? {} : null,
      activeElement: new EventTarget(),
    }),
  );
  vi.stubGlobal("location", { origin: "https://localhost", replace: vi.fn(), assign: vi.fn() });
  vi.stubGlobal("history", { back: vi.fn() });
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(callback: () => void) {
        changed = callback;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
  vi.stubGlobal(
    "KeyboardEvent",
    class extends Event {
      key: string;
      constructor(type: string, options: KeyboardEventInit) {
        super(type, options);
        this.key = options.key ?? "";
      }
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function start() {
  await import("./bridge");
  document.dispatchEvent(new Event("DOMContentLoaded"));
}

function back(canGoBack: boolean) {
  const listener = plugins.appListener.mock.calls.find(([name]) => name === "backButton");
  listener?.[1]({ canGoBack });
}

test("the bridge reads the installed app id", async () => {
  plugins.getInfo.mockResolvedValue({ id: "example.app.test" });
  await import("./bridge");
  await expect(window.mediwiseNative.getAppId()).resolves.toBe("example.app.test");
});

test("the browser bridge is available before the document is ready", async () => {
  await import("./bridge");
  expect(document.querySelectorAll).not.toHaveBeenCalled();
  const url = "https://example.com/login";
  await window.mediwiseNative.openBrowser(url);
  expect(plugins.open).toHaveBeenCalledWith({ url });
  plugins.open.mockRejectedValueOnce(new Error("unavailable"));
  await expect(window.mediwiseNative.openBrowser(url)).rejects.toThrow("unavailable");
});

test.each(["dialog", "alertdialog", "menu", "listbox"])(
  "back sends Escape to an open %s and stays on the page",
  async (role) => {
    await start();
    overlay = role;
    const escape = vi.fn();
    document.activeElement?.addEventListener("keydown", escape);
    back(true);
    expect(escape).toHaveBeenCalledWith(expect.objectContaining({ key: "Escape", bubbles: true }));
    expect(history.back).not.toHaveBeenCalled();
    expect(plugins.minimize).not.toHaveBeenCalled();
  },
);

test("back navigates when possible and minimizes at the root", async () => {
  await start();
  back(true);
  expect(history.back).toHaveBeenCalledOnce();
  expect(plugins.minimize).not.toHaveBeenCalled();
  back(false);
  expect(history.back).toHaveBeenCalledOnce();
  expect(plugins.minimize).toHaveBeenCalledOnce();
});

test("both system bars follow the system scheme and explicit theme overrides", async () => {
  await start();
  expect(plugins.background).toHaveBeenLastCalledWith({ color: light.content });
  expect(plugins.style).toHaveBeenLastCalledWith({ style: "LIGHT" });
  scheme.matches = true;
  scheme.dispatchEvent(new Event("change"));
  expect(plugins.background).toHaveBeenLastCalledWith({ color: dark.content });
  expect(plugins.style).toHaveBeenLastCalledWith({ style: "DARK" });
  for (const tag of [light, dark]) {
    expect(observe).toHaveBeenCalledWith(tag, expect.objectContaining({ attributes: true }));
  }
  dark.content = light.content;
  changed();
  expect(plugins.background).toHaveBeenLastCalledWith({ color: light.content });
  expect(plugins.style).toHaveBeenLastCalledWith({ style: "LIGHT" });
});

test("the keyboard scrolls only focused inputs and textareas into view", async () => {
  await start();
  const show = plugins.keyboardListener.mock.calls.find(([name]) => name === "keyboardDidShow");
  const scrollIntoView = vi.fn();
  for (const tagName of ["INPUT", "TEXTAREA", "BUTTON"]) {
    Object.assign(document, { activeElement: { tagName, scrollIntoView } });
    show?.[1]();
  }
  expect(scrollIntoView).toHaveBeenCalledTimes(2);
});

test("the splash screen stays until the window loads", async () => {
  await start();
  expect(plugins.hide).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("load"));
  expect(plugins.hide).toHaveBeenCalledOnce();
});

test("unsupported plugins do not interrupt startup on a loaded page", async () => {
  Object.assign(document, { readyState: "complete" });
  for (const call of [
    plugins.appListener,
    plugins.keyboardListener,
    plugins.background,
    plugins.style,
    plugins.hide,
  ]) {
    call.mockRejectedValueOnce(new Error("unsupported"));
  }
  await import("./bridge");
  expect(plugins.hide).toHaveBeenCalledOnce();
  expect(plugins.style).toHaveBeenCalledOnce();
});

async function openLink(url: string) {
  await import("./bridge");
  await deliverLink(url);
}

async function deliverLink(url: string) {
  const listener = plugins.appListener.mock.calls.find(([name]) => name === "appUrlOpen");
  expect(listener).toBeDefined();
  await listener?.[1]({ url });
}

test.each(["success", "throw", "reject"])(
  "cold auth links replace the page after browser close (%s)",
  async (result) => {
    if (result === "throw")
      plugins.close.mockImplementationOnce(() => {
        throw new Error("unsupported");
      });
    if (result === "reject") plugins.close.mockRejectedValueOnce(new Error("unsupported"));
    await openLink("me.theyashgupta.mediwise.test://auth/callback#code=a");
    expect(plugins.close).toHaveBeenCalledBefore(vi.mocked(location.replace));
    expect(location.replace).toHaveBeenCalledWith("/auth/callback?code=a");
    expect(location.assign).not.toHaveBeenCalled();
  },
);

test("unknown links do nothing and report links add a history entry", async () => {
  await openLink("https://auth/callback");
  expect(location.assign).not.toHaveBeenCalled();
  const id = "9d15258a-3280-41a5-a024-010203040506";
  await openLink(`me.theyashgupta.mediwise.test://reports/${id}`);
  expect(location.assign).toHaveBeenCalledWith(`/reports/${id}`);
  expect(location.replace).not.toHaveBeenCalled();
  expect(plugins.close).not.toHaveBeenCalled();
});

async function share(files: { uri: string; name: string; mimeType: string }[]) {
  await import("./bridge");
  await deliverShare(files);
}

async function deliverShare(files: (typeof pdf)[]) {
  const listener = plugins.shareListener.mock.calls.find(([name]) => name === "shareReceived");
  expect(listener).toBeDefined();
  await listener?.[1]({ files, texts: ["text"] });
}

const pdf = { uri: "one", name: "sample.pdf", mimeType: "application/pdf" };

test("Android deletes each copy once after its body finishes loading", async () => {
  await import("./bridge");
  vi.useFakeTimers();
  vi.stubGlobal("caches", { open: vi.fn().mockResolvedValue({ put: vi.fn() }) });
  const blob = () => new Promise<Blob>((resolve) => setTimeout(() => resolve(new Blob()), 100));
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob }));
  const receiving = deliverShare([pdf, { ...pdf, uri: "two" }]);
  await vi.advanceTimersByTimeAsync(99);
  expect(plugins.deleteFile).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(100);
  expect(plugins.deleteFile).toHaveBeenCalledExactlyOnceWith({ path: pdf.uri });
  await vi.advanceTimersByTimeAsync(1);
  await receiving;
  expect(plugins.deleteFile).toHaveBeenCalledTimes(2);
  expect(plugins.deleteFile).toHaveBeenLastCalledWith({ path: "two" });
});

test("iOS shares open the upload page without deleting the file", async () => {
  plugins.platform.mockReturnValueOnce("ios");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("sample")));
  vi.stubGlobal("caches", { open: vi.fn().mockResolvedValue({ put: vi.fn() }) });
  await share([pdf]);
  expect(plugins.deleteFile).not.toHaveBeenCalled();
  expect(location.assign).toHaveBeenCalledWith("/reports/upload?shared=1");
});

test.each(["rejects", "stalls"])(
  "the upload page opens without an alert when deletion %s",
  async (result) => {
    if (result === "rejects") plugins.deleteFile.mockRejectedValueOnce(new Error("unsupported"));
    else plugins.deleteFile.mockReturnValueOnce(new Promise(() => {}));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("sample")));
    vi.stubGlobal("caches", { open: vi.fn().mockResolvedValue({ put: vi.fn() }) });
    await share([pdf]);
    expect(plugins.deleteFile).toHaveBeenCalledExactlyOnceWith({ path: pdf.uri });
    expect(window.alert).not.toHaveBeenCalled();
    expect(location.assign).toHaveBeenCalledWith("/reports/upload?shared=1");
  },
);

test("the upload page receives failed and readable files in order through the worker cache format", async () => {
  const worker = readFileSync(new URL("../../web/public/sw.js", import.meta.url), "utf8");
  const put = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("caches", { open: vi.fn().mockResolvedValue({ put }) });
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockRejectedValueOnce(new Error("missing"))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockImplementation(async (url: string) => new Response(url)),
  );
  const photo = { uri: "two", name: "photo.png", mimeType: "image/png" };
  const started = Date.now();
  await share([pdf, photo, pdf, ...Array(21).fill(photo)]);
  expect(window.alert).toHaveBeenCalledExactlyOnceWith(
    "MediWise could not read some files. Select those files again.",
  );
  expect(caches.open).toHaveBeenCalledWith(worker.match(/const shareCache = "([^"]+)"/)?.[1]);
  const [key, response] = put.mock.calls[0]!;
  expect(key).toBe(worker.match(/const shareKey = "([^"]+)"/)?.[1]);
  const form: FormData = await response.formData();
  const sharedAt = form.get("sharedAt");
  expect(sharedAt).toBeTypeOf("string");
  expect(Number(sharedAt)).toBeGreaterThanOrEqual(started);
  expect(Number(sharedAt)).toBeLessThanOrEqual(Date.now());
  const files = form.getAll("files") as File[];
  expect(files).toHaveLength(24);
  expect(files[0]).toMatchObject({ name: pdf.name, type: "application/octet-stream", size: 0 });
  expect(files[1]).toMatchObject({ name: photo.name, type: "application/octet-stream", size: 0 });
  expect(files[2]).toMatchObject({ name: pdf.name, type: pdf.mimeType });
  expect(await files[2]?.text()).toBe("local/one");
  expect(files[3]).toMatchObject({ name: photo.name, type: photo.mimeType });
  expect(put).toHaveBeenCalledBefore(vi.mocked(location.assign));
  expect(location.assign).toHaveBeenCalledWith("/reports/upload?shared=1");
});

test("generic binary shares leave the file type empty for upload detection", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("sample")));
  vi.stubGlobal("caches", { open: vi.fn().mockResolvedValue({ put: vi.fn() }) });
  const append = vi.spyOn(FormData.prototype, "append");
  try {
    await share([{ ...pdf, mimeType: "application/octet-stream" }]);
    expect(window.alert).not.toHaveBeenCalled();
    expect(append.mock.calls[0]?.[1]).toMatchObject({ name: pdf.name, type: "" });
  } finally {
    append.mockRestore();
  }
});

test("the upload page opens with a named type error when every file fails to read", async () => {
  const put = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("caches", { open: vi.fn().mockResolvedValue({ put }) });
  Object.assign(document, { documentElement: { lang: "hi" } });
  const response = new Response("already consumed");
  await response.text();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
  await share([pdf]);
  expect(plugins.deleteFile).toHaveBeenCalledExactlyOnceWith({ path: pdf.uri });
  expect(window.alert).toHaveBeenCalledExactlyOnceWith(
    "MediWise कुछ फ़ाइलें पढ़ नहीं सका। उन फ़ाइलों को फिर से चुनें।",
  );
  expect(location.assign).toHaveBeenCalledWith("/reports/upload?shared=1");
  const form: FormData = await put.mock.calls[0]![1].formData();
  expect(form.get("files")).toMatchObject({
    name: pdf.name,
    type: "application/octet-stream",
    size: 0,
  });
});

test("text-only shares leave the cache and page alone", async () => {
  vi.stubGlobal("caches", { open: vi.fn() });
  await share([]);
  expect(caches.open).not.toHaveBeenCalled();
  expect(location.assign).not.toHaveBeenCalled();
});

test("the bridge identifies Android", async () => {
  await import("./bridge");
  expect(window.mediwiseNative.platform).toBe("android");
});

test("iOS updates the bar style without setting an Android background", async () => {
  plugins.platform.mockReturnValueOnce("ios");
  await start();
  expect(window.mediwiseNative.platform).toBe("ios");
  expect(plugins.style).toHaveBeenCalledWith({ style: "LIGHT" });
  expect(plugins.background).not.toHaveBeenCalled();
});

test.each(["app id", "browser"])(
  "a stalled %s request rejects so the page can offer a retry",
  async (request) => {
    await import("./bridge");
    vi.useFakeTimers();
    const pending = new Promise<never>(() => {});
    const bridge = window.mediwiseNative;
    if (request === "app id") plugins.getInfo.mockReturnValueOnce(pending);
    else plugins.open.mockReturnValueOnce(pending);
    const result =
      request === "app id" ? bridge.getAppId() : bridge.openBrowser("https://example.com");
    const failure = expect(result).rejects.toThrow("Timed out");
    await vi.advanceTimersByTimeAsync(15_000);
    await failure;
  },
);

test("a stalled browser close cannot block the sign-in callback", async () => {
  await import("./bridge");
  vi.useFakeTimers();
  plugins.close.mockReturnValueOnce(new Promise(() => {}));
  const callback = deliverLink("me.theyashgupta.mediwise://auth/callback?code=sample");
  await vi.advanceTimersByTimeAsync(3000);
  expect(location.replace).toHaveBeenCalledWith("/auth/callback?code=sample");
  await callback;
});

test.each(["fetch", "body"])(
  "a stalled share %s keeps the file name and allows the next file",
  async (stage) => {
    await import("./bridge");
    vi.useFakeTimers();
    const put = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("caches", { open: vi.fn().mockResolvedValue({ put }) });
    const pending = new Promise(() => {});
    const read = vi
      .fn()
      .mockResolvedValueOnce(stage === "fetch" ? pending : { ok: true, blob: () => pending })
      .mockResolvedValueOnce(new Response("sample"));
    vi.stubGlobal("fetch", read);
    const receiving = deliverShare([pdf, { ...pdf, uri: "two", name: "second.pdf" }]);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(plugins.deleteFile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read.mock.calls[0]![1].signal.aborted).toBe(true);
    await receiving;
    expect(plugins.deleteFile).toHaveBeenNthCalledWith(1, { path: pdf.uri });
    expect(plugins.deleteFile).toHaveBeenCalledTimes(2);
    const form: FormData = await put.mock.calls[0]![1].formData();
    expect(form.getAll("files")).toMatchObject([
      { name: pdf.name, size: 0, type: "application/octet-stream" },
      { name: "second.pdf", size: 6 },
    ]);
    expect(location.assign).toHaveBeenCalledWith("/reports/upload?shared=1");
  },
);

test.each(["open", "put", "missing"])(
  "a cache failure (%s) explains how to share again without opening an old share",
  async (stage) => {
    const failure = new Error("private details");
    const open = vi.fn();
    if (stage === "open") open.mockRejectedValue(failure);
    else open.mockResolvedValue({ put: vi.fn().mockRejectedValue(failure) });
    vi.stubGlobal("caches", stage === "missing" ? undefined : { open });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("sample")));
    await share([pdf]);
    expect(plugins.deleteFile).toHaveBeenCalledExactlyOnceWith({ path: pdf.uri });
    expect(window.alert).toHaveBeenCalledWith(
      "MediWise could not save the files. Share the files again.",
    );
    expect(location.assign).not.toHaveBeenCalled();
  },
);

const launchCopy = [
  {
    lang: "en",
    loading: "MediWise is loading.",
    error: "MediWise could not load.",
    retry: "Try again",
  },
  {
    lang: "hi",
    loading: "MediWise खुल रहा है।",
    error: "MediWise नहीं खुल सका।",
    retry: "फिर से कोशिश करें",
  },
];

const toaster = { matches: (selector: string) => selector === "section[aria-live]" };

function launchSkeleton() {
  const status = { role: "status", "aria-live": "polite" };
  const placeholders = [{ "data-slot": "skeleton" }];
  const child = {
    matches: (selector: string) =>
      selector === 'div[role="status"][aria-live="polite"]' &&
      status.role === "status" &&
      status["aria-live"] === "polite",
    querySelector: (selector: string) =>
      selector === '[data-slot="skeleton"]'
        ? (placeholders.find((placeholder) => placeholder["data-slot"] === "skeleton") ?? null)
        : null,
  };
  return { child, status, placeholders };
}

function launch(
  lang: string,
  children: { matches: (selector: string) => boolean }[] = [],
  pathname = "/",
) {
  vi.useFakeTimers();
  const root = { children, after: vi.fn() };
  const createButton = () => ({ style: {}, onclick: vi.fn() });
  const button = createButton();
  const createRetry = vi.fn(createButton).mockReturnValueOnce(button);
  let textContent = "";
  const message = {
    style: {},
    setAttribute: vi.fn(),
    remove: vi.fn(),
    button: undefined as typeof button | undefined,
    append(child: typeof button) {
      this.button = child;
    },
    get textContent() {
      return textContent;
    },
    set textContent(value: string) {
      textContent = value;
      this.button = undefined;
    },
  };
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      readyState: "loading",
      documentElement: { lang },
      querySelector: (selector: string) => (selector === "#root" ? root : null),
      createElement: (tag: string) => (tag === "button" ? createRetry() : message),
    }),
  );
  vi.stubGlobal("location", {
    origin: "https://localhost",
    pathname,
    assign: vi.fn(),
    replace: vi.fn(),
    reload: vi.fn(),
  });
  return {
    root,
    message,
    button,
    async start() {
      await import("./bridge");
      Object.assign(document, { readyState: "interactive" });
      document.dispatchEvent(new Event("readystatechange"));
    },
  };
}

test.each(
  launchCopy.flatMap((copy) =>
    ["absent", "initial", "delayed"].map((timing) => ({ ...copy, timing })),
  ),
)(
  "launch shows the $lang retry and reloads once per tap with the toaster $timing",
  async ({ lang, loading, error, retry, timing }) => {
    const { root, message, button, start } = launch(lang, timing === "initial" ? [toaster] : []);
    await start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(root.after).toHaveBeenCalledWith(message);
    expect(message.setAttribute).toHaveBeenCalledWith("role", "status");
    expect(message.textContent).toBe(loading);
    if (timing === "delayed") {
      root.children.push(toaster);
      changed();
    }
    expect(message.remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(message.remove).not.toHaveBeenCalled();
    expect(message.textContent).toBe(error);
    expect(message.button).toBe(button);
    expect(button).toMatchObject({
      textContent: retry,
      style: { minHeight: "48px", minWidth: "48px" },
    });
    button.onclick();
    expect(location.reload).toHaveBeenCalledOnce();
  },
);

test.each(["initial", "delayed"])(
  "the %s launch skeleton keeps the original loading and retry deadlines",
  async (timing) => {
    const { child } = launchSkeleton();
    const { root, message, button, start } = launch("en", timing === "initial" ? [child] : []);
    await start();
    await vi.advanceTimersByTimeAsync(2999);
    expect(root.after).not.toHaveBeenCalled();
    if (timing === "delayed") {
      root.children.push(child, toaster);
      changed();
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(root.after).toHaveBeenCalledExactlyOnceWith(message);
    expect(message.textContent).toBe("MediWise is loading.");
    await vi.advanceTimersByTimeAsync(11_999);
    changed();
    expect(message.button).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(message.remove).not.toHaveBeenCalled();
    expect(message.button).toBe(button);
  },
);

test.each([
  {
    change: "placeholder removal",
    endSkeleton: ({ placeholders }: ReturnType<typeof launchSkeleton>) => placeholders.pop(),
  },
  {
    change: "a role change",
    endSkeleton: ({ status }: ReturnType<typeof launchSkeleton>) => {
      status.role = "alert";
    },
  },
  {
    change: "an aria-live change",
    endSkeleton: ({ status }: ReturnType<typeof launchSkeleton>) => {
      status["aria-live"] = "off";
    },
  },
  {
    change: "a data-slot change",
    endSkeleton: ({ placeholders }: ReturnType<typeof launchSkeleton>) => {
      placeholders[0]!["data-slot"] = "content";
    },
  },
])("launch clears its UI when $change ends the skeleton in place", async ({ endSkeleton }) => {
  const skeleton = launchSkeleton();
  const { root, message, start } = launch("en", [skeleton.child, toaster]);
  await start();
  expect(observe).toHaveBeenCalledExactlyOnceWith(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["role", "aria-live", "data-slot", "data-callback-recovery"],
  });
  await vi.advanceTimersByTimeAsync(3000);
  expect(root.after).toHaveBeenCalledExactlyOnceWith(message);
  endSkeleton(skeleton);
  changed();
  expect(message.remove).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(root.children).toEqual([skeleton.child, toaster]);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(message.button).toBeUndefined();
});

test("a route replacing the skeleton clears a visible launch retry", async () => {
  const { child } = launchSkeleton();
  const { root, message, button, start } = launch("en", [child, toaster]);
  await start();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(root.after).toHaveBeenCalledExactlyOnceWith(message);
  expect(message.button).toBe(button);

  const click = button.onclick;
  const route = { matches: (selector: string) => selector === "main" };
  root.children.splice(0, 1, route);
  changed();
  expect(root.children).toEqual([route, toaster]);
  expect(message.remove).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();

  click();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(location.reload).not.toHaveBeenCalled();
  expect(root.after).toHaveBeenCalledExactlyOnceWith(message);
  expect(message.button).toBeUndefined();
});

test.each([
  { route: "a page with a nested skeleton", matches: ["div"], nestedSkeleton: true },
  { route: "a route error", matches: ["main", '[role="alert"]'], nestedSkeleton: false },
])("$route ends launch before either timer fires", async ({ matches, nestedSkeleton }) => {
  const { child } = launchSkeleton();
  const rendered = {
    matches: (selector: string) => matches.includes(selector),
    querySelector: nestedSkeleton ? child.querySelector : () => null,
  };
  const { root, message, start } = launch("hi", [toaster]);
  await start();
  await vi.advanceTimersByTimeAsync(2999);
  root.children.push(rendered);
  changed();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(root.children).toEqual([toaster, rendered]);
  await vi.advanceTimersByTimeAsync(12_001);
  expect(root.after).not.toHaveBeenCalled();
  expect(message.textContent).toBe("");
  expect(message.button).toBeUndefined();
});

const launchReportId = "00000000-0000-4000-8000-000000000001";
const launchReportPath = `/reports/${launchReportId}`;
const launchReportLink = `me.theyashgupta.mediwise.test://reports/${launchReportId}`;

test("a report link starts the retry deadline before launch starts", async () => {
  const { root, message, start } = launch("en");
  await openLink(launchReportLink);
  await vi.advanceTimersByTimeAsync(1000);
  await start();
  await vi.advanceTimersByTimeAsync(3000);
  expect(root.after).toHaveBeenCalledExactlyOnceWith(message);
  await vi.advanceTimersByTimeAsync(10_999);
  expect(message.textContent).toBe("MediWise is loading.");
  expect(message.button).toBeUndefined();
  expect(location.assign).toHaveBeenCalledExactlyOnceWith(launchReportPath);
  expect(location.replace).not.toHaveBeenCalled();
  expect(location.reload).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  expect(message.textContent).toBe("MediWise could not load.");
  expect(message.button).toBeDefined();
  message.button?.onclick();
  expect(location.assign).toHaveBeenCalledTimes(2);
  expect(location.assign).toHaveBeenLastCalledWith(launchReportPath);
  expect(location.reload).not.toHaveBeenCalled();
});

test.each(launchCopy.flatMap((copy) => [14_999, 15_001].map((at) => ({ ...copy, at }))))(
  "a report link at $at ms starts a fresh $lang retry deadline",
  async ({ lang, loading, error, retry, at }) => {
    const { message, button, start } = launch(lang);
    await start();
    await vi.advanceTimersByTimeAsync(at);
    const queuedClick = vi.fn();
    if (at === 15_001) {
      expect(message.textContent).toBe(error);
      expect(message.button).toBe(button);
      const click = button.onclick;
      setTimeout(queuedClick.mockImplementation(click), 1);
    }
    await deliverLink(launchReportLink);
    await vi.advanceTimersByTimeAsync(2);
    expect(queuedClick).toHaveBeenCalledTimes(at === 15_001 ? 1 : 0);
    expect(message.textContent).toBe(loading);
    expect(message.button).toBeUndefined();
    expect(location.assign).toHaveBeenCalledExactlyOnceWith(launchReportPath);
    expect(location.replace).not.toHaveBeenCalled();
    expect(location.reload).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(14_997);
    expect(message.button).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(message.textContent).toBe(error);
    expect(message.button).toMatchObject({ textContent: retry });
    if (at === 15_001) {
      expect(message.button).not.toBe(button);
      queuedClick();
      expect(location.assign).toHaveBeenCalledExactlyOnceWith(launchReportPath);
      expect(location.reload).not.toHaveBeenCalled();
    }
    message.button?.onclick();
    expect(location.assign).toHaveBeenCalledTimes(2);
    expect(location.assign).toHaveBeenLastCalledWith(launchReportPath);
    expect(location.reload).not.toHaveBeenCalled();
  },
);

test("a rendered route cancels a pending report retry deadline", async () => {
  const { child } = launchSkeleton();
  const { root, message, start } = launch("en", [child]);
  await start();
  await vi.advanceTimersByTimeAsync(3000);
  expect(root.after).toHaveBeenCalledExactlyOnceWith(message);
  await deliverLink(launchReportLink);

  root.children.splice(0, 1, { matches: (selector: string) => selector === "main" });
  changed();
  expect(message.remove).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(15_001);
  expect(root.after).toHaveBeenCalledExactlyOnceWith(message);
  expect(message.button).toBeUndefined();
});

test("a later report link replaces the retry destination and deadline", async () => {
  const { message, start } = launch("en");
  await start();
  await vi.advanceTimersByTimeAsync(5000);
  await deliverLink(launchReportLink);
  await vi.advanceTimersByTimeAsync(5000);
  const nextReportId = "00000000-0000-4000-8000-000000000002";
  await deliverLink(`me.theyashgupta.mediwise.test://reports/${nextReportId}`);
  await vi.advanceTimersByTimeAsync(14_999);
  expect(message.button).toBeUndefined();
  expect(location.assign).toHaveBeenCalledTimes(2);
  expect(location.assign).toHaveBeenNthCalledWith(1, launchReportPath);
  expect(location.assign).toHaveBeenNthCalledWith(2, `/reports/${nextReportId}`);

  await vi.advanceTimersByTimeAsync(1);
  expect(message.button).toBeDefined();
  message.button?.onclick();
  expect(location.assign).toHaveBeenCalledTimes(3);
  expect(location.assign).toHaveBeenLastCalledWith(`/reports/${nextReportId}`);
  expect(location.reload).not.toHaveBeenCalled();
});

test.each([
  { link: launchReportLink, destination: launchReportPath, navigation: "assign" },
  {
    link: "me.theyashgupta.mediwise.test://auth/callback?code=second",
    destination: "/auth/callback?code=second",
    navigation: "replace",
  },
] as const)("a link stops the callback wait before it calls $navigation", async (input) => {
  const { start } = launch("en", [], "/auth/callback");
  await start();
  await vi.advanceTimersByTimeAsync(14_999);
  const leave = vi.fn<(event: Event) => void>();
  window.addEventListener("mediwise:native-navigation", leave);

  await deliverLink(input.link);

  expect(leave).toHaveBeenCalledOnce();
  expect(leave.mock.calls[0]?.[0]).not.toHaveProperty("detail");
  expect(leave).toHaveBeenCalledBefore(vi.mocked(location[input.navigation]));
  expect(location[input.navigation]).toHaveBeenCalledExactlyOnceWith(input.destination);
  expect(location.reload).not.toHaveBeenCalled();
});

test("an invalid link leaves the launch retry available", async () => {
  const { message, button, start } = launch("en");
  await start();
  await vi.advanceTimersByTimeAsync(15_001);
  await deliverLink("https://auth/callback");
  expect(message.button).toBe(button);
  button.onclick();
  expect(location.reload).toHaveBeenCalledOnce();
  expect(location.assign).not.toHaveBeenCalled();
  expect(location.replace).not.toHaveBeenCalled();
});

test("a stalled sign-in navigation offers a reload of the original document", async () => {
  const { message, button, start } = launch("hi");
  await start();
  await vi.advanceTimersByTimeAsync(15_001);
  expect(message.button).toBe(button);
  const queuedClick = button.onclick;
  plugins.close.mockReturnValueOnce(new Promise(() => {}));
  const callback = deliverLink("me.theyashgupta.mediwise://auth/callback?code=sample");
  queuedClick();
  expect(location.reload).not.toHaveBeenCalled();
  expect(message.textContent).toBe("MediWise खुल रहा है।");
  expect(message.button).toBeUndefined();
  await vi.advanceTimersByTimeAsync(3000);
  await callback;
  expect(plugins.close).toHaveBeenCalledBefore(vi.mocked(location.replace));
  expect(location.replace).toHaveBeenCalledExactlyOnceWith("/auth/callback?code=sample");
  expect(location.assign).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(11_999);
  expect(message.button).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(message.button).not.toBe(button);
  expect(message.button).toMatchObject({ textContent: "फिर से कोशिश करें" });
  message.button?.onclick();
  expect(location.reload).toHaveBeenCalledOnce();
  expect(location.replace).toHaveBeenCalledExactlyOnceWith("/auth/callback?code=sample");
  expect(location.assign).not.toHaveBeenCalled();
});

test("the new callback document keeps loading while the exchange is pending", async () => {
  await openLink("me.theyashgupta.mediwise://auth/callback?code=sample");
  expect(location.replace).toHaveBeenCalledExactlyOnceWith("/auth/callback?code=sample");

  vi.resetModules();
  const { root, message, start } = launch("en", [], "/auth/callback");
  await start();
  await vi.advanceTimersByTimeAsync(2999);
  expect(root.after).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(root.after).toHaveBeenCalledExactlyOnceWith(message);
  expect(message.textContent).toBe("MediWise is loading.");

  await vi.advanceTimersByTimeAsync(12_001);
  expect(message.textContent).toBe("MediWise is loading.");
  expect(message.button).toBeUndefined();
  expect(message.remove).not.toHaveBeenCalled();
  expect(location.reload).not.toHaveBeenCalled();
});

test.each(["before", "after"])(
  "the callback document retries the latest report link received %s launch starts",
  async (timing) => {
    const { root, message, start } = launch("en", [], "/auth/callback");
    if (timing === "after") {
      await start();
      await vi.advanceTimersByTimeAsync(5000);
    }
    await openLink(launchReportLink);
    await vi.advanceTimersByTimeAsync(1000);
    const nextReportId = "00000000-0000-4000-8000-000000000002";
    const nextReportPath = `/reports/${nextReportId}`;
    await deliverLink(`me.theyashgupta.mediwise.test://reports/${nextReportId}`);
    if (timing === "before") {
      await vi.advanceTimersByTimeAsync(1000);
      await start();
    }
    await vi.advanceTimersByTimeAsync(timing === "before" ? 13_999 : 14_999);
    expect(root.after).toHaveBeenCalledExactlyOnceWith(message);
    expect(message.textContent).toBe("MediWise is loading.");
    expect(message.button).toBeUndefined();
    expect(location.assign).toHaveBeenCalledTimes(2);
    expect(location.assign).toHaveBeenNthCalledWith(1, launchReportPath);
    expect(location.assign).toHaveBeenNthCalledWith(2, nextReportPath);

    await vi.advanceTimersByTimeAsync(1);
    expect(message.textContent).toBe("MediWise could not load.");
    expect(message.button).toMatchObject({ textContent: "Try again" });
    message.button?.onclick();
    expect(location.assign).toHaveBeenCalledTimes(3);
    expect(location.assign).toHaveBeenLastCalledWith(nextReportPath);
    expect(location.reload).not.toHaveBeenCalled();
    expect(location.replace).not.toHaveBeenCalled();
  },
);

test.each([14_999, 15_000])(
  "a sign-in link at %i ms clears the report retry on the callback document",
  async (at) => {
    const { message, start } = launch("en", [], "/auth/callback");
    await start();
    await deliverLink(launchReportLink);
    await vi.advanceTimersByTimeAsync(at);
    const click = message.button?.onclick;
    if (at === 15_000) expect(click).toBeDefined();

    await deliverLink("me.theyashgupta.mediwise://auth/callback?code=sample");
    click?.();
    expect(message.textContent).toBe("MediWise is loading.");
    expect(message.button).toBeUndefined();
    await vi.advanceTimersByTimeAsync(15_001);
    expect(message.textContent).toBe("MediWise is loading.");
    expect(message.button).toBeUndefined();
    expect(location.assign).toHaveBeenCalledExactlyOnceWith(launchReportPath);
    expect(location.replace).toHaveBeenCalledExactlyOnceWith("/auth/callback?code=sample");
    expect(location.reload).not.toHaveBeenCalled();
  },
);

test.each(["open", "put"])(
  "a stalled cache %s gives retry instructions in Hindi",
  async (stage) => {
    await import("./bridge");
    vi.useFakeTimers();
    const pending = new Promise(() => {});
    const cache = { put: () => pending };
    vi.stubGlobal("caches", { open: async () => (stage === "open" ? pending : cache) });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("sample")));
    Object.assign(document, { documentElement: { lang: "hi" } });
    const receiving = deliverShare([pdf]);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(window.alert).toHaveBeenCalledWith("MediWise फ़ाइलें सहेज नहीं सका। फ़ाइलें फिर से साझा करें।");
    await receiving;
    expect(location.assign).not.toHaveBeenCalled();
  },
);
