/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const host = "https://abcdefghij.supabase.co";
const key = "sb-abcdefghij-auth-token";
const verifierKey = key + "-code-verifier";
const credentials = { email: "asha@example.com", password: "example-password" };
const session = {
  access_token: "sample-access",
  refresh_token: "sample-refresh",
  token_type: "bearer",
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: {
    id: "sample-user",
    aud: "authenticated",
    role: "authenticated",
    email: credentials.email,
    app_metadata: { provider: "email" },
    user_metadata: { locale: "en" },
    identities: [],
    created_at: "2026-10-01T00:00:00Z",
  },
};

const requests: Request[] = [];
const clients: (typeof import("./supabase").supabase.auth)[] = [];

async function loadClient(url = host) {
  vi.resetModules();
  vi.stubEnv("VITE_SUPABASE_URL", url);
  const { supabase } = await import("./supabase");
  clients.push(supabase.auth);
  return supabase.auth;
}

function stored(name = key): unknown {
  return JSON.parse(localStorage.getItem(name) ?? "null");
}

beforeEach(() => {
  vi.stubEnv("VITE_SUPABASE_ANON_KEY", "sample-key");
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    switch (new URL(request.url).pathname) {
      case "/auth/v1/token":
        return Response.json(session);
      case "/auth/v1/signup":
      case "/auth/v1/user":
        return Response.json(session.user);
      case "/auth/v1/recover":
      case "/auth/v1/logout":
        return Response.json({});
      default:
        return Response.json({}, { status: 400 });
    }
  });
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
  localStorage.clear();
  requests.length = 0;
  vi.unstubAllGlobals();
  delete window.mediwiseNative;
  vi.unstubAllEnvs();
});

test("loading the client rejects an empty anon key", async () => {
  vi.stubEnv("VITE_SUPABASE_ANON_KEY", "");
  await expect(loadClient()).rejects.toThrow(new Error("supabaseKey is required."));
});

test.each([
  [host, key],
  [host + "/", key],
  ["http://localhost:54321", "sb-localhost-auth-token"],
  ["http://127.0.0.1:54321", "sb-127-auth-token"],
  ["https://login.example.com", "sb-login-auth-token"],
])("password sign-in at %s stores the full session under %s", async (url, storageKey) => {
  const auth = await loadClient(url);
  expect((await auth.signInWithPassword(credentials)).error).toBeNull();
  expect(requests).toHaveLength(1);
  const [request] = requests;
  expect(request?.method).toBe("POST");
  expect(request?.url).toBe(new URL("/auth/v1/token?grant_type=password", url).href);
  expect(request?.headers.get("apikey")).toBe("sample-key");
  expect(request?.headers.get("Authorization")).toBe("Bearer sample-key");
  expect(await request?.json()).toMatchObject(credentials);
  expect(stored(storageKey)).toStrictEqual(session);
});

async function checkExchange(code: string, verifier: string) {
  const request = requests.at(-1);
  expect(request?.url).toBe(host + "/auth/v1/token?grant_type=pkce");
  expect(request?.method).toBe("POST");
  expect(await request?.json()).toMatchObject({ auth_code: code, code_verifier: verifier });
  expect(stored()).toStrictEqual(session);
  expect(stored(verifierKey)).toBeNull();
}

test("email confirmation exchanges the verifier saved at sign-up on page load", async () => {
  const auth = await loadClient();
  expect((await auth.signUp(credentials)).error).toBeNull();
  expect(requests[0]?.url).toBe(host + "/auth/v1/signup");
  expect(await requests[0]?.json()).toMatchObject({
    ...credentials,
    code_challenge_method: "s256",
  });
  const verifier = stored(verifierKey);
  expect(verifier).toEqual(expect.any(String));
  expect(stored()).toBeNull();
  history.replaceState(null, "", "/?code=confirm");
  const callback = await loadClient();
  await callback.getSession();
  await checkExchange("confirm", String(verifier));
});

test("a reset link restores a recovery session for the password update", async () => {
  const auth = await loadClient();
  expect((await auth.resetPasswordForEmail(credentials.email)).error).toBeNull();
  const verifier = String(stored(verifierKey));
  expect(verifier).toMatch(/^.+\/recovery$/);
  history.replaceState(null, "", "/reset-password?code=reset");
  const callback = await loadClient();
  const listener = vi.fn();
  callback.onAuthStateChange(listener);
  await callback.getSession();
  await checkExchange("reset", verifier.replace("/recovery", ""));
  expect(listener).toHaveBeenCalledWith("PASSWORD_RECOVERY", session);
  const password = "updated-password";
  expect((await callback.updateUser({ password })).error).toBeNull();
  const request = requests.at(-1);
  expect(request?.url).toBe(host + "/auth/v1/user");
  expect(request?.method).toBe("PUT");
  expect(request?.headers.get("Authorization")).toBe("Bearer sample-access");
  expect(await request?.json()).toMatchObject({ password });
});

