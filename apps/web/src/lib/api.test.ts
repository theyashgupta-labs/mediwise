import { afterEach, expect, test, vi } from "vitest";
import { signInUnavailable } from "@/common/hooks/use-sign-in-unavailable";
import { api, request, send } from "./api";

const auth = vi.hoisted(() => ({
  session: null as { access_token: string } | null,
  signOut: vi.fn(async () => ({ error: null })),
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: auth.session } }),
      signOut: auth.signOut,
    },
  },
}));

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
  auth.signOut.mockClear();
});

test("api client targets the local API by default", () => {
  expect(api.health.$url().href).toBe("http://localhost:3001/health");
});

test("api client exposes GET /me", () => {
  expect(api.me.$url().href).toBe("http://localhost:3001/me");
});

test("api client sends the access token of the current session", async () => {
  auth.session = { access_token: "token-1" };
  const calls = stubFetch(200);
  await api.me.$get();
  expect(calls[0]?.get("Authorization")).toBe("Bearer token-1");
});

test("a 401 answer signs the user out", async () => {
  stubFetch(401);
  await api.me.$get();
  expect(auth.signOut).toHaveBeenCalledOnce();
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
  test(`${read.name} throws the problem title and detail`, async () => {
    stubFetch(403, JSON.stringify({ title: "Access denied", detail: "Sign in again" }));
    await expect(read(api.me.$get())).rejects.toMatchObject({
      message: "Access denied. Sign in again",
      status: 403,
    });
  });
}

test("a sign-in outage keeps the session and body until the next success", async () => {
  auth.session = { access_token: "token-1" };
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
