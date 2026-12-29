import { Hono } from "hono";
import { CompactSign, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { auth } from "./auth.js";

vi.hoisted(() => {
  process.env.NODE_ENV = "production";
});

afterAll(() => {
  process.env.NODE_ENV = "test";
});

const app = new Hono()
  .use(auth)
  .get("/cache", (c) => {
    c.header("Cache-Control", "public, max-age=3600");
    return c.text("private");
  })
  .delete("/me", (c) => c.body(null, 204))
  .delete("/profiles/:id", (c) => c.body(null, 204))
  .get("/", (c) => c.json({ userId: c.var.userId, email: c.var.email, name: c.var.name }));

const issuer = "http://localhost:54321/auth/v1";

function sign(
  claims: { aud?: string; iss?: string; exp?: string; user_metadata?: object } = {},
  secret = process.env.SUPABASE_JWT_SECRET,
) {
  return new SignJWT({ email: "arjun@example.com", user_metadata: claims.user_metadata })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("user-1")
    .setAudience(claims.aud ?? "authenticated")
    .setIssuer(claims.iss ?? issuer)
    .setExpirationTime(claims.exp ?? "1h")
    .sign(new TextEncoder().encode(secret));
}

function call(token?: string) {
  return app.request("/", { headers: token ? { Authorization: `Bearer ${token}` } : {} });
}

test("a request without a token returns a 401 problem", async () => {
  const res = await call();
  expect(res.status).toBe(401);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  expect(await res.json()).toMatchObject({
    type: "about:blank",
    title: "Unauthorized",
    status: 401,
  });
});

test("a private route cannot override the storage policy", async () => {
  const res = await app.request("/cache", { headers: { Authorization: `Bearer ${await sign()}` } });
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
});

test("a valid Supabase token sets the user id and email", async () => {
  const res = await call(await sign());
  expect(await res.json()).toEqual({ userId: "user-1", email: "arjun@example.com" });
});

test("a Google token sets the name from the Google profile", async () => {
  const res = await call(await sign({ user_metadata: { full_name: " Arjun Mehta ", name: "Y" } }));
  expect(await res.json()).toMatchObject({ name: "Arjun Mehta" });
  const nameOnly = await call(await sign({ user_metadata: { name: "Arjun" } }));
  expect(await nameOnly.json()).toMatchObject({ name: "Arjun" });
});

test("a token signed with another secret returns 401", async () => {
  expect((await call(await sign({}, "another-secret-that-is-long-enough"))).status).toBe(401);
});

test("an expired token returns 401", async () => {
  expect((await call(await sign({ exp: "-1m" }))).status).toBe(401);
});

test("a token for another audience or issuer returns 401", async () => {
  expect((await call(await sign({ aud: "anon" }))).status).toBe(401);
  expect((await call(await sign({ iss: "https://evil.example.com/auth/v1" }))).status).toBe(401);
});

test("a malformed token returns 401", async () => {
  expect((await call("not-a-jwt")).status).toBe(401);
});

test("an ES256 token verifies against the project's public JWKS", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "key-1", alg: "ES256" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ keys: [jwk] })),
  );
  const token = await new SignJWT({ email: "arjun@example.com" })
    .setProtectedHeader({ alg: "ES256", kid: "key-1" })
    .setSubject("user-2")
    .setAudience("authenticated")
    .setIssuer(issuer)
    .setExpirationTime("1h")
    .sign(privateKey);
  expect(await (await call(token)).json()).toEqual({
    userId: "user-2",
    email: "arjun@example.com",
  });
  vi.unstubAllGlobals();
});

const edge = vi.hoisted(() => ({
  isAccountDeleted: vi.fn<() => Promise<boolean>>(),
  deleteUser: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock("../db/deleted-accounts.js", () => ({ isAccountDeleted: edge.isAccountDeleted }));
vi.mock("../lib/supabase.js", () => ({
  supabase: { auth: { admin: { deleteUser: edge.deleteUser } } },
}));
vi.mock("./logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logger.js")>()),
  log: { warn: edge.warn, error: edge.error, info: edge.info },
}));

beforeEach(() => {
  vi.resetAllMocks();
  edge.isAccountDeleted.mockResolvedValue(false);
  edge.deleteUser.mockResolvedValue({ error: null });
});

function logs() {
  return JSON.stringify([edge.warn.mock.calls, edge.error.mock.calls, edge.info.mock.calls]);
}

