import {
  AuthClient,
  AuthRetryableFetchError,
  AuthSessionMissingError,
  isAuthSessionMissingError,
  type Session,
} from "@supabase/auth-js";
import { getT } from "@/common/hooks/use-locale";
import { getNativeBridge } from "@/common/platform/native";
import {
  AccountChangedError,
  accountOwner,
  storedUserId,
  watchAccount,
} from "@/common/utils/account-generation";
import { createListeners } from "@/common/utils/listeners";
import { env } from "@/config/env";

const url = env.supabaseUrl.trim();
const baseUrl = new URL(url.endsWith("/") ? url : url + "/");
const anonKey = env.supabaseAnonKey;
if (!anonKey) throw new Error("supabaseKey is required.");

const callbackExchange =
  typeof window !== "undefined" &&
  getNativeBridge() &&
  window.location.pathname === "/auth/callback"
    ? new AbortController()
    : undefined;

const refreshRefusalCodes = new Set([
  "refresh_token_not_found",
  "refresh_token_already_used",
  "session_not_found",
  "session_expired",
  "user_banned",
  "user_not_found",
]);

async function isRefreshOutage(input: string, method: string | undefined, response: Response) {
  if (method !== "POST") return false;
  const url = new URL(input);
  if (!url.pathname.endsWith("/token") || url.searchParams.get("grant_type") !== "refresh_token") {
    return false;
  }
  const { status } = response;
  if ((status >= 500 && status <= 504) || (status >= 520 && status <= 530)) return false;
  if (!response.ok && status !== 400 && status !== 401 && status !== 403) return true;
  let body: Record<string, unknown> | null;
  try {
    body = await response.clone().json();
  } catch (error) {
    if (!response.ok) return true;
    return (
      typeof error === "object" && error !== null && "name" in error && error.name === "SyntaxError"
    );
  }
  if (status === 403) return false;
  if (!body || typeof body !== "object") return true;
  if (response.ok) return !body.access_token || !body.refresh_token || !body.expires_in;
  if (body.error === "invalid_grant") return false;
  for (const code of [body.code, body.error_code]) {
    if (typeof code === "string" && refreshRefusalCodes.has(code)) return false;
  }
  return ![body.message, body.msg, body.error_description].some(
    (text) => typeof text === "string" && /refresh token/i.test(text),
  );
}

class BrowserAuthClient extends AuthClient {
  private readonly refreshOutages = createListeners();
  readonly onRefreshOutage = this.refreshOutages.subscribe;
  readonly sessionStorageKey = this.storageKey;
  private readonly verifierKey = this.storageKey + "-code-verifier";
  private readonly updates = new Set<{ bearer: string; signal: AbortSignal; refused: boolean }>();
  private readonly verifiers = new WeakMap<Error, string>();

  constructor(options: ConstructorParameters<typeof AuthClient>[0]) {
    const updateBearers = new Set<string>();
    super({
      ...options,
      fetch: async (input, init) => {
        const updating =
          init?.method === "PUT" && new URL(String(input)).pathname.endsWith("/user");
        const bearer = updating ? new Headers(init.headers).get("Authorization") : null;
        if (updating) {
          const update = [...this.updates].find(
            (call) => !call.signal.aborted && call.bearer === bearer,
          );
          if (!update) {
            for (const pending of this.updates) pending.refused = true;
            throw new AccountChangedError();
          }
          this.updates.delete(update);
        }
        const signal =
          callbackExchange &&
          init?.method === "POST" &&
          new URL(String(input)).searchParams.get("grant_type") === "pkce"
            ? callbackExchange.signal
            : undefined;
        if (signal?.aborted) throw signal.reason;
        const response = await fetch(input, signal ? { ...init, signal } : init);
        if (signal && !signal.aborted) await response.clone().arrayBuffer();
        if (signal?.aborted) throw signal.reason;
        if (await isRefreshOutage(String(input), init?.method, response)) {
          return new Response("{}", { status: 429 });
        }
        if (response.ok && bearer) updateBearers.add(bearer);
        return response;
      },
    });

    const refreshAccessToken = this["_refreshAccessToken"].bind(this);
    const notifiedTokens = new Set<string>();
    this["_refreshAccessToken"] = async (refreshToken: string) => {
      const result = await refreshAccessToken(refreshToken);
      if (result.error?.status !== 429) return result;
      result.error = new AuthRetryableFetchError(result.error.message, 429);

      const session = await this.readStoredSession();
      if (
        !notifiedTokens.has(refreshToken) &&
        session?.refresh_token === refreshToken &&
        typeof session.expires_at === "number" &&
        session.expires_at * 1000 <= Date.now()
      ) {
        notifiedTokens.add(refreshToken);
        this.refreshOutages.notify();
      }
      return result;
    };

    const saveSession = this["_saveSession"].bind(this);
    this["_saveSession"] = async (session: Session) => {
      if (!updateBearers.has(`Bearer ${session.access_token}`)) return saveSession(session);

      const current = await this.readStoredSession();
      if (
        typeof current?.access_token !== "string" ||
        !current.access_token ||
        typeof current.refresh_token !== "string" ||
        !current.refresh_token ||
        !current.user?.id ||
        current.user.id !== session.user.id
      ) {
        const error = new AuthSessionMissingError();
        const verifier = await this.storage.getItem(this.verifierKey);
        if (verifier) this.verifiers.set(error, verifier);
        throw error;
      }
      for (const key of Object.keys(session)) {
        if (!Object.hasOwn(current, key)) Reflect.deleteProperty(session, key);
      }
      Object.assign(session, current, { user: session.user });
      return saveSession(session);
    };
  }

