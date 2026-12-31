import { App, type BackButtonListenerEvent } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor, registerPlugin, SystemBars, SystemBarsStyle } from "@capacitor/core";
import { Keyboard } from "@capacitor/keyboard";
import { SplashScreen } from "@capacitor/splash-screen";
import { StatusBar } from "@capacitor/status-bar";
import { CapacitorShareTarget, type ShareReceivedEvent } from "@capgo/capacitor-share-target";
import type { NativeBridge } from "@mediwise/shared";
import { linkPath } from "./links";

declare global {
  interface Window {
    mediwiseNative: NativeBridge;
  }
}

interface SharedFilePlugin {
  delete(options: { path: string }): Promise<void>;
}

const nativePlatform = Capacitor.getPlatform();
const platform = nativePlatform === "ios" ? "ios" : "android";
const sharedFile =
  nativePlatform === "android" ? registerPlugin<SharedFilePlugin>("SharedFile") : undefined;

async function withTimeout<T>(request: Promise<T>, ms = 15_000, controller?: AbortController) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(new Error("Timed out"));
    }, ms);
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

window.mediwiseNative = {
  platform,
  getAppId: async () => (await withTimeout(App.getInfo())).id,
  openBrowser: (url) => withTimeout(Browser.open({ url })),
};

async function closeBrowser() {
  try {
    await withTimeout(Browser.close(), 3000);
  } catch {
    return;
  }
}

const launchRetryDelay = 15_000;
let pendingLaunchRetry: { deadline: number; reportPath: string | undefined } | undefined;
let restartLaunchRetry: ((reportPath?: string) => void) | undefined = (reportPath) => {
  pendingLaunchRetry = { deadline: Date.now() + launchRetryDelay, reportPath };
};

async function openLink({ url }: { url: string }) {
  const path = linkPath(url, location.origin);
  if (!path) return;
  if (location.pathname === "/auth/callback") {
    window.dispatchEvent(new Event("mediwise:native-navigation"));
  }
  if (path.startsWith("/reports/")) {
    restartLaunchRetry?.(path);
    location.assign(path);
    return;
  }
  restartLaunchRetry?.();
  await closeBrowser();
  location.replace(path);
}

async function readFile(uri: string, signal: AbortSignal) {
  const response = await fetch(Capacitor.convertFileSrc(uri), { signal });
  if (!response.ok) throw new Error(response.statusText);
  return response.blob();
}

async function receiveShare({ files }: ShareReceivedEvent) {
  const form = new FormData();
  let unreadable = false;
  for (const file of files) {
    let shared: File;
    try {
      const controller = new AbortController();
      const blob = await withTimeout(readFile(file.uri, controller.signal), 15_000, controller);
      const type = file.mimeType === "application/octet-stream" ? "" : file.mimeType;
      shared = new File([blob], file.name, { type });
    } catch {
      unreadable = true;
      shared = new File([], file.name, { type: "application/octet-stream" });
    } finally {
      void sharedFile?.delete({ path: file.uri }).catch(() => undefined);
    }
    form.append("files", shared, shared.name);
  }
  if (!form.has("files")) return;
  try {
    const cache = await withTimeout(caches.open("mediwise-share"));
    form.set("sharedAt", String(Date.now()));
    await withTimeout(cache.put("/share-target/files", new Response(form)));
  } catch {
    window.alert(
      document.documentElement?.lang === "hi"
        ? "MediWise फ़ाइलें सहेज नहीं सका। फ़ाइलें फिर से साझा करें।"
        : "MediWise could not save the files. Share the files again.",
    );
    return;
  }
  if (unreadable) {
    window.alert(
      document.documentElement?.lang === "hi"
        ? "MediWise कुछ फ़ाइलें पढ़ नहीं सका। उन फ़ाइलों को फिर से चुनें।"
        : "MediWise could not read some files. Select those files again.",
    );
  }
  location.assign("/reports/upload?shared=1");
}

void App.addListener("appUrlOpen", openLink).catch(() => undefined);
void CapacitorShareTarget.addListener("shareReceived", receiveShare).catch(() => undefined);

const openOverlay = ["dialog", "alertdialog", "menu", "listbox"]
  .map((role) => `[role="${role}"][data-state="open"]`)
  .join(", ");

function handleBack({ canGoBack }: BackButtonListenerEvent) {
  if (document.querySelector(openOverlay)) {
    const target = document.activeElement ?? document;
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  } else if (canGoBack) {
    history.back();
  } else {
    void App.minimizeApp().catch(() => undefined);
  }
}