test.each([location.origin, "me.theyashgupta.mediwise:", "me.theyashgupta.mediwise.test:"])(
  "Google sign-in uses S256 and exchanges the callback code for %s",
  async (origin) => {
    const auth = await loadClient();
    const path = "/auth/callback?next=%2Freports";
    const redirectTo = origin === location.origin ? origin + path : origin + "/" + path;
    const { data } = await auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo, skipBrowserRedirect: true },
    });
    const url = new URL(String(data.url));
    expect(url.origin + url.pathname).toBe(host + "/auth/v1/authorize");
    expect(url.searchParams.get("provider")).toBe("google");
    expect(url.searchParams.get("redirect_to")).toBe(redirectTo);
    expect(url.searchParams.get("code_challenge_method")).toBe("s256");
    const verifier = String(stored(verifierKey));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    expect(url.searchParams.get("code_challenge")).toBe(Buffer.from(digest).toString("base64url"));
    history.replaceState(null, "", path + "&code=google");
    const callback = await loadClient();
    await callback.getSession();
    await checkExchange("google", verifier);
  },
);

test("a cancelled phone exchange discards a late token response before it stores a session", async () => {
  vi.stubEnv("MODE", "native");
  window.mediwiseNative = { platform: "android", getAppId: vi.fn(), openBrowser: vi.fn() };
  history.replaceState(null, "", "/auth/callback?code=sample#sample");
  localStorage.setItem(verifierKey, JSON.stringify("sample-verifier"));
  let reply!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    reply = resolve;
  });
  const started = pauseResponse();
  const fetchToken = vi.fn<typeof fetch>(() => {
    started.release();
    return response;
  });
  vi.stubGlobal("fetch", fetchToken);
  const auth = await loadClient();
  await started.pending;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stateChange = vi.fn();
  auth.onAuthStateChange(stateChange);

  setTimeout(() => auth.cancelCallbackExchange(), 15_000);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fetchToken.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  vi.useRealTimers();
  reply(new Response(JSON.stringify(session)));

  expect((await auth.getSession()).data.session).toBeNull();
  expect(stored()).toBeNull();
  expect(stateChange.mock.calls.map(([event]) => event)).not.toContain("SIGNED_IN");
  expect(fetchToken).toHaveBeenCalledOnce();
});

test("a manually stored session loads without a request", async () => {
  localStorage.setItem(key, JSON.stringify(session));
  const auth = await loadClient();
  expect((await auth.getSession()).data.session).toStrictEqual(session);
  expect(requests).toHaveLength(0);
});

test.each([80, -10])("a session with %i seconds left refreshes on load", async (seconds) => {
  const old = {
    ...session,
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_at: Math.floor(Date.now() / 1000) + seconds,
  };
  localStorage.setItem(key, JSON.stringify(old));
  const auth = await loadClient();
  await auth.initialize();
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(host + "/auth/v1/token?grant_type=refresh_token");
  expect(requests[0]?.headers.get("apikey")).toBe("sample-key");
  expect(await requests[0]?.json()).toMatchObject({ refresh_token: "old-refresh" });
  expect(stored()).toStrictEqual(session);
});

test("tabs share refresh and local sign-out on the session channel", async ({ onTestFinished }) => {
  const channel = new BroadcastChannel(key);
  onTestFinished(() => channel.close());
  const messages = vi.fn();
  channel.onmessage = (message) => messages(message.data);
  localStorage.setItem(key, JSON.stringify({ ...session, access_token: "old-access" }));
  const first = await loadClient();
  const second = await loadClient();
  await Promise.all([first.initialize(), second.initialize()]);
  const listener = vi.fn();
  second.onAuthStateChange(listener);
  await first.refreshSession();
  await vi.waitFor(() => expect(listener).toHaveBeenCalledWith("TOKEN_REFRESHED", session));
  await vi.waitFor(() =>
    expect(messages).toHaveBeenCalledWith({ event: "TOKEN_REFRESHED", session }),
  );
  localStorage.setItem(verifierKey, JSON.stringify("pending"));
  expect((await first.signOut({ scope: "local" })).error).toBeNull();
  expect(requests.at(-1)?.url).toBe(host + "/auth/v1/logout?scope=local");
  expect(stored()).toBeNull();
  expect(stored(verifierKey)).toBeNull();
  await vi.waitFor(() => expect(listener).toHaveBeenCalledWith("SIGNED_OUT", null));
});

async function prepareSignOut() {
  vi.useFakeTimers();
  const auth = await loadClient();
  await auth.initialize();
  const listener = vi.fn();
  auth.onAuthStateChange(listener);
  await vi.advanceTimersByTimeAsync(0);
  listener.mockClear();
  return { auth, listener };
}

function sessionKeys() {
  return Object.keys(localStorage).filter((name) => name.startsWith(key));
}

