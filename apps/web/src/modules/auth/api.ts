import { clearCrumbLabels } from "@/common/hooks/use-crumb-label";
import { waitForAccountLocale } from "@/common/hooks/use-locale";
import { getNativeBridge } from "@/common/platform/native";
import { identifyAccount, watchAccount } from "@/common/utils/account-generation";
import { isSignInOutage } from "@/common/utils/problem-error";
import { userRetry } from "@/common/utils/user-retry";
import { env } from "@/config/env";
import { queryClient } from "@/config/query-client";
import { supabase } from "@/lib/supabase";
import { redirect, type ParsedLocation } from "@tanstack/react-router";
import { readCallback } from "./config/callback";

let wakeRequested = false;

export function wakeApi() {
  if (wakeRequested) return;
  wakeRequested = true;
  void fetch(`${env.apiUrl}/health`, { credentials: "omit" }).catch(() => undefined);
}

export function forgetRefreshFailure() {
  supabase.auth.forgetRefreshFailure();
}

userRetry.subscribe(forgetRefreshFailure);

export function onRefreshOutage(listener: () => void) {
  const unsubscribe = supabase.auth.onRefreshOutage(listener);
  return () => {
    unsubscribe();
  };
}

/**
 * Route guard: sends a visitor without a session to `/login`, and keeps the page they asked for.
 *
 * @remarks
 * Offline or during a sign-in outage, an expired session cannot refresh. The guard runs again on navigation, reconnect or retry. An outage resets cached data, because the session cannot be checked.
 */
export async function requireSession({ location }: { location: ParsedLocation }) {
  const { signal } = watchAccount();
  const { data, error } = await supabase.auth.getSession();
  if (!data.session && navigator.onLine !== false) {
    if (isSignInOutage(error)) {
      clearCrumbLabels();
      void queryClient.resetQueries();
      return;
    }
    const url = new URL(location.href, window.location.origin);
    let next = location.href;
    if (url.searchParams.has("q")) {
      url.searchParams.delete("q");
      next = url.pathname + url.search + url.hash;
    }
    throw redirect({ to: "/login", search: next === "/" ? {} : { next }, replace: true });
  }
  if (data.session) {
    if (!signal.aborted) identifyAccount(data.session.user.id);
    await waitForAccountLocale();
  }
}

/** Route guard: sends a signed-in user from a sign-in page to `/`. */
export async function redirectIfSession({ location }: { location: ParsedLocation }) {
  if (location.state.signInRequired) return;
  const { data } = await supabase.auth.getSession();
  if (data.session) throw redirect({ to: "/" });
}

/**
 * Route guard for the sign-in callback.
 *
 * @remarks
 * `getSession` waits for PKCE. The phone route owns this wait so it can display recovery.
 */
export async function finishOAuth({ location }: { location: ParsedLocation }) {
  const { error, next } = readCallback(new URL(location.href, window.location.origin));
  if (error) throw redirect({ to: "/login", search: { error } });
  if (getNativeBridge()) return { callbackNext: next };
  const { data } = await supabase.auth.getSession();
  if (!data.session) throw redirect({ to: "/login", search: { error: "oauth_failed" } });
  throw redirect({ href: next });
}
