import { createRouter } from "@tanstack/react-router";
import { createElement } from "react";
import { toast } from "sonner";
import { LoadingState } from "@/common/components/loading-layout";
import { RouteError, RouteNotFound } from "@/common/components/route-error";
import { clearCrumbLabels } from "@/common/hooks/use-crumb-label";
import { adoptLangParam, clearLocaleSaveError, syncLocale } from "@/common/hooks/use-locale";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import {
  accountOwner,
  identifyAccount,
  startNewAccount,
  watchAccount,
} from "@/common/utils/account-generation";
import { tryStorage } from "@/common/utils/try-storage";
import { queryClient } from "@/config/query-client";
import { supabase } from "@/lib/supabase";
import { clearAskDraft } from "@/modules/assistant";
import { clearExpiredShare, clearSharedFiles } from "@/modules/reports";
import { routeTree } from "@/routeTree.gen";
import { setAccountRecovery } from "./account-recovery";

const landingUrl = new URL(location.href);
if (adoptLangParam(landingUrl)) history.replaceState(history.state, "", landingUrl);
if (history.state?.signInRequired) {
  history.replaceState({ ...history.state, signInRequired: undefined }, "");
}

export const router = createRouter({
  routeTree,
  scrollRestoration: true,
  defaultErrorComponent: RouteError,
  defaultNotFoundComponent: RouteNotFound,
});

router.subscribe("onBeforeNavigate", ({ toLocation }) => {
  if (toLocation.pathname !== "/ask") clearAskDraft();
});

router.subscribe("onResolved", () => {
  if (watchAccount().signal.aborted) dismissAccountToasts();
});

export function showStartupLoading(app: typeof router) {
  app.options.defaultPendingComponent = () => createElement(LoadingState, { variant: "page" });
  app.options.defaultPendingMs = 0;
  app.options.defaultPendingMinMs = 0;
  const unsubscribe = app.subscribe("onResolved", () => {
    delete app.options.defaultPendingMs;
    delete app.options.defaultPendingMinMs;
    unsubscribe();
  });
}

supabase.auth.onRefreshOutage(() => void router.invalidate());

let reloadTimer: number | undefined;
let leaving: symbol | undefined;

function dismissAccountToasts() {
  const dismissed = toast
    .getToasts()
    .map((item) => item.id)
    .filter((toastId) => toastId !== "account-deleted");
  for (const toastId of dismissed) toast.dismiss(toastId);
  return dismissed;
}

function dropAccountData(id?: string) {
  startNewAccount(id ?? null, Boolean(id));
  const dismissed = dismissAccountToasts();
  clearAskDraft();
  signInUnavailable.set(undefined);
  clearLocaleSaveError();
  void clearSharedFiles();
  clearCrumbLabels();
  for (const query of queryClient.getQueryCache().getAll()) query.reset();
  return dismissed;
}

let cancelWait: (() => void) | undefined;

function waitForSignIn(dismissed: (string | number)[]) {
  cancelWait?.();
  window.clearTimeout(reloadTimer);
  if (document.documentElement.style.opacity !== "0") return;

  function stopWaiting() {
    unsubscribe();
    window.clearTimeout(fallback);
    if (frame) window.cancelAnimationFrame(frame);
    cancelWait = undefined;
  }

  function replace() {
    stopWaiting();
    const retry = () => location.replace("/login");
    reloadTimer = window.setTimeout(() => {
      setAccountRecovery({ message: "loginStalled", retry });
      document.documentElement.style.opacity = "";
    }, 15_000);
    retry();
  }

  function reveal() {
    if (router.state.location.pathname !== "/login") return replace();
    toast.dismiss();
    if (document.querySelector("[data-sonner-toast]")) {
      frame = window.requestAnimationFrame(reveal);
      return;
    }
    stopWaiting();
    if (watchAccount().signal.aborted) startNewAccount(accountOwner);
    showPage();
  }

  let frame = 0;
  const fallback = window.setTimeout(replace, 10_000);
  const unsubscribe = router.subscribe("onResolved", ({ toLocation }) => {
    if (toLocation.pathname !== "/login") return replace();
    for (const id of dismissed) toast.dismiss(id);
    reveal();
  });
  cancelWait = stopWaiting;
}

