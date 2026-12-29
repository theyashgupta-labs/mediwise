import { healthResponseSchema } from "@mediwise/shared";
import { expect, test, vi } from "vitest";
import { app } from "./app.js";
import { env } from "./config/env.js";
import { findSelfName } from "./modules/me/me.repo.js";

const id = "0b6f1f9e-3f57-4a0e-9a53-6f6b1d2c9e01";
const profileId = "5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a10";
const note = "Private sample note";

vi.mock("./modules/me/me.repo.js", () => ({
  findSelfName: vi.fn(async () => undefined),
  exportByOwner: async () => ({ data: { note, profiles: [], episodes: [] }, files: [] }),
}));
vi.mock("./modules/profiles/profiles.repo.js", () => ({
  insertSelfProfileIfMissing: async () => {},
  findProfileById: async () => ({ id: profileId }),
  listExportRows: async () => ({
    reportRows: [
      {
        reportId: id,
        reportDate: "2026-09-01",
        title: "Panel",
        labName: "Sample",
        note,
        verdict: null,
        pageFiles: null,
      },
    ],
    markerRows: [],
    studyRows: [],
    measurementRows: [],
  }),
}));
vi.mock("./modules/reports/reports.repo.js", () => ({
  findDetailById: async () => ({
    report: { id, profileId, status: "done", note, createdAt: new Date("2026-09-01") },
    date: "2026-09-01",
    insights: () => undefined,
  }),
  listReportFiles: async () => [],
  listStudies: async () => [],
  listReportMarkers: async () => [],
  listFollowUps: async () => [],
}));
vi.mock("./modules/findings/findings.repo.js", () => ({
  listFindings: async () => [],
  findVisits: async () => new Map(),
}));
vi.mock("./modules/dashboard/dashboard.repo.js", () => ({
  listMarkerHistory: async () => [],
  listLatestDoneReports: async () => [],
  listAlertFindings: async () => [],
}));
vi.mock("./modules/links/links.repo.js", () => ({
  listLinks: async () => [],
  listReportsAfter: async () => [],
  listVisitDates: async () => [],
}));
vi.mock("./modules/shares/shares.repo.js", () => ({
  findOpenShare: async () => undefined,
  endShare: async () => true,
}));
vi.mock("./modules/spend/spend.repo.js", () => ({
  listJobsThisMonth: async () => [],
  listQuestionsThisMonth: async () => [],
  listUserJobsLast30Days: async () => [],
  listUserQuestionsLast30Days: async () => [],
}));
vi.mock("./modules/credits/credits.repo.js", () => ({
  debitQuestionPack: async () => undefined,
  findCreditSummary: async () => ({ balance: 0, waiting: 0, reads: 0, packs: 0, charged: 0 }),
}));

test("the health module is mounted at /health", async () => {
  const res = await app.request("/health");
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBeNull();
  expect(healthResponseSchema.parse(await res.json()).status).toBe("ok");
});

test("an unknown path returns a 404 problem", async () => {
  const res = await app.request("/nope");
  expect(res.status).toBe(404);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  expect(await res.json()).toEqual({ type: "about:blank", title: "Not Found", status: 404 });
});

test("a server error on a private route forbids storage", async () => {
  vi.mocked(findSelfName).mockRejectedValueOnce(new Error("offline"));
  const res = await app.request("/me");
  expect(res.status).toBe(500);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
});

test("GET /me runs as the dev user under NODE_ENV=test", async () => {
  const res = await app.request("/me");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    userId: "dev-user",
    email: "dev-user@example.com",
    name: "dev-user",
    credits: 0,
    questionsLeft: 0,
    assistant: { enabled: false, outOfQuestions: null, reviewRequired: false, consented: false },
  });
});

test("every response carries security headers and a request id", async () => {
  const res = await app.request("/health");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("X-Request-Id")).toBeTruthy();
  expect(res.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'",
  );
  expect(res.headers.get("Strict-Transport-Security")).toBe("max-age=31536000; includeSubDomains");
});

