import { createRouter } from "@tanstack/react-router";
import { createElement } from "react";
import { toast } from "sonner";
import { LoadingState } from "@/common/components/loading-layout";
import { RouteError, RouteNotFound } from "@/common/components/route-error";
import { clearCrumbLabels } from "@/common/hooks/use-crumb-label";
import { adoptLangParam, clearLocaleSaveError, syncLocale } from "@/common/hooks/use-locale";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { startNewAccount } from "@/common/utils/account-generation";
import { tryStorage } from "@/common/utils/try-storage";
import { queryClient } from "@/config/query-client";
import { supabase } from "@/lib/supabase";
import { clearAskDraft } from "@/modules/assistant";
import { clearExpiredShare, clearSharedFiles } from "@/modules/reports";
import { routeTree } from "@/routeTree.gen";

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

let lastUserId: string | undefined;
let reloadTimer: number | undefined;

function dropAccountData() {
  startNewAccount();
  clearAskDraft();
  signInUnavailable.set(undefined);
  clearLocaleSaveError();
  void clearSharedFiles();
  clearCrumbLabels();
  for (const query of queryClient.getQueryCache().getAll()) query.reset();
}

function revealSignIn() {
  toast.dismiss();
  if (document.querySelector("[data-sonner-toast]")) requestAnimationFrame(revealSignIn);
  else showPage();
}

function showSignIn() {
  if (document.documentElement.style.opacity !== "0") return;
  const unsubscribe = router.subscribe("onResolved", ({ toLocation }) => {
    if (toLocation.pathname !== "/login") return;
    unsubscribe();
    revealSignIn();
  });
  void router.navigate({ to: "/login", replace: true, state: { signInRequired: true } });
}

function changeAccount(id: string) {
  if (lastUserId && lastUserId !== id) {
    dropAccountData();
    queryClient.clear();
    window.clearTimeout(reloadTimer);
    reloadTimer = window.setTimeout(showSignIn, 10_000);
    if (location.pathname === "/ask") location.replace("/ask");
    else location.reload();
  }
  lastUserId = id;
}

function signedOut() {
  lastUserId = undefined;
  dropAccountData();
  void router.navigate({ to: "/login" }).then(() => {
    if (lastUserId) void queryClient.resetQueries();
    else queryClient.clear();
    clearCrumbLabels();
  });
}

supabase.auth.onAuthStateChange((event, session) => {
  if (event === "SIGNED_OUT") return signedOut();
  if (session?.user.id) changeAccount(session.user.id);
  if ((event === "SIGNED_IN" || event === "INITIAL_SESSION") && session) void syncLocale(session);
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
  cachedUserId = undefined;
  document.documentElement.style.opacity = "";
}

window.addEventListener("pagehide", ({ persisted }) => {
  if (!persisted) return;
  cachedUserId ??= lastUserId;
  document.documentElement.style.opacity = "0";
});

window.addEventListener("pageshow", ({ persisted }) => {
  if (!persisted) return;
  const stored = tryStorage(() => localStorage.getItem(supabase.auth.sessionStorageKey), null);
  const id = storedUserId(stored);
  if (!cachedUserId || (id === cachedUserId && id === lastUserId)) return showPage();
  if (id && id !== cachedUserId) lastUserId = cachedUserId;
  if (id && lastUserId) return changeAccount(id);

  function stopWaiting() {
    unsubscribe();
    window.clearTimeout(fallback);
    window.removeEventListener("pagehide", stopWaiting);
  }

  const fallback = window.setTimeout(() => {
    stopWaiting();
    location.replace("/login");
  }, 10_000);
  const unsubscribe = router.subscribe("onResolved", ({ toLocation }) => {
    stopWaiting();
    if (toLocation.pathname === "/login") revealSignIn();
    else location.replace("/login");
  });
  window.addEventListener("pagehide", stopWaiting);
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