test.each([
  { seconds: 3600, reply: 204 },
  { seconds: 3600, reply: 401 },
  { seconds: 3600, reply: 403 },
  { seconds: 3600, reply: 500 },
  { seconds: 3600, reply: 503 },
  { seconds: 3600, reply: "throws" },
  { seconds: 3600, reply: "stalled" },
  { seconds: -10, reply: 200 },
  { seconds: -10, reply: 400 },
  { seconds: -10, reply: 401 },
  { seconds: -10, reply: 500 },
  { seconds: -10, reply: 503 },
  { seconds: -10, reply: "throws" },
  { seconds: 80, reply: "throws" },
  { seconds: -10, reply: "offline" },
  { seconds: null, reply: "missing session" },
  { seconds: null, reply: "invalid JSON" },
])(
  "device sign-out clears storage immediately ($seconds seconds left, $reply)",
  async ({ seconds, reply }) => {
    const { auth, listener } = await prepareSignOut();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(reply !== "offline");
    const keysAtRequest: string[][] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      keysAtRequest.push(sessionKeys());
      if (reply === "stalled") return new Promise<Response>(() => undefined);
      if (typeof reply === "string") throw new TypeError("Failed to fetch");
      if (reply === 401 || reply === 403) {
        return Response.json({ code: "bad_jwt", message: "Expired" }, { status: reply });
      }
      return new Response(null, { status: reply });
    });

    if (seconds !== null) {
      const current = { ...session, expires_at: Math.floor(Date.now() / 1000) + seconds };
      localStorage.setItem(key, JSON.stringify(current));
      expect(stored("sb-abcdefghij-auth-token")).toStrictEqual(current);
    } else if (reply === "invalid JSON") {
      localStorage.setItem(key, "{");
    }
    localStorage.setItem(verifierKey, JSON.stringify("pending"));
    localStorage.setItem(key + "-user", JSON.stringify({ user: session.user }));

    const finished = vi.fn();
    const pending = auth.signOutThisDevice().then(finished);
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionKeys()).toEqual([]);
    expect(listener).toHaveBeenCalledExactlyOnceWith("SIGNED_OUT", null);
    expect(finished).toHaveBeenCalledOnce();
    await pending;

    if (seconds === null) {
      expect(requests).toHaveLength(0);
      return;
    }
    const refresh = reply === 401 || reply === 403;
    const urls = [host + "/auth/v1/logout?scope=local"];
    if (refresh) urls.push(host + "/auth/v1/token?grant_type=refresh_token");
    expect(keysAtRequest).toEqual(urls.map(() => []));
    expect(requests.map(({ method, url }) => [method, url])).toEqual(
      urls.map((url) => ["POST", url]),
    );
    if (refresh) expect(await requests[1]?.json()).toEqual({ refresh_token: "sample-refresh" });
    expect(requests[0]?.headers.get("Authorization")).toBe("Bearer sample-access");
  },
);

test.each([503, "throws"])(
  "plain local sign-out preserves the expired session on refresh failure (%s)",
  async (reply) => {
    const { auth, listener } = await prepareSignOut();
    const expired = { ...session, expires_at: Math.floor(Date.now() / 1000) - 10 };
    localStorage.setItem(key, JSON.stringify(expired));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      if (reply === "throws") throw new TypeError("Failed to fetch");
      return Response.json({ message: "Unavailable" }, { status: 503 });
    });

    const pending = auth.signOut({ scope: "local" });
    await vi.advanceTimersByTimeAsync(26_000);
    await pending;
    expect(requests[0]?.url).toBe(host + "/auth/v1/token?grant_type=refresh_token");
    expect(stored("sb-abcdefghij-auth-token")).toStrictEqual(expired);
    expect(listener).not.toHaveBeenCalledWith("SIGNED_OUT", null);
  },
);

function blocked(status: number) {
  return new Response("<html>Access denied</html>", {
    status,
    headers: { "Content-Type": "text/html" },
  });
}

const limited = { message: "Too many requests" };

test.each([
  { reply: "JSON 429", respond: () => Response.json(limited, { status: 429 }) },
  { reply: "empty 429", respond: () => new Response(null, { status: 429 }) },
  { reply: "HTML 429", respond: () => blocked(429) },
  { reply: "HTML 403", respond: () => blocked(403) },
  { reply: "empty 403", respond: () => new Response(null, { status: 403 }) },
  {
    reply: "invalid JSON 403",
    respond: () =>
      new Response("{", { status: 403, headers: { "Content-Type": "application/json" } }),
  },
])("a $reply on refresh keeps the session after one request", async ({ respond }) => {
  const { auth, listener } = await prepareSignOut();
  const outage = vi.fn();
  auth.onRefreshOutage(outage);
  const expired = { ...session, expires_at: Math.floor(Date.now() / 1000) - 10 };
  localStorage.setItem(key, JSON.stringify(expired));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return respond();
  });

  const pending = auth.getSession();
  await vi.advanceTimersByTimeAsync(26_000);
  expect((await pending).error).toMatchObject({ name: "AuthRetryableFetchError", status: 429 });
  expect(outage).toHaveBeenCalledOnce();
  expect(stored()).toStrictEqual(expired);
  expect(listener).not.toHaveBeenCalledWith("SIGNED_OUT", null);
  expect(requests.map(({ method, url }) => [method, url])).toEqual([
    ["POST", host + "/auth/v1/token?grant_type=refresh_token"],
  ]);
});

