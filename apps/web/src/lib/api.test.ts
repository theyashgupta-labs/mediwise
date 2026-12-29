import { AuthRetryableFetchError } from "@supabase/auth-js";
import { afterEach, expect, test, vi } from "vitest";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { startNewAccount } from "@/common/utils/account-generation";
import { messages } from "@/config/messages";
import { supabase } from "@/lib/supabase";
import { api, request, send } from "./api";

const auth = vi.hoisted(() => ({
  session: null as { access_token: string; user: { id: string } } | null,
  error: null as Error | null,
  signOut: vi.fn(async () => ({ error: null as Error | null })),
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: auth.session }, error: auth.error }),
      signOut: auth.signOut,
    },
  },
}));

const user = { id: "user-one" };

function stubFetch(status: number, body = "{}") {
  const calls: Headers[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(new Headers(init?.headers));
      return new Response(body, { status, headers: { "Content-Type": "application/json" } });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  signInUnavailable.set(undefined);
  auth.session = null;
  auth.error = null;
  auth.signOut.mockReset();
});

test("api client targets the local API by default", () => {
  expect(api.health.$url().href).toBe("http://localhost:3001/health");
});

test("api client exposes GET /me", () => {
  expect(api.me.$url().href).toBe("http://localhost:3001/me");
});

test("api client sends the access token of the current session", async () => {
  auth.session = { access_token: "token-1", user };
  const calls = stubFetch(200);
  await api.me.$get();
  expect(calls[0]?.get("Authorization")).toBe("Bearer token-1");
});

test("a switch during session lookup prevents sending the request with the new token", async () => {
  auth.session = { access_token: "token-1", user };
  const calls = stubFetch(200);
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const getSession = supabase.auth.getSession.bind(supabase.auth);
  const lookup = vi.spyOn(supabase.auth, "getSession").mockImplementationOnce(async () => {
    await pending;
    return getSession();
  });
  try {
    const response = api.me.$get();
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    startNewAccount();
    auth.session = { access_token: "token-2", user: { id: "user-two" } };
    resume();
    await expect(response).rejects.toThrow(messages.en.common.requestFailed);
    expect(calls).toHaveLength(0);
  } finally {
    lookup.mockRestore();
  }
});

test("a switch after the headers arrive drops the unfinished response body", async () => {
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        startNewAccount();
        controller.enqueue(new TextEncoder().encode('{"userId":"A"}'));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  vi.stubGlobal("fetch", async () => new Response(body));

  await expect(request(api.me.$get())).rejects.toThrow(messages.en.common.requestFailed);
});

test("a 401 answer signs the user out", async () => {
  stubFetch(401, JSON.stringify({ title: "Unauthorized", detail: "Sign in to continue." }));
  await expect(request(api.me.$get())).rejects.toMatchObject({
    status: 401,
    message: "Unauthorized. Sign in to continue.",
  });
  expect(auth.signOut).toHaveBeenCalledOnce();
  expect(signInUnavailable.get()).toBeUndefined();
});

test("a new account cannot receive the previous account's sign-out response", async () => {
  auth.session = { access_token: "expired", user };
  stubFetch(401, JSON.stringify({ title: "Sample refusal" }));
  auth.signOut.mockImplementationOnce(async () => {
    startNewAccount("another-user");
    return { error: null };
  });
  await expect(request(api.me.$get())).rejects.toMatchObject({ name: "AccountChangedError" });
  startNewAccount();
});

test("a late 401 for a tokenless request preserves a session refreshed in flight", async () => {
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    auth.session = { access_token: "refreshed", user };
    return new Response(null, { status: 401 });
  });

  expect((await api.me.$get()).status).toBe(401);
  expect(auth.signOut).not.toHaveBeenCalled();
});

