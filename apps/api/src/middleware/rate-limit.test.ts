import { Hono } from "hono";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { hourlyLimit, shareViewLimit } from "./rate-limit.js";

const hourMs = 60 * 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

function createLimiter() {
  const limit = hourlyLimit({
    perHour: 2,
    method: "GET",
    key: (c) => c.req.path,
    detail: { en: "Try again later.", hi: "बाद में फिर से कोशिश करें।" },
  });
  const app = new Hono().use(limit).get("*", (c) => c.body(null, 204));
  return {
    request: (key: string, method = "GET") => app.request(`/${key}`, { method }),
    keys: limit.keys,
  };
}

test("a HEAD request returns 429 after two GET requests for the same key", async () => {
  const { request } = createLimiter();
  expect((await request("same")).status).toBe(204);
  expect((await request("same")).status).toBe(204);
  expect((await request("same", "HEAD")).status).toBe(429);
});

test("a HEAD request and a GET request together exhaust the same limit", async () => {
  const { request } = createLimiter();
  expect((await request("same", "HEAD")).status).toBe(204);
  expect((await request("same")).status).toBe(204);
  expect((await request("same")).status).toBe(429);
});

const shareApp = new Hono().use(shareViewLimit).get("/", (c) => c.body(null, 204));

test("the Hindi share limit message does not say that this link was opened too many times", async () => {
  const headers = { "CF-Connecting-IP": "203.0.113.36", "Accept-Language": "hi" };
  for (let i = 0; i < 60; i++) {
    expect((await shareApp.request("/", { headers })).status).toBe(204);
  }

  const res = await shareApp.request("/", { headers });
  expect(res.status).toBe(429);
  expect(await res.json()).toMatchObject({
    detail:
      "पिछले एक घंटे में साझा लिंक के लिए हमें बहुत ज़्यादा अनुरोध मिले। बाद में फिर से कोशिश करें।",
  });
});

test("missing and invalid CF-Connecting-IP share a limit despite changes to X-Forwarded-For", async () => {
  const open = (attempt: number) =>
    shareApp.request("/", { headers: { "X-Forwarded-For": `198.51.100.${attempt}` } });
  for (let i = 1; i <= 60; i++) expect((await open(i)).status).toBe(204);
  expect((await open(61)).status).toBe(429);
  for (const ip of ["junk", "999.0.0.1", "bad:address", "2001:db8:2::1%eth0"]) {
    expect(await viewShare(ip)).toBe(429);
  }
});

async function viewShare(ip: string) {
  return (await shareApp.request("/", { headers: { "CF-Connecting-IP": ip } })).status;
}

test("share views count each IPv6 /64 separately across address spellings", async () => {
  for (let i = 1; i <= 60; i++) {
    expect(await viewShare(`2001:db8:1:a::${i}`)).toBe(204);
  }
  expect(await viewShare("2001:0DB8:0001:000A:8000:0000:0000:0061")).toBe(429);
  expect(await viewShare("2001:db8:1:b::1")).toBe(204);
});

test("share views accept IPv6 addresses with an embedded IPv4 address", async () => {
  for (const ip of ["::192.0.2.7", "2001:db8:3::192.0.2.7", "0:0:0:0:0:ffff:192.0.2.9"]) {
    expect(await viewShare(ip)).toBe(204);
  }
});

test("each IPv4-mapped address shares the limit of its IPv4 address", async () => {
  for (let i = 0; i < 60; i++) expect(await viewShare("::ffff:192.0.2.1")).toBe(204);
  expect(await viewShare("::ffff:192.0.2.2")).toBe(204);
  expect(await viewShare("192.0.2.1")).toBe(429);
});

test("a request for another key removes a key idle for exactly one hour", async () => {
  const { request, keys } = createLimiter();
  expect((await request("idle")).status).toBe(204);
  expect((await request("idle")).status).toBe(204);
  expect(keys().length).toBe(1);

  vi.setSystemTime(hourMs);
  expect((await request("other")).status).toBe(204);
  expect(keys().length).toBe(1);
});

test("a key keeps its fresh request when its older request expires", async () => {
  const { request } = createLimiter();
  expect((await request("mixed")).status).toBe(204);
  vi.setSystemTime(hourMs / 2);
  expect((await request("mixed")).status).toBe(204);

  vi.setSystemTime(hourMs);
  await request("other");
  expect((await request("mixed")).status).toBe(204);
  const res = await request("mixed");
  expect(res.status).toBe(429);
  expect(res.headers.get("Retry-After")).toBe("1800");
});

test("a limited key keeps its retry deadline as other keys expire", async () => {
  const { request } = createLimiter();
  await request("first");
  vi.setSystemTime(1000);
  await request("second");
  vi.setSystemTime(10_000);
  expect((await request("limited")).status).toBe(204);
  expect((await request("limited")).status).toBe(204);

  vi.setSystemTime(hourMs);
  await request("third");
  const first = await request("limited");
  expect(first.status).toBe(429);
  expect(first.headers.get("Retry-After")).toBe("10");

  vi.setSystemTime(hourMs + 1500);
  await request("fourth");
  const second = await request("limited");
  expect(second.status).toBe(429);
  expect(second.headers.get("Retry-After")).toBe("9");
});

test("the 10,001st key displaces the key idle longest and leaves 10,000 keys", async () => {
  const { request, keys } = createLimiter();
  await request("recent");
  vi.setSystemTime(1000);
  await request("idle");
  await request("idle");
  vi.setSystemTime(2000);
  for (let i = 0; i < 9998; i++) await request(`key-${i}`);
  expect(keys().length).toBe(10_000);

  vi.setSystemTime(3000);
  expect((await request("recent")).status).toBe(204);
  expect((await request("idle")).status).toBe(429);
  expect((await request("new")).status).toBe(204);
  expect(keys().length).toBe(10_000);
  expect((await request("recent")).status).toBe(429);
  expect((await request("idle")).status).toBe(204);
  expect((await request("idle")).status).toBe(204);
  expect((await request("idle")).status).toBe(429);
});

test("a key over 10,000 characters takes at most 64 characters to store", async () => {
  const { request, keys } = createLimiter();
  expect((await request("x".repeat(10_001))).status).toBe(204);
  const stored = keys();
  expect(stored.length).toBe(1);
  expect(stored[0]?.length).toBeLessThanOrEqual(64);
});

test("long keys that differ only in the last character have separate counts", async () => {
  const { request } = createLimiter();
  const prefix = "x".repeat(10_000);
  const first = `${prefix}a`;
  const second = `${prefix}b`;
  expect((await request(first)).status).toBe(204);
  expect((await request(first)).status).toBe(204);
  expect((await request(first)).status).toBe(429);
  expect((await request(second)).status).toBe(204);
  expect((await request(second)).status).toBe(204);
  expect((await request(second)).status).toBe(429);
});

test("a Hindi rate limit keeps its translated detail and translates the title", async () => {
  const limit = hourlyLimit({
    perHour: 1,
    method: "GET",
    key: () => "one",
    detail: { en: "Try again later.", hi: "बाद में फिर से कोशिश करें।" },
  });
  const app = new Hono().use(limit).get("/", (c) => c.body(null, 204));
  await app.request("/");
  const res = await app.request("/", { headers: { "Accept-Language": "hi" } });
  expect(await res.json()).toMatchObject({
    status: 429,
    title: "बहुत ज़्यादा अनुरोध आए हैं।",
    detail: "बाद में फिर से कोशिश करें।",
  });
});
