import { createRouter } from "@tanstack/react-router";
import { createElement } from "react";
import { LoadingState } from "@/common/components/loading-layout";
import { RouteError, RouteNotFound } from "@/common/components/route-error";
import { clearCrumbLabels } from "@/common/hooks/use-crumb-label";
import { adoptLangParam, clearLocaleSaveError, syncLocale } from "@/common/hooks/use-locale";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { queryClient } from "@/config/query-client";
import { supabase } from "@/lib/supabase";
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

supabase.auth.onAuthStateChange((event, session) => {
  if ((event === "SIGNED_IN" || event === "INITIAL_SESSION") && session) void syncLocale(session);
  if (event !== "SIGNED_OUT") {
    void clearExpiredShare();
    return;
  }
  signInUnavailable.set(undefined);
  clearLocaleSaveError();
  void clearSharedFiles();
  void router.navigate({ to: "/login" }).then(() => {
    queryClient.clear();
    clearCrumbLabels();
  });
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
