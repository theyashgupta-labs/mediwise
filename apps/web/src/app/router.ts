import { createRouter } from "@tanstack/react-router";
import { createElement } from "react";
import { LoadingState } from "@/common/components/loading-layout";
import { RouteError, RouteNotFound } from "@/common/components/route-error";
import { clearCrumbLabels } from "@/common/hooks/use-crumb-label";
import { adoptLangParam, syncLocale } from "@/common/hooks/use-locale";
import { queryClient } from "@/config/query-client";
import { supabase } from "@/lib/supabase";
import { clearExpiredShare, clearSharedFiles } from "@/modules/reports";
import { routeTree } from "@/routeTree.gen";

const landingUrl = new URL(location.href);
if (adoptLangParam(landingUrl)) history.replaceState(history.state, "", landingUrl);

export const router = createRouter({
  routeTree,
  scrollRestoration: true,
  defaultPendingComponent: () => createElement(LoadingState, { variant: "page" }),
  defaultPendingMs: 0,
  defaultPendingMinMs: 0,
  defaultErrorComponent: RouteError,
  defaultNotFoundComponent: RouteNotFound,
});

supabase.auth.onAuthStateChange((event, session) => {
  if ((event === "SIGNED_IN" || event === "INITIAL_SESSION") && session) void syncLocale(session);
  if (event !== "SIGNED_OUT") {
    void clearExpiredShare();
    return;
  }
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