test.each([200, 401, 503])("a late 401 retries with the new token for %i", async (status) => {
  auth.session = { access_token: "old", user };
  const tokens: (string | null)[] = [];
  const detail = "We cannot check your session. Try again later.";
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    tokens.push(new Headers(init?.headers).get("Authorization"));
    if (tokens.length === 1) {
      auth.session = { access_token: "new", user };
      return new Response(null, { status: 401 });
    }
    if (status !== 503) return new Response(null, { status });
    return Response.json({ code: "sign_in_unavailable", title: "Unavailable", detail }, { status });
  });

  const response = await api.me.$get();
  expect(tokens).toEqual(["Bearer old", "Bearer new"]);
  expect(response.status).toBe(status);
  if (status === 401) expect(auth.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
  else expect(auth.signOut).not.toHaveBeenCalled();
  expect(signInUnavailable.get()).toBe(status === 503 ? detail : undefined);
});

test("a second token swap stops retries and preserves the latest session", async () => {
  auth.session = { access_token: "old", user };
  const tokens: (string | null)[] = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    tokens.push(new Headers(init?.headers).get("Authorization"));
    auth.session = { access_token: tokens.length === 1 ? "new" : "latest", user };
    return new Response(String(tokens.length), { status: 401 });
  });

  const response = await api.me.$get();
  expect(response.status).toBe(401);
  expect(await response.text()).toBe("2");
  expect(tokens).toEqual(["Bearer old", "Bearer new"]);
  expect(auth.signOut).not.toHaveBeenCalled();
});

test("a late 401 after a user change leaves the new session alone without retrying", async () => {
  auth.session = { access_token: "old", user };
  const fetchMock = vi.fn(async () => {
    auth.session = { access_token: "other", user: { id: "user-two" } };
    return new Response(null, { status: 401 });
  });
  vi.stubGlobal("fetch", fetchMock);

  expect((await api.me.$get()).status).toBe(401);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(auth.signOut).not.toHaveBeenCalled();
});

test("a 401 for a request with a token still signs out the current session", async () => {
  auth.session = { access_token: "token-1", user };
  const calls = stubFetch(401);
  await api.me.$get();
  expect(calls[0]?.get("Authorization")).toBe("Bearer token-1");
  expect(auth.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
});

test("a missing session leaves no outage message even if local sign-out fails", async () => {
  auth.signOut.mockResolvedValueOnce({ error: new AuthRetryableFetchError("Unavailable", 503) });
  stubFetch(401);
  expect((await api.me.$get()).status).toBe(401);
  expect(auth.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
  expect(signInUnavailable.get()).toBeUndefined();
});

test("a retryable session check preserves the 401 without signing out", async () => {
  auth.error = new AuthRetryableFetchError("Unavailable", 503);
  stubFetch(401, JSON.stringify({ title: "Unauthorized", detail: "Sign in to continue." }));
  const message = "We cannot check your session. Try again later.";
  const pending = request(api.me.$get());
  await expect(pending).rejects.toMatchObject({ status: 401, message });
  expect(auth.signOut).not.toHaveBeenCalled();
  expect(signInUnavailable.get()).toBe(message);
});

test("a 200 answer keeps the user signed in", async () => {
  stubFetch(200);
  await api.me.$get();
  expect(auth.signOut).not.toHaveBeenCalled();
});

test("request returns the JSON body", async () => {
  stubFetch(200, JSON.stringify({ id: "user-1" }));
  await expect(request(api.me.$get())).resolves.toEqual({ id: "user-1" });
});

test("send succeeds without reading the body", async () => {
  stubFetch(200, "");
  await expect(send(await api.me.$get())).resolves.toBeUndefined();
});

for (const read of [request, send]) {
  test(`${read.name} preserves the 401 that triggered local sign-out`, async () => {
    auth.session = { access_token: "expired", user };
    stubFetch(401, JSON.stringify({ title: "Session expired" }));
    auth.signOut.mockImplementationOnce(async () => {
      auth.session = null;
      startNewAccount();
      return { error: null };
    });
    await expect(read(api.me.$get())).rejects.toMatchObject({
      status: 401,
      message: "Session expired",
    });
  });

  test(`${read.name} throws the problem title and detail`, async () => {
    stubFetch(403, JSON.stringify({ title: "Access denied", detail: "Sign in again" }));
    await expect(read(api.me.$get())).rejects.toMatchObject({
      message: "Access denied. Sign in again",
      status: 403,
    });
  });
}

test.each([
  [401, "success"],
  [401, "sign-out"],
  [503, "sign-out"],
] as const)("a late %i cannot restore the message after %s", async (status, clearedBy) => {
  const detail = "We cannot check your session. Try again later.";
  const body = { code: "sign_in_unavailable", title: "Service Unavailable", detail };
  const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    if (clearedBy === "success") await api.me.$get();
    else signInUnavailable.set(undefined);
    auth.error = new AuthRetryableFetchError("Unavailable", 503);
    return Response.json(body, { status });
  });
  fetchMock.mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal("fetch", fetchMock);
  const late = api.me.$get();
  if (status === 401) await expect(late).rejects.toMatchObject({ status: 401, message: detail });
  else expect((await late).status).toBe(503);
  expect(auth.signOut).not.toHaveBeenCalled();
  expect(signInUnavailable.get()).toBeUndefined();
});