function watchTheme() {
  const tags = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
  const dark = window.matchMedia("(prefers-color-scheme: dark)");

  function updateSystemBars() {
    const color = tags.find(
      (tag) => !tag.media || tag.media.includes("dark") === dark.matches,
    )?.content;
    if (!color || !/^#[0-9a-f]{6}$/i.test(color)) return;

    const rgb = Number.parseInt(color.slice(1), 16);
    const brightness = 0.299 * (rgb >> 16) + 0.587 * ((rgb >> 8) & 255) + 0.114 * (rgb & 255);
    const style = brightness < 128 ? SystemBarsStyle.Dark : SystemBarsStyle.Light;
    if (platform === "android") {
      void StatusBar.setBackgroundColor({ color }).catch(() => undefined);
    }
    void SystemBars.setStyle({ style }).catch(() => undefined);
  }

  const observer = new MutationObserver(updateSystemBars);
  for (const tag of tags) observer.observe(tag, { attributes: true });
  dark.addEventListener("change", updateSystemBars);
  updateSystemBars();
}

function scrollFocusedField() {
  const field = document.activeElement;
  if (field?.tagName === "INPUT" || field?.tagName === "TEXTAREA") {
    field.scrollIntoView({ block: "center" });
  }
}

function watchLaunch() {
  const pending = pendingLaunchRetry;
  pendingLaunchRetry = undefined;
  restartLaunchRetry = undefined;

  const root = document.querySelector("#root");
  if (!root) return;
  const recoveryCard = "main[data-callback-recovery]";
  const hasRoute = () =>
    [...root.children].some(
      (child) =>
        !child.matches(recoveryCard) &&
        !child.matches("section[aria-live]") &&
        !(
          child.matches('div[role="status"][aria-live="polite"]') &&
          child.querySelector('[data-slot="skeleton"]')
        ),
    );
  if (hasRoute()) return;
  const hindi = document.documentElement.lang === "hi";
  const loadingText = hindi ? "MediWise खुल रहा है।" : "MediWise is loading.";
  const message = document.createElement("div");
  message.setAttribute("role", "status");
  message.style.cssText =
    "padding: max(2rem, env(safe-area-inset-top)) 1rem; overflow-wrap: anywhere";
  let failure: ReturnType<typeof setTimeout> | undefined;
  let activeRetry: HTMLButtonElement | undefined;

  const updateMessageVisibility = () => {
    message.hidden =
      failure === undefined && [...root.children].some((child) => child.matches(recoveryCard));
  };

  const loading = setTimeout(() => {
    updateMessageVisibility();
    if (!activeRetry) message.textContent = loadingText;
    root.after(message);
  }, 3000);

  function clearRetry() {
    clearTimeout(failure);
    failure = undefined;
    if (activeRetry) message.textContent = loadingText;
    activeRetry = undefined;
    updateMessageVisibility();
  }

  function scheduleRetry(delay: number, reportPath?: string) {
    clearRetry();
    failure = setTimeout(() => {
      message.textContent = hindi ? "MediWise नहीं खुल सका।" : "MediWise could not load.";
      const retry = document.createElement("button");
      retry.textContent = hindi ? "फिर से कोशिश करें" : "Try again";
      retry.style.display = "block";
      retry.style.minHeight = "48px";
      retry.style.minWidth = "48px";
      retry.style.textDecoration = "underline";
      retry.onclick = () => {
        if (activeRetry !== retry) return;
        if (reportPath) location.assign(reportPath);
        else location.reload();
      };
      activeRetry = retry;
      message.append(retry);
    }, delay);
    updateMessageVisibility();
  }

  const canReload = location.pathname !== "/auth/callback";
  restartLaunchRetry = (reportPath) => {
    if (canReload || reportPath) scheduleRetry(launchRetryDelay, reportPath);
    else clearRetry();
  };
  if (canReload || pending?.reportPath) {
    const delay = pending ? Math.max(0, pending.deadline - Date.now()) : launchRetryDelay;
    scheduleRetry(delay, pending?.reportPath);
  }

  const observer = new MutationObserver(() => {
    if (!hasRoute()) {
      updateMessageVisibility();
      return;
    }
    clearTimeout(loading);
    clearRetry();
    restartLaunchRetry = undefined;
    message.remove();
    observer.disconnect();
  });
  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["role", "aria-live", "data-slot", "data-callback-recovery"],
  });
}

function start() {
  void App.addListener("backButton", handleBack).catch(() => undefined);
  void Keyboard.addListener("keyboardDidShow", scrollFocusedField).catch(() => undefined);
  watchTheme();
}

function hideSplash() {
  void SplashScreen.hide().catch(() => undefined);
}

if (document.readyState === "loading") {
  document.addEventListener("readystatechange", watchLaunch, { once: true });
  document.addEventListener("DOMContentLoaded", start, { once: true });
} else {
  watchLaunch();
  start();
}

if (document.readyState === "complete") {
  hideSplash();
} else {
  window.addEventListener("load", hideSplash, { once: true });
}
