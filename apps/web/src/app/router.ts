import { createRouter } from "@tanstack/react-router";
import { createElement } from "react";
import { LoadingState } from "@/common/components/loading-layout";
import { RouteError, RouteNotFound } from "@/common/components/route-error";
import { clearCrumbLabels } from "@/common/hooks/use-crumb-label";
import { adoptLangParam, clearLocaleSaveError, syncLocale } from "@/common/hooks/use-locale";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { queryClient } from "@/config/query-client";
import { supabase } from "@/lib/supabase";
import { clearAskDraft } from "@/modules/assistant";
import { clearExpiredShare, clearSharedFiles } from "@/modules/reports";
import { routeTree } from "@/routeTree.gen";

const landingUrl = new URL(location.href);
if (adoptLangParam(landingUrl)) history.replaceState(history.state, "", landingUrl);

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

function dropAccountData() {
  clearAskDraft();
  signInUnavailable.set(undefined);
  clearLocaleSaveError();
  void clearSharedFiles();
  clearCrumbLabels();
  for (const query of queryClient.getQueryCache().getAll()) query.reset();
}

function changeAccount(id: string) {
  if (lastUserId && lastUserId !== id) {
    dropAccountData();
    queryClient.clear();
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

window.addEventListener("storage", ({ key, newValue }) => {
  if (key !== supabase.auth.sessionStorageKey) return;
  if (newValue === null) return signedOut();
  let id: unknown;
  try {
    id = JSON.parse(newValue)?.user?.id;
  } catch {
    return;
  }
  if (typeof id === "string" && id) changeAccount(id);
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