test.each([
  ...[404, 408, 409, 422, 505, 540, 599].map((status) => ({
    reply: `JSON ${status}`,
    respond: () => Response.json({ message: "Unavailable" }, { status }),
  })),
  { reply: "HTML 400", respond: () => blocked(400) },
  { reply: "HTML 401", respond: () => blocked(401) },
  { reply: "400 with an empty object", respond: () => Response.json({}, { status: 400 }) },
  { reply: "400 with null", respond: () => Response.json(null, { status: 400 }) },
  { reply: "401 with a string", respond: () => Response.json("Unauthorized", { status: 401 }) },
  {
    reply: "401 with an invalid API key",
    respond: () => Response.json({ message: "Invalid API key" }, { status: 401 }),
  },
  { reply: "text 540", respond: () => new Response("Project paused", { status: 540 }) },
  { reply: "200 with an empty object", respond: () => Response.json({}) },
  { reply: "200 with null", respond: () => Response.json(null) },
  { reply: "HTML 200", respond: () => blocked(200) },
  ...["access_token", "refresh_token", "expires_in"].map((field) => ({
    reply: `200 without ${field}`,
    respond: () => Response.json({ ...session, [field]: undefined }),
  })),
])("a $reply on refresh preserves the expired session in storage", async ({ respond }) => {
  const auth = await loadClient();
  await auth.initialize();
  const outage = vi.fn();
  auth.onRefreshOutage(outage);
  const expired = { ...session, expires_at: 1 };
  localStorage.setItem(key, JSON.stringify(expired));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return respond();
  });

  const { data } = await auth.getSession();
  expect(requests[0]?.url).toBe(host + "/auth/v1/token?grant_type=refresh_token");
  expect(stored()).toStrictEqual(expired);
  expect(data.session).toBeNull();
  expect(outage).toHaveBeenCalledOnce();
});

test.each([
  { status: 403, body: { message: "Forbidden" } },
  { status: 400, body: { message: "Invalid refresh token" } },
  { status: 401, body: { message: "Invalid refresh token" } },
  { status: 400, body: { msg: "Refresh Token Not Found" } },
  { status: 401, body: { error_description: "Invalid REFRESH TOKEN" } },
  { status: 400, body: { error: "invalid_grant" } },
  ...[
    "refresh_token_not_found",
    "refresh_token_already_used",
    "session_not_found",
    "session_expired",
    "user_banned",
    "user_not_found",
  ].flatMap((code) => [
    { status: 400, body: { code } },
    { status: 401, body: { error_code: code } },
  ]),
])("a JSON $status refusal with $body removes the session", async ({ status, body }) => {
  const { auth, listener } = await prepareSignOut();
  const outage = vi.fn();
  auth.onRefreshOutage(outage);
  localStorage.setItem(key, JSON.stringify({ ...session, expires_at: 1 }));
  vi.stubGlobal("fetch", async () => Response.json(body, { status }));

  const pending = auth.getSession();
  await vi.advanceTimersByTimeAsync(26_000);
  const { error } = await pending;
  expect(error).not.toBeNull();
  if ("message" in body) expect(error).toMatchObject({ status, message: body.message });
  expect(outage).not.toHaveBeenCalled();
  expect(stored()).toBeNull();
  expect(listener).toHaveBeenCalledExactlyOnceWith("SIGNED_OUT", null);
});

test("a refresh retries a broken 200 response stream and saves the new session", async () => {
  const { auth } = await prepareSignOut();
  const expired = { ...session, refresh_token: "old-refresh", expires_at: 1 };
  localStorage.setItem(key, JSON.stringify(expired));
  const broken = new ReadableStream({
    start(controller) {
      controller.error(new TypeError("Connection closed"));
    },
  });
  const refresh = vi
    .fn(async () => Response.json(session))
    .mockImplementationOnce(async () => new Response(broken));
  vi.stubGlobal("fetch", refresh);

  const pending = auth.getSession();
  await vi.advanceTimersByTimeAsync(26_000);
  expect((await pending).data.session).toStrictEqual(session);
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(stored()).toStrictEqual(session);
});

test("a 429 immediately returns the session when its token has 20 seconds left", async () => {
  const { auth, listener } = await prepareSignOut();
  const outage = vi.fn();
  auth.onRefreshOutage(outage);
  const current = { ...session, expires_at: Math.floor(Date.now() / 1000) + 20 };
  localStorage.setItem(key, JSON.stringify(current));
  const refresh = vi.fn(async () => Response.json(limited, { status: 429 }));
  vi.stubGlobal("fetch", refresh);

  const finished = vi.fn();
  const pending = auth.getSession().then(finished);
  await vi.advanceTimersByTimeAsync(0);
  expect(finished).toHaveBeenCalledExactlyOnceWith({ data: { session: current }, error: null });
  await pending;
  expect(refresh).toHaveBeenCalledOnce();
  expect(stored()).toStrictEqual(current);
  expect(outage).not.toHaveBeenCalled();
  expect(listener).not.toHaveBeenCalledWith("SIGNED_OUT", null);
});

