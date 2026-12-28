import type { AppType } from "@mediwise/api";
import { type ClientResponse, hc } from "hono/client";
import { getLocale, getT } from "@/common/hooks/use-locale";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { accountOwner, watchAccount } from "@/common/utils/account-generation";
import {
  isSignInOutage,
  problemError,
  requestFailed,
  signInUnavailableDetail,
} from "@/common/utils/problem-error";
import { env } from "@/config/env";
import { supabase } from "@/lib/supabase";

const senders = new Map<string, string>();
const signOutResponses = new WeakMap<object, AbortSignal>();

/**
 * Builds the headers of every API call: the session token and the language the user picked.
 *
 * @remarks
 * The API writes catalog and report text in the `Accept-Language` locale, so the header carries the app choice, not the browser list.
 * It waits one task first, so the queries a new page starts in its commit run after the tab tap paints.
 */
async function authHeaders(): Promise<Record<string, string>> {
  const { check } = watchAccount();
  await new Promise((resume) => setTimeout(resume));
  const { data } = await supabase.auth.getSession();
  check(data.session?.user.id);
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
 * Sign-out fires the `SIGNED_OUT` event, and the router listener sends the user to `/login`. A late response must not sign out a newer session, restore a cleared outage message or write to the new cache after an account switch.
 */
async function authFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  retried = false,
): Promise<Response> {
  const clearsAtStart = signInUnavailable.clearCount();
  const { check } = watchAccount();
  const res = await fetch(input, init).catch(() => {
    check();
    requestFailed();
  });
  await res
    .clone()
    .arrayBuffer()
    .catch(() => undefined);
  check();
  if (res.ok) {
    signInUnavailable.set(undefined);
  } else if (res.status === 401) {
    const { data, error } = await supabase.auth.getSession();
    check();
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
    signOutResponses.set(res, watchAccount().signal);
  } else if (res.status === 503) {
    const detail = await signInUnavailableDetail(res.clone());
    check();
    if (detail && clearsAtStart === signInUnavailable.clearCount()) signInUnavailable.set(detail);
  }
  return res;
}

export const api = hc<AppType>(env.apiUrl, { headers: authHeaders, fetch: authFetch });

type SuccessJson<T extends ClientResponse<unknown>> = Awaited<
  ReturnType<Exclude<T, { ok: false }>["json"]>
>;

async function readResponse<T extends ClientResponse<unknown>>(response: T | Promise<T>) {
  const { check } = watchAccount();
  const res = await response;
  if (!res.ok) {
    const error = await problemError(res);
    if (accountOwner || signOutResponses.get(res) !== watchAccount().signal) check();
    throw error;
  }
  check();
  return res;
}

export async function request<T extends ClientResponse<unknown>>(response: T | Promise<T>) {
  const { check } = watchAccount();
  const res = await readResponse(response);
  return res.json().catch(requestFailed).finally(check) as Promise<SuccessJson<T>>;
}

export async function send(response: ClientResponse<unknown> | Promise<ClientResponse<unknown>>) {
  await readResponse(response);
}