test("only an outage request started after the last success can restore the message", async () => {
  const detail = "Try later.";
  const body = { code: "sign_in_unavailable", title: "Service Unavailable", detail };
  const outage = () => Response.json(body, { status: 503 });
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const fetchMock = vi.fn<typeof fetch>().mockReturnValueOnce(pending);
  vi.stubGlobal("fetch", fetchMock);
  const late = api.me.$get();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  fetchMock.mockResolvedValueOnce(Response.json({}));
  await api.me.$get();
  release(outage());
  expect((await late).status).toBe(503);
  expect(signInUnavailable.get()).toBeUndefined();

  fetchMock.mockResolvedValueOnce(outage());
  await api.me.$get();
  expect(signInUnavailable.get()).toBe(detail);
});

test("a sign-in outage keeps the session and body until the next success", async () => {
  auth.session = { access_token: "token-1", user };
  const detail = "We cannot check your session. Try again later.";
  const body = { code: "sign_in_unavailable", title: "Service Unavailable", detail };
  stubFetch(503, JSON.stringify(body));
  const response = await api.me.$get();
  expect(auth.signOut).not.toHaveBeenCalled();
  expect(signInUnavailable.get()).toBe(detail);
  expect(await response.text()).toBe(JSON.stringify(body));

  stubFetch(503, "invalid");
  await api.me.$get();
  expect(signInUnavailable.get()).toBe(detail);
  stubFetch(200);
  await api.me.$get();
  expect(signInUnavailable.get()).toBeUndefined();
});

test.each([
  "invalid",
  "null",
  JSON.stringify({ title: "Unavailable", code: "uploads_paused", detail: "Paused" }),
  JSON.stringify({
    title: "Service Unavailable",
    detail: "We cannot check your session. Try again later.",
  }),
  JSON.stringify({ title: "Unavailable", code: "sign_in_unavailable", detail: 123 }),
])("an unrelated or invalid 503 body leaves the shell alone (%s)", async (body) => {
  stubFetch(503, body);
  await api.me.$get();
  expect(auth.signOut).not.toHaveBeenCalled();
  expect(signInUnavailable.get()).toBeUndefined();
});

test("the first request pins the view before a storage notification arrives", async () => {
  startNewAccount();
  const calls = stubFetch(200);
  auth.session = { access_token: "first", user };
  await api.me.$get();
  auth.session = { access_token: "other", user: { id: "user-two" } };
  await expect(api.me.$get()).rejects.toMatchObject({ name: "AccountChangedError" });
  expect(calls.map((headers) => headers.get("Authorization"))).toEqual(["Bearer first"]);
});

test("a network rejection after a switch is a dropped answer", async () => {
  vi.stubGlobal("fetch", async () => {
    startNewAccount();
    throw new TypeError("Offline");
  });
  await expect(api.me.$get()).rejects.toMatchObject({ name: "AccountChangedError" });
});