test("a limited refresh sends one POST without the static Response.json method", async () => {
  const { auth } = await prepareSignOut();
  const expired = { ...session, expires_at: 1 };
  localStorage.setItem(key, JSON.stringify(expired));
  class BrowserResponse extends Response {}
  Object.defineProperty(BrowserResponse, "json", { value: undefined });
  vi.stubGlobal("Response", BrowserResponse);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return new Response(null, { status: 429 });
  });

  const pending = auth.getSession();
  await vi.advanceTimersByTimeAsync(26_000);
  expect((await pending).error).toMatchObject({ name: "AuthRetryableFetchError", status: 429 });
  expect(stored()).toStrictEqual(expired);
  expect(requests.map(({ method, url }) => [method, url])).toEqual([
    ["POST", host + "/auth/v1/token?grant_type=refresh_token"],
  ]);
});

test.each([
  { reply: 429, expired: true, notified: true },
  { reply: 429, expired: false, notified: false },
  { reply: 403, expired: true, notified: true },
  { reply: 403, expired: false, notified: false },
  { reply: 540, expired: false, notified: false },
  { reply: 503, expired: true, notified: false },
  { reply: 503, expired: false, notified: false },
  { reply: "network", expired: true, notified: false },
  { reply: "network", expired: false, notified: false },
] as const)(
  "a refresh with $reply and expired=$expired gives notified=$notified",
  async ({ reply, expired, notified }) => {
    const { auth, listener } = await prepareSignOut();
    const outage = vi.fn();
    auth.onRefreshOutage(outage);
    const seconds = expired ? -1 : 60;
    const current = { ...session, expires_at: Math.floor(Date.now() / 1000) + seconds };
    localStorage.setItem(key, JSON.stringify(current));
    const refresh = vi.fn(async () => {
      if (reply === "network") throw new TypeError("Failed to fetch");
      return blocked(reply);
    });
    vi.stubGlobal("fetch", refresh);

    const pending = auth.getSession();
    await vi.advanceTimersByTimeAsync(26_000);
    const result = await pending;
    if (expired) expect(result.error?.name).toBe("AuthRetryableFetchError");
    else expect(result.data.session).toStrictEqual(current);
    if (reply === 503 || reply === "network") expect(refresh.mock.calls.length).toBeGreaterThan(1);
    else expect(refresh).toHaveBeenCalledOnce();
    expect(outage).toHaveBeenCalledTimes(notified ? 1 : 0);
    expect(stored()).toStrictEqual(current);
    expect(listener).not.toHaveBeenCalledWith("SIGNED_OUT", null);
  },
);

test("limited refreshes notify at most once per expired refresh token", async () => {
  const { auth } = await prepareSignOut();
  const outage = vi.fn();
  auth.onRefreshOutage(outage);
  const refresh = vi.fn(async () => blocked(429));
  vi.stubGlobal("fetch", refresh);
  const expired = { ...session, expires_at: 1 };
  localStorage.setItem(key, JSON.stringify(expired));

  await auth.getSession();
  expect(outage).toHaveBeenCalledOnce();
  auth.forgetRefreshFailure();
  await auth.getSession();
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(outage).toHaveBeenCalledOnce();

  localStorage.setItem(key, JSON.stringify({ ...expired, refresh_token: "next-refresh" }));
  auth.forgetRefreshFailure();
  await auth.getSession();
  expect(refresh).toHaveBeenCalledTimes(3);
  expect(outage).toHaveBeenCalledTimes(2);

  localStorage.setItem(key, JSON.stringify(expired));
  auth.forgetRefreshFailure();
  await auth.getSession();
  expect(refresh).toHaveBeenCalledTimes(4);
  expect(outage).toHaveBeenCalledTimes(2);
});

test.each([
  {
    reply: "JSON 429",
    respond: () => Response.json(limited, { status: 429 }),
    error: { status: 429, message: limited.message },
  },
  {
    reply: "HTML 403",
    respond: () => blocked(403),
    error: { name: "AuthUnknownError" },
  },
])("password sign-in preserves a $reply response", async ({ respond, error }) => {
  const auth = await loadClient();
  vi.stubGlobal("fetch", async () => respond());
  expect((await auth.signInWithPassword(credentials)).error).toMatchObject(error);
});

test("forgetting a cached refresh failure lets a recovered service renew the session", async () => {
  const { auth } = await prepareSignOut();
  const expired = { ...session, expires_at: Math.floor(Date.now() / 1000) - 10 };
  localStorage.setItem(key, JSON.stringify(expired));
  const refresh = vi.fn(async () => Response.json({ message: "Unavailable" }, { status: 503 }));
  vi.stubGlobal("fetch", refresh);
  const pending = auth.getSession();
  await vi.advanceTimersByTimeAsync(26_000);
  expect((await pending).error?.name).toBe("AuthRetryableFetchError");
  expect(refresh).toHaveBeenCalled();

  refresh.mockClear().mockImplementation(async () => Response.json(session));
  expect((await auth.getSession()).error?.name).toBe("AuthRetryableFetchError");
  expect(refresh).not.toHaveBeenCalled();
  auth.forgetRefreshFailure();
  expect((await auth.getSession()).data.session).toStrictEqual(session);
  expect(refresh).toHaveBeenCalledOnce();
});