  private async readStoredSession(): Promise<Session | null> {
    try {
      const stored = await this.storage.getItem(this.storageKey);
      return stored ? JSON.parse(stored) : null;
    } catch {
      return null;
    }
  }

  override async updateUser(...args: Parameters<InstanceType<typeof AuthClient>["updateUser"]>) {
    const { check, signal } = watchAccount();
    const { data, error } = await this.getSession();
    check(data.session?.user.id);
    if (!data.session) {
      return { data: { user: null }, error: error ?? new AuthSessionMissingError() };
    }
    const update = { bearer: `Bearer ${data.session.access_token}`, signal, refused: false };
    this.updates.add(update);
    const result = await super.updateUser(...args).finally(() => {
      const unsent = this.updates.delete(update);
      check();
      if (unsent && update.refused) {
        throw new AccountChangedError(args[0].password ? getT().auth.passwordSaveError : undefined);
      }
    });
    const verifier = result.error && this.verifiers.get(result.error);
    if (verifier && !(await this.storage.getItem(this.verifierKey))) {
      await this.storage.setItem(this.verifierKey, verifier);
    }
    return result;
  }

  cancelCallbackExchange() {
    callbackExchange?.abort();
  }

  forgetRefreshFailure() {
    this["lastRefreshFailure"] = null;
  }

  override async signOut(...args: Parameters<InstanceType<typeof AuthClient>["signOut"]>) {
    if (args[0]?.scope === "local") {
      const { error } = await this.getSession();
      if (
        error &&
        !(isAuthSessionMissingError(error) && (await this.storage.getItem(this.storageKey)))
      ) {
        return { error };
      }
    }
    return super.signOut(...args);
  }

  onStaleSignOut?: (id: string) => void;

  async signOutThisDevice() {
    const { signal } = watchAccount();
    const value = this.storage.getItem(this.storageKey);
    const stored = typeof value === "string" || value === null ? value : await value;
    if (signal.aborted) return;
    if (stored && accountOwner !== undefined) {
      const id = storedUserId(stored);
      if (id && id !== accountOwner) {
        this.onStaleSignOut?.(id);
        return;
      }
    }
    await this["_removeSession"]();
    if (stored) void this.revokeSession(stored).catch(() => undefined);
  }

  private async revokeSession(stored: string) {
    const session: Partial<Session> | null = JSON.parse(stored);
    const accessToken = session?.access_token;
    if (typeof accessToken !== "string" || !accessToken) return;
    const { error } = await this.admin.signOut(accessToken, "local");
    if (error?.status !== 401 && error?.status !== 403) return;

    const refreshToken = session?.refresh_token;
    if (typeof refreshToken !== "string" || !refreshToken) return;
    const { data } = await this["_refreshAccessToken"](refreshToken);
    if (data.session) await this.admin.signOut(data.session.access_token, "local");
  }
}

/**
 * The browser Supabase client.
 *
 * @remarks
 * PKCE sends a `?code=` back, and the client swaps it for a session on page load, so Google, email confirm and reset links need no exchange code of their own.
 */
export const supabase = {
  auth: new BrowserAuthClient({
    url: new URL("auth/v1", baseUrl).href,
    storageKey: `sb-${baseUrl.hostname.split(".")[0]}-auth-token`,
    headers: { Authorization: `Bearer ${anonKey}`, apikey: anonKey },
    flowType: "pkce",
  }),
};
