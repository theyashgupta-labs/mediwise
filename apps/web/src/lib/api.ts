import type { AppType } from "@mediwise/api";
import { type ClientResponse, hc } from "hono/client";
import { getLocale, getT } from "@/common/hooks/use-locale";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { watchAccount } from "@/common/utils/account-generation";
import {
  isSignInOutage,
  problemError,
  requestFailed,
  signInUnavailableDetail,
} from "@/common/utils/problem-error";
import { env } from "@/config/env";
import { supabase } from "@/lib/supabase";

const senders = new Map<string, string>();

/**
 * Builds the headers of every API call: the session token and the language the user picked.
 *
 * @remarks
 * The API writes catalog and report text in the `Accept-Language` locale, so the header carries the app choice, not the browser list.
 * It waits one task first, so the queries a new page starts in its commit run after the tab tap paints.
 * A switch during session lookup could send the previous account's request with the new account's token.
 */
async function authHeaders(): Promise<Record<string, string>> {
  const accountChanged = watchAccount();
  await new Promise((resume) => setTimeout(resume));
  const { data } = await supabase.auth.getSession();
  if (accountChanged()) requestFailed();
  const language = { "Accept-Language": getLocale() };
  if (!data.session) return language;
  const authorization = `Bearer ${data.session.access_token}`;
  senders.set(authorization, data.session.user.id);
  return { ...language, Authorization: authorization };
}

/**
 * Check the current session before signing out after a 401.
 *
 * @remarks
 * Sign-out fires the `SIGNED_OUT` event, and the router listener sends the user to `/login`. A late response must respect a newer session or a cleared outage message.
 * Account switches do not cancel mutations, so we buffer the full body before checking for a switch and dropping any late response that could write the previous account's data into the new account's cache.
 */
async function authFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  retried = false,
): Promise<Response> {
  const clearsAtStart = signInUnavailable.clearCount();
  const accountChanged = watchAccount();
  const res = await fetch(input, init).catch(requestFailed);
  await res
    .clone()
    .arrayBuffer()
    .catch(() => undefined);
  if (accountChanged()) requestFailed();
  if (res.ok) {
    signInUnavailable.set(undefined);
  } else if (res.status === 401) {
    const { data, error } = await supabase.auth.getSession();
    if (isSignInOutage(error)) {
      const message = getT().common.signInUnavailable;
      if (clearsAtStart === signInUnavailable.clearCount()) signInUnavailable.set(message);
      throw Object.assign(new Error(message), { status: 401 });
    }
    if (data.session) {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const sent = headers.get("Authorization");
      const current = `Bearer ${data.session.access_token}`;
      if (sent !== current) {
        const sender = sent && senders.get(sent);
        if (!sender || sender !== data.session.user.id || retried) return res;
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        if (method.toUpperCase() !== "GET") return res;
        headers.set("Authorization", current);
        return authFetch(input, { ...init, headers }, true);
      }
    }
    await supabase.auth.signOut({ scope: "local" });
  } else if (res.status === 503) {
    const detail = await signInUnavailableDetail(res.clone());
    if (detail && clearsAtStart === signInUnavailable.clearCount()) signInUnavailable.set(detail);
  }
  return res;
}

export const api = hc<AppType>(env.apiUrl, { headers: authHeaders, fetch: authFetch });

type SuccessJson<T extends ClientResponse<unknown>> = Awaited<
  ReturnType<Exclude<T, { ok: false }>["json"]>
>;

export async function request<T extends ClientResponse<unknown>>(response: T | Promise<T>) {
  const res = await response;
  if (!res.ok) throw await problemError(res);
  return res.json().catch(requestFailed) as Promise<SuccessJson<T>>;
}

export async function send(response: ClientResponse<unknown> | Promise<ClientResponse<unknown>>) {
  const res = await response;
  if (!res.ok) throw await problemError(res);
}