test("log lines written during a request start with its request id", async () => {
  const lines: unknown[][] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args) => lines.push(args));
  await app.request("/health", { headers: { "X-Request-Id": "req-abc" } });
  spy.mockRestore();
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.every((args) => args[0] === "[req-abc]")).toBe(true);
});

test("a body over 100 KB returns a 413 problem", async () => {
  const res = await app.request("/profiles", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "x".repeat(101 * 1024) }),
  });
  expect(res.status).toBe(413);
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
});

test("the 11th report created in one hour returns a 429 problem", async () => {
  const post = () =>
    app.request("/reports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
  for (let i = 0; i < 10; i++) expect((await post()).status).toBe(400);
  const res = await post();
  expect(res.status).toBe(429);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(3500);
  expect((await app.request("/reports/x/retry", { method: "POST" })).status).not.toBe(429);
});

test.each(["https://app.mediwise.theyashgupta.me", "https://mediwise.pages.dev"])(
  "CORS allows the listed origin %s",
  async (origin) => {
    const res = await app.request("/health", { headers: { Origin: origin } });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  },
);

const requestedHeaders = ["authorization", "content-type", "accept-language"];

function preflight(origin: string) {
  return app.request("/me", {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": requestedHeaders.join(","),
    },
  });
}

test("CORS allows a listed origin to cache the /me preflight for two hours", async () => {
  const origin = "https://mediwise.pages.dev";
  const res = await preflight(origin);
  const allowedHeaders = res.headers.get("Access-Control-Allow-Headers");
  expect(res.status).toBe(204);
  expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  expect(allowedHeaders?.toLowerCase().split(/,\s*/)).toEqual(
    expect.arrayContaining(requestedHeaders),
  );
  expect(res.headers.get("Access-Control-Max-Age")).toBe("7200");
  expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  expect(res.headers.get("Vary")?.toLowerCase().split(/,\s*/)).toContain("origin");
});

test("CORS gives no allow header to an origin outside the list", async () => {
  const res = await preflight("https://evil.example.com");
  expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
});

test("the 61st share view from one CF-Connecting-IP returns 429 even when X-Forwarded-For changes", async () => {
  const open = (ip: string, attempt: number) =>
    app.request("/share/some-token", {
      headers: { "CF-Connecting-IP": ip, "X-Forwarded-For": `192.0.2.${attempt}` },
    });
  for (let i = 1; i <= 60; i++) expect((await open("203.0.113.7", i)).status).toBe(404);
  const res = await open("203.0.113.7", 61);
  expect(res.status).toBe(429);
  expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(3500);
  expect((await open("203.0.113.8", 62)).status).toBe(404);
});

test("the 6th account delete in one hour returns a 429 problem in the language of the request", async () => {
  const remove = () =>
    app.request("/me", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", "Accept-Language": "hi" },
      body: "{}",
    });
  for (let i = 0; i < 5; i++) expect((await remove()).status).toBe(400);
  const res = await remove();
  expect(res.status).toBe(429);
  expect(await res.json()).toMatchObject({
    detail: "आप यह एक घंटे में 5 बार कर सकते हैं। बाद में फिर से कोशिश करें।",
  });
  expect((await app.request("/me")).status).toBe(200);
});

test("suggestions carry an ETag, forbid storage and vary by language", async () => {
  const path = `/profiles/${profileId}/suggestions`;
  const res = await app.request(path);
  expect(res.status).toBe(200);
  const tag = res.headers.get("etag");
  expect(tag).toBeTruthy();
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("vary")).toContain("Accept-Language");
  const unchanged = await app.request(path, { headers: { "If-None-Match": tag! } });
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get("Cache-Control")).toBe("no-store");
});

test.each(["/me/export", `/reports/${id}`, `/profiles/${profileId}/export.csv`])(
  "%s forbids storage of private data",
  async (path) => {
    const response = await app.request(path);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(note);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  },
);