function showSignIn(dismissed: (string | number)[]) {
  if (document.documentElement.style.opacity !== "0") return;
  waitForSignIn(dismissed);
  void router.navigate({ to: "/login", replace: true, state: { signInRequired: true } });
}

function changeAccount(id: string) {
  if (accountOwner === id && (!leaving || watchAccount().signal.aborted)) return;
  if (!leaving && !accountOwner) return identifyAccount(id);
  reloadAccount(id);
}

function reloadAccount(id: string) {
  cancelWait?.();
  const dismissed = dropAccountData(id);
  queryClient.clear();
  window.clearTimeout(reloadTimer);
  if (document.documentElement.style.opacity === "0") {
    reloadTimer = window.setTimeout(() => showSignIn(dismissed), 10_000);
  } else {
    setAccountRecovery({ message: "accountChanged", retry: reloadPage });
  }
  reloadPage();
}

function reloadPage() {
  if (location.pathname === "/ask") location.replace("/ask");
  else location.reload();
}

function signedOut() {
  if (navigator.onLine === false) {
    cachedUserId ??= accountOwner ?? undefined;
    document.documentElement.style.opacity = "0";
  }
  const departure = Symbol();
  leaving = departure;
  const dismissed = dropAccountData();
  waitForSignIn(dismissed);
  void router.navigate({ to: "/login" }).then(() => {
    if (leaving !== departure) return;
    leaving = undefined;
    dismissAccountToasts();
    if (!accountOwner) {
      queryClient.clear();
      if (router.state.location.pathname === "/login") setAccountRecovery();
    }
    clearCrumbLabels();
  });
}

supabase.auth.onStaleSignOut = reloadAccount;

supabase.auth.onAuthStateChange((event, session) => {
  if (event === "SIGNED_OUT") return signedOut();
  if (session?.user.id) changeAccount(session.user.id);
  if ((event === "SIGNED_IN" || event === "INITIAL_SESSION") && session) {
    if (!watchAccount().signal.aborted) void syncLocale(session);
  }
  void clearExpiredShare();
});

function storedUserId(value: string | null) {
  if (!value) return;
  const id: unknown = tryStorage(() => JSON.parse(value)?.user?.id, undefined);
  return typeof id === "string" && id ? id : undefined;
}

window.addEventListener("storage", ({ key, newValue }) => {
  if (key !== supabase.auth.sessionStorageKey) return;
  if (newValue === null) return signedOut();
  const id = storedUserId(newValue);
  if (id) changeAccount(id);
});

let cachedUserId: string | undefined;

function showPage() {
  setAccountRecovery();
  cachedUserId = undefined;
  document.documentElement.style.opacity = "";
}

window.addEventListener("pagehide", ({ persisted }) => {
  cancelWait?.();
  window.clearTimeout(reloadTimer);
  if (!persisted) return;
  cachedUserId ??= accountOwner ?? undefined;
  document.documentElement.style.opacity = "0";
});

window.addEventListener("pageshow", ({ persisted }) => {
  if (!persisted) return;
  const stored = tryStorage(() => localStorage.getItem(supabase.auth.sessionStorageKey), null);
  const id = storedUserId(stored);
  if (!leaving) {
    if (!cachedUserId) return showPage();
    if (id === cachedUserId && id === accountOwner && !watchAccount().signal.aborted) {
      return showPage();
    }
  }
  if (id && (id !== cachedUserId || accountOwner)) return reloadAccount(id);
  signedOut();
});

declare module "@tanstack/react-router" {
  interface HistoryState {
    signInRequired?: boolean;
  }

  interface Register {
    router: typeof router;
  }
}