test("A failed sign-in deletion still rejects the token and logs only safe diagnostics.", async () => {
  const token = await sign();
  edge.isAccountDeleted.mockResolvedValue(true);
  edge.deleteUser.mockResolvedValue({
    error: { status: 503, code: "unexpected_failure", message: "private provider message" },
  });
  const response = await call(token);
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({
    detail: "Your session is not valid. Sign in again.",
  });
  expect(edge.deleteUser).toHaveBeenCalledWith("user-1");
  const output = logs();
  expect(output.includes("503") && output.includes("unexpected_failure")).toBe(true);
  for (const value of ["user-1", "arjun@example.com", token, "private provider message"]) {
    expect(output.includes(value)).toBe(false);
  }
});

test("An already absent sign-in is rejected without a cleanup warning.", async () => {
  edge.isAccountDeleted.mockResolvedValue(true);
  edge.deleteUser.mockResolvedValue({ error: { status: 404, code: "user_not_found" } });
  expect((await call(await sign())).status).toBe(401);
  expect(edge.deleteUser).toHaveBeenCalledWith("user-1");
  expect(logs() === "[[],[],[]]").toBe(true);
});

test("A failed deletion lookup never admits a request or deletes a live sign-in.", async () => {
  const token = await sign();
  const params = ["user-1", "arjun@example.com", token];
  const failure = Object.assign(new Error(`Lookup unavailable\nparams: ${params.join(",")}`), {
    params,
  });
  edge.isAccountDeleted.mockRejectedValue(failure);
  const response = await call(token);
  expect(response.status).toBe(503);
  expect(edge.error.mock.calls.length).toBe(1);
  expect(logs().includes("Lookup unavailable")).toBe(true);
  for (const value of params) expect(logs().includes(value)).toBe(false);
  expect(await response.json()).toMatchObject({
    detail: "We cannot check your session. Try again later.",
  });
  expect(edge.deleteUser).not.toHaveBeenCalled();
});

test("Only an authenticated account deletion can bypass the deletion record.", async () => {
  edge.isAccountDeleted.mockResolvedValue(true);
  const headers = { Authorization: `Bearer ${await sign()}` };
  expect((await app.request("/me", { method: "DELETE" })).status).toBe(401);
  expect((await app.request("/me", { method: "DELETE", headers })).status).toBe(204);
  expect(edge.deleteUser).not.toHaveBeenCalled();
  expect((await app.request("/profiles/1", { method: "DELETE", headers })).status).toBe(401);
});

test("Every request checks account deletion even when the token is unchanged.", async () => {
  const token = await sign();
  edge.isAccountDeleted.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect((await call(token)).status).toBe(200);
  expect((await call(token)).status).toBe(401);
});

test("A thrown cleanup error still rejects the session without logging the exception.", async () => {
  edge.isAccountDeleted.mockResolvedValue(true);
  edge.deleteUser.mockRejectedValueOnce(new Error("private provider message"));
  expect((await call(await sign())).status).toBe(401);
  expect(logs().includes("request_failed")).toBe(true);
  expect(logs().includes("private provider message")).toBe(false);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function keyServer() {
  vi.resetModules();
  const { auth } = await import("./auth.js");
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "published", alg: "ES256" };
  const fetchKeys = vi.fn<typeof fetch>(async () => Response.json({ keys: [jwk] }));
  vi.stubGlobal("fetch", fetchKeys);
  const handler = vi.fn(() => new Response("private"));
  const protectedApp = new Hono().use(auth).get("/", handler);

  function request(token: string) {
    return protectedApp.request("/", { headers: { Authorization: `Bearer ${token}` } });
  }

  async function visit(
    { forged = false, kid = jwk.kid, exp = "1h", omitKid = false } = {},
    signingKey = privateKey,
  ) {
    const key = forged ? (await generateKeyPair("ES256")).privateKey : signingKey;
    const token = await new SignJWT({ email: "test@example.com" })
      .setProtectedHeader(omitKid ? { alg: "ES256" } : { alg: "ES256", kid })
      .setSubject("test-user")
      .setAudience("authenticated")
      .setIssuer(issuer)
      .setExpirationTime(exp)
      .sign(key);
    return request(token);
  }

  async function visitPayload(payload: string) {
    const token = await new CompactSign(new TextEncoder().encode(payload))
      .setProtectedHeader({ alg: "ES256", kid: jwk.kid })
      .sign(privateKey);
    return request(token);
  }

  return { fetchKeys, handler, visit, visitPayload, jwk, request };
}

test("a 429 pauses key requests for five seconds from the failure", async () => {
  const { fetchKeys, visit, request } = await keyServer();
  vi.useFakeTimers({ toFake: ["Date"] });
  fetchKeys.mockResolvedValueOnce(new Response(null, { status: 429 }));
  expect((await visit()).status).toBe(503);
  expect((await visit()).status).toBe(503);
  expect((await visit({ exp: "-1m" })).status).toBe(401);
  expect((await request(await sign())).status).toBe(200);
  vi.setSystemTime(Date.now() + 4_999);
  const response = await visit();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "sign_in_unavailable" });
  expect(fetchKeys).toHaveBeenCalledOnce();

  vi.setSystemTime(Date.now() + 1);
  expect((await visit()).status).toBe(200);
  expect(fetchKeys).toHaveBeenCalledTimes(2);
});

