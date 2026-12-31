/** @vitest-environment jsdom */
import { afterEach, expect, onTestFinished, test, vi } from "vitest";

const appListener = vi.hoisted(() => vi.fn().mockResolvedValue({}));

vi.mock("@capacitor/app", () => ({ App: { addListener: appListener } }));
vi.mock("@capacitor/browser", () => ({ Browser: { close: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => "ios" },
  registerPlugin: vi.fn(),
  SystemBars: { setStyle: vi.fn().mockResolvedValue(undefined) },
  SystemBarsStyle: { Dark: "DARK", Light: "LIGHT" },
}));
vi.mock("@capacitor/keyboard", () => ({
  Keyboard: { addListener: vi.fn().mockResolvedValue({}) },
}));
vi.mock("@capacitor/splash-screen", () => ({
  SplashScreen: { hide: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock("@capacitor/status-bar", () => ({ StatusBar: {} }));
vi.mock("@capgo/capacitor-share-target", () => ({
  CapacitorShareTarget: { addListener: vi.fn().mockResolvedValue({}) },
}));

const recoveryCard = `
  <main class="grid min-h-svh place-items-center p-4" role="alert" data-callback-recovery>
    <div data-slot="card">
      <div data-slot="card-header">
        <div data-slot="card-title">
          <h1>We could not complete sign-in in time.</h1>
        </div>
      </div>
      <div data-slot="card-content">
        <a data-slot="button" data-variant="default" data-size="lg" href="/login">Go to sign in</a>
      </div>
    </div>
  </main>
`;
const callbackLoading = `
  <div role="status" aria-live="polite">
    <span>Loading</span><div data-slot="skeleton"></div>
  </div>
`;
const reportPath = "/reports/00000000-0000-4000-8000-000000000001";
const bridgeStatus = '#root + div[role="status"]:not([hidden])';

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function stallCallback() {
  vi.resetModules();
  appListener.mockClear();
  vi.useFakeTimers();
  vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
  vi.stubGlobal("matchMedia", () => new EventTarget());
  const navigation = {
    origin: "https://localhost",
    pathname: "/auth/callback",
    assign: vi.fn(),
    replace: vi.fn(),
    reload: vi.fn(),
  };
  vi.stubGlobal("location", navigation);
  const root = document.createElement("div");
  root.id = "root";
  root.innerHTML = callbackLoading;
  document.body.append(root);

  await import("./bridge");
  const recovery = setTimeout(() => {
    root.innerHTML = recoveryCard;
  }, 15_000);
  function leaveCallback() {
    clearTimeout(recovery);
    queueMicrotask(() => {
      root.innerHTML = callbackLoading;
    });
  }

  window.addEventListener("mediwise:native-navigation", leaveCallback, { once: true });
  onTestFinished(() => window.removeEventListener("mediwise:native-navigation", leaveCallback));
  return { root, navigation };
}

test.each([14_999, 15_001])(
  "a report link at %i ms of a stalled callback gets its own retry",
  async (at) => {
    const { root, navigation } = await stallCallback();
    await vi.advanceTimersByTimeAsync(at);
    expect(Boolean(root.querySelector("main[data-callback-recovery]"))).toBe(at > 15_000);

    const listener = appListener.mock.calls.find(([name]) => name === "appUrlOpen");
    await listener?.[1]({ url: `me.theyashgupta.mediwise.test://${reportPath.slice(1)}` });
    expect(navigation.assign).toHaveBeenCalledExactlyOnceWith(reportPath);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(document.querySelector(`${bridgeStatus} button`)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);

    const retry = document.querySelector<HTMLButtonElement>(`${bridgeStatus} button`);
    expect(retry?.textContent).toBe("Try again");
    retry?.click();
    expect(navigation.assign.mock.calls).toEqual([[reportPath], [reportPath]]);
    expect(navigation.replace).not.toHaveBeenCalled();
    expect(navigation.reload).not.toHaveBeenCalled();
  },
);

test("the callback recovery card stays on screen without a bridge message or retry", async () => {
  const { root, navigation } = await stallCallback();
  await vi.advanceTimersByTimeAsync(15_000);
  const card = root.querySelector("main[data-callback-recovery]");
  expect(card?.querySelector('a[href="/login"]')?.textContent).toBe("Go to sign in");
  expect(document.querySelector(bridgeStatus)).toBeNull();

  await vi.advanceTimersByTimeAsync(15_000);
  expect(root.firstElementChild).toBe(card);
  expect(document.querySelector(bridgeStatus)).toBeNull();
  expect(navigation.assign).not.toHaveBeenCalled();
  expect(navigation.replace).not.toHaveBeenCalled();
  expect(navigation.reload).not.toHaveBeenCalled();
});