test("local sign-out without a stored session still emits SIGNED_OUT", async () => {
  const { auth, listener } = await prepareSignOut();
  await auth.signOut({ scope: "local" });
  expect(listener).toHaveBeenCalledExactlyOnceWith("SIGNED_OUT", null);
});

test("plain local sign-out emits SIGNED_OUT once on a rejected refresh", async () => {
  const { auth, listener } = await prepareSignOut();
  const expired = { ...session, expires_at: Math.floor(Date.now() / 1000) - 10 };
  localStorage.setItem(key, JSON.stringify(expired));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return Response.json({ message: "Invalid refresh token" }, { status: 400 });
  });

  const { error } = await auth.signOut({ scope: "local" });
  expect(requests.map(({ method, url }) => [method, url])).toEqual([
    ["POST", host + "/auth/v1/token?grant_type=refresh_token"],
  ]);
  expect(listener).toHaveBeenCalledExactlyOnceWith("SIGNED_OUT", null);
  expect(stored()).toBeNull();
  expect(error?.status).toBe(400);
});

test("local sign-out clears an expired session despite cached session_not_found", async () => {
  const { auth, listener } = await prepareSignOut();
  const expiring = { ...session, expires_at: Math.floor(Date.now() / 1000) + 30 };
  localStorage.setItem(key, JSON.stringify(expiring));
  vi.stubGlobal("fetch", async () =>
    Response.json(
      { code: "session_not_found", message: "Session not found" },
      { status: 400, headers: { "X-Supabase-Api-Version": "2024-01-01" } },
    ),
  );

  await auth.getSession();
  await vi.advanceTimersByTimeAsync(31_000);
  expect(stored()).toStrictEqual(expiring);
  await auth.signOut({ scope: "local" });
  expect(stored()).toBeNull();
  expect(listener).toHaveBeenCalledExactlyOnceWith("SIGNED_OUT", null);
});

test("signing out other sessions keeps this browser signed in", async () => {
  const auth = await loadClient();
  await auth.signInWithPassword(credentials);
  expect(stored()).toStrictEqual(session);
  expect((await auth.signOut({ scope: "others" })).error).toBeNull();
  expect(requests.at(-1)?.url).toBe(host + "/auth/v1/logout?scope=others");
  expect(stored()).toStrictEqual(session);
});

const updatedUser = { ...session.user, user_metadata: { locale: "hi" } };
const freshSession = { ...session, access_token: "fresh-access", refresh_token: "fresh-refresh" };
const otherSession = {
  ...session,
  access_token: "other-access",
  refresh_token: "other-refresh",
  user: { ...session.user, id: "other-user", email: "ravi@example.com" },
};

function pauseResponse() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

async function startUpdate({ expired = false, initial = session } = {}) {
  const { auth, listener } = await prepareSignOut();
  const current = expired
    ? { ...initial, expires_at: Math.floor(Date.now() / 1000) - 10 }
    : initial;
  localStorage.setItem(key, JSON.stringify(current));
  const response = pauseResponse();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    const url = new URL(request.url);
    if (request.method === "PUT" && url.pathname === "/auth/v1/user") {
      await response.pending;
      return Response.json(updatedUser);
    }
    if (url.pathname === "/auth/v1/recover") return Response.json({});
    if (url.pathname === "/auth/v1/token") {
      if (url.searchParams.get("grant_type") === "pkce") return Response.json(session);
      const password = url.searchParams.get("grant_type") === "password";
      return Response.json(password ? otherSession : freshSession);
    }
    if (url.pathname === "/auth/v1/logout") return new Response(null, { status: 204 });
    return new Response(null, { status: 400 });
  });

  const update = auth.updateUser({ data: updatedUser.user_metadata });
  await vi.advanceTimersByTimeAsync(0);
  const put = requests.at(-1);
  expect(put?.method).toBe("PUT");
  expect(put?.url).toBe(host + "/auth/v1/user");
  if (expired) {
    expect(requests[0]?.url).toBe(host + "/auth/v1/token?grant_type=refresh_token");
    expect(put?.headers.get("Authorization")).toBe("Bearer fresh-access");
  }
  function finishUpdate() {
    response.release();
    return update;
  }
  return { auth, listener, finishUpdate };
}

test.each([
  { action: "this tab signs out", anotherTab: false, expired: false },
  { action: "another tab signs out", anotherTab: true, expired: false },
  { action: "sign-out follows an expired token refresh", anotherTab: false, expired: true },
])("a pending update cannot restore the session when $action", async ({ anotherTab, expired }) => {
  const { auth, listener, finishUpdate } = await startUpdate({ expired });
  const signingOut = anotherTab ? await loadClient() : auth;
  await signingOut.initialize();
  await signingOut.signOutThisDevice();
  await vi.waitFor(() => expect(listener).toHaveBeenCalledWith("SIGNED_OUT", null));
  expect(localStorage.getItem(key)).toBeNull();
  await finishUpdate();

  const calls = listener.mock.calls;
  const index = calls.findIndex(([event]) => event === "SIGNED_OUT");
  expect.soft(localStorage.getItem(key)).toBeNull();
  expect.soft((await auth.getSession()).data.session).toBeNull();
  expect(calls.slice(index + 1).filter(([, value]) => value !== null)).toEqual([]);
});