test("an unknown kid retries a failed refresh immediately and drops a withdrawn key", async () => {
  const { fetchKeys, visit } = await keyServer();
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const next = { ...(await exportJWK(publicKey)), kid: "new", alg: "ES256" };
  vi.useFakeTimers({ toFake: ["Date"] });
  expect((await visit()).status).toBe(200);
  vi.setSystemTime(Date.now() + 31_000);
  fetchKeys.mockRejectedValueOnce(new TypeError());
  expect((await visit({ kid: next.kid }, privateKey)).status).toBe(503);
  expect((await visit()).status).toBe(200);
  expect((await visit({ forged: true })).status).toBe(401);
  expect(fetchKeys).toHaveBeenCalledTimes(2);

  fetchKeys.mockResolvedValueOnce(Response.json({ keys: [next] }));
  expect((await visit({ kid: next.kid }, privateKey)).status).toBe(200);
  expect((await visit()).status).toBe(401);
  expect(fetchKeys).toHaveBeenCalledTimes(3);
});

test("an expired key cache stays unusable throughout a refresh outage", async () => {
  const { fetchKeys, visit } = await keyServer();
  vi.useFakeTimers({ toFake: ["Date"] });
  expect((await visit()).status).toBe(200);
  vi.setSystemTime(Date.now() + 601_000);
  fetchKeys.mockImplementationOnce(async () => interruptedBody());
  expect((await visit()).status).toBe(503);
  expect((await visit()).status).toBe(503);
  expect(fetchKeys).toHaveBeenCalledTimes(2);
});

function interruptedBody() {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"keys":'));
      },
      pull(controller) {
        controller.error(new TypeError("connection lost"));
      },
    }),
  );
}

test.each([
  ["network failure", () => Promise.reject(new TypeError("test-user test@example.com"))],
  ["timeout", () => Promise.reject(new DOMException("timeout", "TimeoutError"))],
  ["interrupted body", interruptedBody],
  ["302", () => Response.redirect("https://example.com", 302)],
  ["400", () => new Response(null, { status: 400 })],
  ["401", () => new Response(null, { status: 401 })],
  ["403", () => new Response(null, { status: 403 })],
  ["404", () => new Response('{"keys":[]}', { status: 404 })],
  ["429", () => new Response(null, { status: 429 })],
  ["500", () => new Response(null, { status: 500 })],
  ["503", () => new Response(null, { status: 503 })],
  ["invalid JSON", () => new Response("invalid")],
  ["HTML response", () => new Response("<html>Unavailable</html>")],
  ["empty body", () => new Response(null)],
  ["missing keys array", () => Response.json({})],
  ["non-array keys field", () => Response.json({ keys: "x" })],
  [
    "matching key with invalid coordinates",
    () =>
      Response.json({ keys: [{ kty: "EC", crv: "P-256", kid: "published", x: "AA", y: "AA" }] }),
  ],
] as const)("a JWKS %s stops the request with a temporary sign-in problem", async (_, reply) => {
  const { fetchKeys, handler, visit } = await keyServer();
  fetchKeys.mockImplementationOnce(async () => reply());
  const response = await visit();
  expect(fetchKeys).toHaveBeenCalledOnce();
  expect(handler).not.toHaveBeenCalled();
  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Content-Type")).toBe("application/problem+json");
  expect(await response.json()).toMatchObject({
    status: 503,
    title: "Service Unavailable",
    detail: "We cannot check your session. Try again later.",
    code: "sign_in_unavailable",
  });
  expect(edge.error).toHaveBeenCalledWith("Sign-in key fetch failed");
  expect(logs()).not.toMatch(/test-user|test@example.com|eyJ/);
});

test("the key fetch deadline still applies while reading the body", async ({ onTestFinished }) => {
  const { fetchKeys, handler, visit } = await keyServer();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  onTestFinished(() => timeout.mockRestore());
  fetchKeys.mockImplementationOnce(async (_, init) => {
    const signal = init?.signal;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener("abort", () => controller.error(signal.reason));
        controller.enqueue(new TextEncoder().encode('{"keys":'));
      },
      pull() {
        deadline.abort(new DOMException("timeout", "TimeoutError"));
      },
    });
    return new Response(body);
  });
  const response = await visit();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "sign_in_unavailable" });
  expect(deadline.signal.aborted).toBe(true);
  expect(handler).not.toHaveBeenCalled();
});