test("the 6th account export in one hour returns a 429 problem", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    for (let i = 0; i < 5; i++) expect((await app.request("/me/export")).status).toBe(200);
    expect((await app.request("/me/export")).status).toBe(429);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  ["POST", "/reports/x/uploaded", 120, "DELETE", "/reports/x", 400],
  ["POST", "/reports/x/retry", 120, "POST", "/reports/x/uploaded", 400],
  ["POST", "/reports/x/translation", 300, "GET", "/reports/x", 400],
  ["POST", "/reports/x/share", 120, "DELETE", `/reports/${id}/share/${profileId}`, 204],
  ["GET", "/profiles/x/export.csv", 120, "GET", "/profiles/x/year-review", 400],
  ["POST", "/profiles/x/year-review/intro", 120, "GET", "/profiles/x/year-review", 400],
  ["GET", "/episodes/x", 1200, "DELETE", "/episodes/x", 400],
  ["POST", "/admin/reports/x/retry", 300, "POST", "/admin/reports/x/release", 400],
  ["POST", "/me/question-packs", 60, "GET", "/me/export", 200],
] as const)(
  "%s %s allows %i requests per user each hour",
  async (method, path, count, other, neighbour, expected) => {
    const user = env.DEV_USER_ID;
    const admin = env.ADMIN_USER_ID;
    const enabled = env.ASSISTANT_ENABLED;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      env.DEV_USER_ID = `user-${path}`;
      env.ADMIN_USER_ID = env.DEV_USER_ID;
      const packs = path === "/me/question-packs";
      env.ASSISTANT_ENABLED = packs;
      const status = packs ? 402 : 400;
      const headers = { Origin: "https://mediwise.pages.dev" };
      const request = (url: string, init: RequestInit) => {
        if (!packs) return app.request(url, init);
        const jsonHeaders = new Headers(init.headers);
        jsonHeaders.set("Content-Type", "application/json");
        return app.request(url, {
          ...init,
          headers: jsonHeaders,
          body: JSON.stringify({ requestId: crypto.randomUUID() }),
        });
      };
      for (let i = 0; i < count; i++) {
        const verb = i === 0 && method === "GET" ? "HEAD" : method;
        expect((await request(path, { method: verb })).status).toBe(status);
      }
      const next = path.replace("/x", "/y") + "?attempt=1";
      const res = await request(next, { method, headers });
      expect(res.status).toBe(429);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(headers.Origin);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await res.json()).toMatchObject({
        detail: `You can do this ${count} times in one hour. Try again later.`,
      });
      const hindi = await request(path, { method, headers: { "Accept-Language": "hi" } });
      expect(await hindi.json()).toMatchObject({
        detail: `आप यह एक घंटे में ${count} बार कर सकते हैं। बाद में फिर से कोशिश करें।`,
      });
      if (method === "GET") expect((await app.request(path, { method: "HEAD" })).status).toBe(429);
      expect((await request(path + "/", { method })).status).toBe(404);
      expect((await request(path + "/extra", { method })).status).toBe(404);
      expect((await request(path, { method: "PUT" })).status).toBe(404);
      expect((await app.request(neighbour, { method: other })).status).toBe(expected);
      if (packs || path.startsWith("/admin/")) {
        env.ASSISTANT_ENABLED = false;
        env.ADMIN_USER_ID = undefined;
        expect((await request(path, { method })).status).toBe(404);
      }
      env.DEV_USER_ID = "another-user";
      env.ADMIN_USER_ID = env.DEV_USER_ID;
      env.ASSISTANT_ENABLED = packs;
      expect((await request(path, { method })).status).toBe(status);
    } finally {
      env.DEV_USER_ID = user;
      env.ADMIN_USER_ID = admin;
      env.ASSISTANT_ENABLED = enabled;
      log.mockRestore();
    }
  },
);