test("a reset link still works when an earlier update finishes after sign-out", async () => {
  const { auth, finishUpdate } = await startUpdate();
  await auth.signOutThisDevice();
  expect((await auth.resetPasswordForEmail(credentials.email)).error).toBeNull();
  const verifier = String(stored(verifierKey));
  expect(verifier).toMatch(/^.+\/recovery$/);
  expect((await finishUpdate()).error?.name).toBe("AuthSessionMissingError");

  history.replaceState(null, "", "/reset-password?code=reset");
  const callback = await loadClient();
  expect((await callback.getSession()).data.session).toStrictEqual(session);
  await checkExchange("reset", verifier.replace("/recovery", ""));
});

test("a pending update leaves an unreadable session untouched", async () => {
  const { listener, finishUpdate } = await startUpdate();
  localStorage.setItem(key, "{");
  const result = await finishUpdate();
  expect(result.error?.name).toBe("AuthSessionMissingError");
  expect(localStorage.getItem(key)).toBe("{");
  expect(listener).not.toHaveBeenCalledWith("USER_UPDATED", expect.anything());
});

test("a pending update leaves a different account signed in", async () => {
  const { auth, listener, finishUpdate } = await startUpdate();
  await auth.signOutThisDevice();
  const result = await auth.signInWithPassword({ ...credentials, email: otherSession.user.email });
  expect(result.error).toBeNull();
  expect(stored()).toStrictEqual(otherSession);
  await finishUpdate();
  expect.soft(stored()).toStrictEqual(otherSession);
  expect(listener.mock.lastCall?.[1]).toStrictEqual(otherSession);
});

test("a user update saves the new user and emits USER_UPDATED", async () => {
  const { listener, finishUpdate } = await startUpdate();
  expect((await finishUpdate()).error).toBeNull();
  const updated = { ...session, user: updatedUser };
  expect(stored()).toStrictEqual(updated);
  expect(listener).toHaveBeenCalledWith("USER_UPDATED", updated);
});

test("a pending update keeps the refreshed session without restoring provider tokens", async () => {
  const initial = {
    ...session,
    provider_token: "sample-provider-access",
    provider_refresh_token: "sample-provider-refresh",
  };
  const { auth, listener, finishUpdate } = await startUpdate({ initial });
  expect((await auth.refreshSession()).error).toBeNull();
  expect(stored()).toStrictEqual(freshSession);
  const result = await finishUpdate();
  expect(result.error).toBeNull();
  expect(result.data.user).toStrictEqual(updatedUser);
  const updated = { ...freshSession, user: updatedUser };
  expect(stored()).toStrictEqual(updated);
  expect(listener).toHaveBeenCalledWith("USER_UPDATED", updated);
});

test.each([401, 403, 503])(
  "device sign-out refreshes only if the server rejects the bearer with an auth error (%i)",
  async (status) => {
    const { auth, listener } = await prepareSignOut();
    const expired = { ...session, expires_at: Math.floor(Date.now() / 1000) - 10 };
    localStorage.setItem(key, JSON.stringify(expired));
    const response = pauseResponse();
    const keysAtRequest: string[][] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      keysAtRequest.push(sessionKeys());
      await response.pending;
      const url = new URL(request.url);
      if (url.pathname === "/auth/v1/token") return Response.json(freshSession);
      if (request.method === "POST" && url.pathname === "/auth/v1/logout") {
        if (request.headers.get("Authorization") === "Bearer fresh-access") {
          return new Response(null, { status: 204 });
        }
        return Response.json({ code: "bad_jwt", message: "Expired" }, { status });
      }
      return new Response(null, { status: 400 });
    });

    const finished = vi.fn();
    const signOut = auth.signOutThisDevice().then(finished);
    await vi.advanceTimersByTimeAsync(0);
    expect(keysAtRequest).toEqual([[]]);
    expect(finished).toHaveBeenCalledOnce();
    expect(sessionKeys()).toEqual([]);
    response.release();
    await signOut;
    await vi.advanceTimersByTimeAsync(0);

    for (const keys of keysAtRequest) expect(keys).toEqual([]);
    expect(sessionKeys()).toEqual([]);
    expect(listener).toHaveBeenCalledExactlyOnceWith("SIGNED_OUT", null);
    const logout = host + "/auth/v1/logout?scope=local";
    const refresh = host + "/auth/v1/token?grant_type=refresh_token";
    expect(requests.map((request) => request.url)).toEqual(
      status === 503 ? [logout] : [logout, refresh, logout],
    );
    expect(requests[0]?.headers.get("Authorization")).toBe("Bearer sample-access");
    if (status === 503) return;
    expect(await requests[1]?.json()).toEqual({ refresh_token: "sample-refresh" });
    expect(requests[2]?.method).toBe("POST");
    expect(requests[2]?.headers.get("Authorization")).toBe("Bearer fresh-access");
  },
);