test("a forged token cannot enter when the first key fetch fails", async () => {
  const { fetchKeys, handler, visit } = await keyServer();
  fetchKeys.mockRejectedValueOnce(new TypeError());
  expect((await visit({ forged: true })).status).toBe(503);
  expect(fetchKeys).toHaveBeenCalledOnce();
  expect(handler).not.toHaveBeenCalled();
});

test("a failed refresh after cooldown cannot admit a forged token with a new kid", async () => {
  const { fetchKeys, handler, visit } = await keyServer();
  vi.useFakeTimers({ toFake: ["Date"] });
  expect((await visit()).status).toBe(200);
  vi.setSystemTime(Date.now() + 31_000);
  fetchKeys.mockRejectedValueOnce(new TypeError());
  expect((await visit({ forged: true, kid: "new" })).status).toBe(503);
  expect(fetchKeys).toHaveBeenCalledTimes(2);
  expect(handler).toHaveBeenCalledOnce();
});

const validClaims = { sub: "test-user", aud: "authenticated", iss: issuer };

test.each([
  ["wrong issuer", JSON.stringify({ ...validClaims, iss: "https://other.example.com" })],
  ["wrong audience", JSON.stringify({ ...validClaims, aud: "anon" })],
  ["missing subject", JSON.stringify({ ...validClaims, sub: undefined })],
  ["undecodable payload", "invalid JSON"],
  ["future nbf", JSON.stringify({ ...validClaims, nbf: Math.floor(Date.now() / 1000) + 3600 })],
  ["non-numeric nbf", JSON.stringify({ ...validClaims, nbf: "later" })],
] as const)("a token with %s returns 401 during a key outage", async (_, payload) => {
  const { fetchKeys, handler, visitPayload } = await keyServer();
  fetchKeys.mockRejectedValueOnce(new TypeError());
  expect((await visitPayload(payload)).status).toBe(401);
  expect(fetchKeys).toHaveBeenCalledOnce();
  expect(handler).not.toHaveBeenCalled();
});

test("an expired ES256 token still returns 401 when key retrieval fails", async () => {
  const { fetchKeys, handler, visit } = await keyServer();
  fetchKeys.mockRejectedValueOnce(new TypeError());
  expect((await visit({ exp: "-1m" })).status).toBe(401);
  expect(fetchKeys).toHaveBeenCalledOnce();
  expect(handler).not.toHaveBeenCalled();
});

test.each([
  ["forged signature", { forged: true }],
  ["past expiry", { exp: "-1m" }],
  ["missing key", { kid: "unknown" }],
] as const)("working keys reject an ES256 token with a %s", async (_, options) => {
  const { fetchKeys, handler, visit } = await keyServer();
  expect((await visit(options)).status).toBe(401);
  expect(fetchKeys).toHaveBeenCalledOnce();
  expect(handler).not.toHaveBeenCalled();
});

test.each([
  ["forged", { forged: true }, 503],
  ["expired", { exp: "-1m" }, 401],
] as const)("a JWKS 429 blocks a %s token", async (_, options, status) => {
  const { fetchKeys, handler, visit } = await keyServer();
  fetchKeys.mockResolvedValueOnce(new Response(null, { status: 429 }));
  const response = await visit(options);
  expect(response.status).toBe(status);
  if (status === 503) expect(await response.json()).toMatchObject({ code: "sign_in_unavailable" });
  expect(fetchKeys).toHaveBeenCalledOnce();
  expect(handler).not.toHaveBeenCalled();
});

test("a token without a kid returns 401 when two keys match", async () => {
  const { fetchKeys, handler, visit, jwk } = await keyServer();
  const { publicKey } = await generateKeyPair("ES256");
  const other = { ...(await exportJWK(publicKey)), kid: "other", alg: "ES256" };
  fetchKeys.mockResolvedValueOnce(Response.json({ keys: [jwk, other] }));
  expect((await visit({ omitKid: true })).status).toBe(401);
  expect(fetchKeys).toHaveBeenCalledOnce();
  expect(handler).not.toHaveBeenCalled();
});

test("an empty JWKS returns 401", async () => {
  const { fetchKeys, handler, visit } = await keyServer();
  fetchKeys.mockResolvedValueOnce(Response.json({ keys: [] }));
  expect((await visit()).status).toBe(401);
  expect(fetchKeys).toHaveBeenCalledOnce();
  expect(handler).not.toHaveBeenCalled();
});
