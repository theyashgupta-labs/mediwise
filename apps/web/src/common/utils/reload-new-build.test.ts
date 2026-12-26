/** @vitest-environment jsdom */
import { afterEach, expect, test, vi } from "vitest";
import { reloadForNewBuild, runQuietLoad } from "./reload-new-build";

afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

test("a code file that fails to load reloads the page once for each build", () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });

  reloadForNewBuild();
  reloadForNewBuild();
  expect(reload).toHaveBeenCalledTimes(1);

  sessionStorage.setItem("mediwise-reload", "https://app.example.test/assets/index-old.js");
  reloadForNewBuild();
  expect(reload).toHaveBeenCalledTimes(2);
});

function preloadError(payload: Error) {
  return Object.assign(new Event("vite:preloadError"), { payload });
}

test.each(["resolves", "rejects"])(
  "another chunk failure reloads the page before a quiet load %s",
  async (outcome) => {
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    let finish: () => void = () => undefined;
    const pending = new Promise<void>((resolve, reject) => {
      finish = outcome === "resolves" ? resolve : () => reject(new Error("offline"));
    });
    const load = runQuietLoad(() => pending);

    reloadForNewBuild(preloadError(new Error("other chunk")));
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("mediwise-reload")).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reload).toHaveBeenCalledTimes(1);

    finish();
    if (outcome === "rejects") await expect(load).rejects.toThrow("offline");
    else await load;
    reloadForNewBuild();
    expect(reload).toHaveBeenCalledTimes(1);
  },
);

test("a failed quiet load saves the reload attempt for a later chunk failure", async () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  const error = new Error("chat chunk");
  const load = runQuietLoad(() => {
    reloadForNewBuild(preloadError(error));
    return Promise.reject(error);
  });

  await expect(load).rejects.toBe(error);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(reload).not.toHaveBeenCalled();
  expect(sessionStorage.getItem("mediwise-reload")).toBeNull();

  reloadForNewBuild(preloadError(new Error("other chunk")));
  expect(reload).toHaveBeenCalledTimes(1);
});

test("a browser that blocks session storage gets no reload, so it cannot loop", () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new DOMException("blocked", "SecurityError");
  });

  reloadForNewBuild();
  expect(reload).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

test.each([undefined, { controller: null }])(
  "offline without a controlling worker, the page keeps its reload for later (%j)",
  (serviceWorker) => {
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    vi.stubGlobal("navigator", { onLine: false, serviceWorker });
    reloadForNewBuild();
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("mediwise-reload")).toBeNull();
  },
);

test("offline with a controlling worker, a build can still reload once", () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  vi.stubGlobal("navigator", { onLine: false, serviceWorker: { controller: {} } });
  reloadForNewBuild();
  reloadForNewBuild();
  expect(reload).toHaveBeenCalledTimes(1);
});