test("a password update cannot use a different session read by the SDK after lookup", async () => {
  localStorage.setItem(key, JSON.stringify(session));
  const auth = await loadClient();
  await auth.getSession();
  const lookup = auth.getSession.bind(auth);
  vi.spyOn(auth, "getSession").mockImplementationOnce(async () => {
    const result = await lookup();
    localStorage.setItem(key, JSON.stringify(otherSession));
    return result;
  });
  await expect(auth.updateUser({ password: "sample-password" })).rejects.toMatchObject({
    name: "AccountChangedError",
  });
  expect(requests.filter((request) => request.method === "PUT")).toEqual([]);
});

test.each(["refresh", "switch"])(
  "a pending locale update lets a password update use its own token after a %s",
  async (change) => {
    const { auth, finishUpdate } = await startUpdate();
    const next = change === "switch" ? otherSession : freshSession;
    if (change === "switch") {
      const { startNewAccount } = await import("@/common/utils/account-generation");
      startNewAccount(next.user.id);
    }
    localStorage.setItem(key, JSON.stringify(next));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return Response.json(next.user);
    });
    try {
      const result = await auth.updateUser({ password: "another-password" });
      expect(result.error).toBeNull();
      const puts = requests.filter((request) => request.method === "PUT");
      expect(puts.map((request) => request.headers.get("Authorization"))).toEqual([
        "Bearer sample-access",
        `Bearer ${next.access_token}`,
      ]);
    } finally {
      if (change === "switch") {
        await expect(finishUpdate()).rejects.toMatchObject({ name: "AccountChangedError" });
      } else {
        expect((await finishUpdate()).error).toBeNull();
      }
    }
  },
);

test("a password update keeps the SDK's missing session error before the PUT", async () => {
  localStorage.setItem(key, JSON.stringify(session));
  const auth = await loadClient();
  await auth.getSession();
  const lookup = auth.getSession.bind(auth);
  vi.spyOn(auth, "getSession").mockImplementationOnce(async () => {
    const result = await lookup();
    localStorage.removeItem(key);
    return result;
  });
  const { error } = await auth.updateUser({ password: "sample-password" });
  expect(error?.name).toBe("AuthSessionMissingError");
  expect(requests.filter((request) => request.method === "PUT")).toEqual([]);
});

test("a locale update keeps the refresh error when the SDK fails before the PUT", async () => {
  localStorage.setItem(key, JSON.stringify(session));
  const auth = await loadClient();
  await auth.getSession();
  const lookup = auth.getSession.bind(auth);
  vi.spyOn(auth, "getSession").mockImplementationOnce(async () => {
    const result = await lookup();
    localStorage.setItem(key, JSON.stringify({ ...session, expires_at: 1 }));
    return result;
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return Response.json({ message: "Invalid refresh token" }, { status: 400 });
  });
  const { error } = await auth.updateUser({ data: { locale: "en" } });
  expect(error).toMatchObject({ status: 400, message: "Invalid refresh token" });
  expect(requests.filter((request) => request.method === "PUT")).toEqual([]);
});

test("sign-out from a stale tab preserves the current session and sends no logout", async () => {
  const { auth, listener } = await prepareSignOut();
  const { identifyAccount } = await import("@/common/utils/account-generation");
  identifyAccount(session.user.id);
  localStorage.setItem(key, JSON.stringify(otherSession));
  await auth.signOutThisDevice();
  expect(stored()).toEqual(otherSession);
  expect(listener).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

test.each(["password", "language"])(
  "a second %s save reports a token change without sending another PUT",
  async (kind) => {
    localStorage.setItem(key, JSON.stringify(session));
    const auth = await loadClient();
    const { setLocale, getT } = await import("@/common/hooks/use-locale");
    expect((await auth.updateUser({ password: "first-password" })).error).toBeNull();
    const lookup = auth.getSession.bind(auth);
    const spy = vi.spyOn(auth, "getSession");
    if (kind === "language") spy.mockImplementationOnce(lookup);
    spy.mockImplementationOnce(async () => {
      const result = await lookup();
      localStorage.setItem(key, JSON.stringify(freshSession));
      return result;
    });
    if (kind === "password") {
      await expect(auth.updateUser({ password: "second-password" })).rejects.toMatchObject({
        message: "We could not change your password. Try again.",
      });
    } else {
      const warning = await setLocale("hi");
      expect(warning).toBe(getT().common.localeSaveError);
    }
    expect(requests.filter((request) => request.method === "PUT")).toHaveLength(1);
    expect(stored()).toEqual(freshSession);
  },
);

test("a session stored immediately after sign-out starts survives local cleanup", async () => {
  const { auth } = await prepareSignOut();
  const { identifyAccount } = await import("@/common/utils/account-generation");
  identifyAccount(session.user.id);
  localStorage.setItem(key, JSON.stringify(session));
  const pending = auth.signOutThisDevice();
  localStorage.setItem(key, JSON.stringify(otherSession));
  await pending;
  expect(stored()).toEqual(otherSession);
  expect(requests.some((call) => call.headers.get("Authorization") === "Bearer other-access")).toBe(
    false,
  );
});
