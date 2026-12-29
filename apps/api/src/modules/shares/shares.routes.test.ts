import { createHash } from "node:crypto";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { ensureSelfProfile } from "../profiles/index.js";
import { sharedExportRoutes, sharesRoutes } from "./shares.routes.js";

const ids = vi.hoisted(() => ({
  profile: "5f0c6a8e-6c1a-4a39-9c43-2c1f7c3e2a10",
  done: "0b6f1f9e-3f57-4a0e-9a53-6f6b1d2c9e01",
  queued: "0b6f1f9e-3f57-4a0e-9a53-6f6b1d2c9e02",
}));

const store = vi.hoisted(() => {
  type Share = {
    id: string;
    reportId: string;
    ownerUserId: string;
    tokenHash: string;
    expiresAt: Date;
    endedAt: Date | null;
    createdAt: Date;
  };
  const question = "What should I ask my doctor?";
  const profile = { name: "Arjun Mehta", isSelf: true };
  const shares: Share[] = [];
  const opens: { shareId: string; openedAt: Date }[] = [];
  const reports = [
    { id: ids.done, owner: "alice", status: "done" },
    { id: ids.queued, owner: "alice", status: "queued" },
  ];
  const isOpen = (share: Share) => share.endedAt === null && share.expiresAt > new Date();
  const findReport = (owner: string, id: string) =>
    reports.find((report) => report.id === id && report.owner === owner);
  return {
    profile,
    getUserById: vi.fn(),
    shares,
    opens,
    sharesRepo: {
      insertShare: async (share: Omit<Share, "id" | "endedAt" | "createdAt">) => {
        const row = { ...share, id: crypto.randomUUID(), endedAt: null, createdAt: new Date() };
        shares.push(row);
        return { id: row.id, expiresAt: row.expiresAt };
      },
      listOpenShares: async (owner: string, reportId: string) =>
        shares
          .filter((s) => s.ownerUserId === owner && s.reportId === reportId && isOpen(s))
          .map((s) => {
            const seen = opens.filter((open) => open.shareId === s.id);
            return {
              id: s.id,
              createdAt: s.createdAt,
              expiresAt: s.expiresAt,
              openCount: seen.length,
              lastOpenedAt: seen.at(-1)?.openedAt ?? null,
            };
          }),
      endShare: async (owner: string, reportId: string, id: string) => {
        const share = shares.find(
          (s) => s.id === id && s.reportId === reportId && s.ownerUserId === owner && !s.endedAt,
        );
        if (share) share.endedAt = new Date();
        return Boolean(share);
      },
      findOpenShare: vi.fn(async (tokenHash: string) =>
        shares.find((s) => s.tokenHash === tokenHash && isOpen(s)),
      ),
      insertShareOpen: async (shareId: string) => {
        opens.push({ shareId, openedAt: new Date() });
      },
    },
    reportsRepo: {
      async findDetailById(owner: string, id: string) {
        const report = await this.findReportById(owner, id);
        const insights = () => ({
          doctorQuestions: ["What changed since my last visit?"],
          translations: {
            hi: {
              status: "done",
              text: {
                [question]: "मैं अपने डॉक्टर से क्या पूछूँ?",
                "What changed since my last visit?": "पिछली बार से क्या बदला है?",
              },
            },
          },
        });
        return report && { report, date: report.collectedAt, insights };
      },
      findReportById: async (owner: string, id: string) => {
        const report = findReport(owner, id);
        return (
          report && {
            ...report,
            profileId: ids.profile,
            title: "Panel B",
            labName: "Made-up Labs",
            collectedAt: "2026-09-01",
            reportedAt: "2026-09-02",
            note: "Started walking daily.",
            createdAt: new Date("2026-09-02T00:00:00Z"),
            markerCount: 0,
          }
        );
      },
      listReportFiles: async () => [
        {
          id: "file-1",
          name: "Arjun Mehta x-ray.jpg",
          pageClasses: ["raw_image"],
          skipReason: null,
        },
      ],
      listStudies: async () => [],
      listReportMarkers: async () => [],
      listFollowUps: async () => [],
      findReportInsights: async () => undefined,
    },
    findingsRepo: {
      listFindings: async () => [],
      findVisit: async () => ({
        visit: { date: "2026-09-01", markers: [], studies: [] },
        patterns: [{ askDoctor: [question] }],
      }),
    },
    profilesRepo: {
      insertSelfProfileIfMissing: async (_owner: string, name: string) => {
        profile.name = name;
      },
      findProfileById: async (owner: string, id: string) =>
        owner === "alice" && id === ids.profile
          ? { id, ...profile, dateOfBirth: "1990-05-20", sex: "male" }
          : undefined,
    },
  };
});

vi.mock("../../lib/supabase.js", () => ({
  supabase: { auth: { admin: { getUserById: store.getUserById } } },
}));
vi.mock("./shares.repo.js", () => store.sharesRepo);
vi.mock("../reports/reports.repo.js", () => store.reportsRepo);
vi.mock("../findings/findings.repo.js", () => store.findingsRepo);
vi.mock("../profiles/profiles.repo.js", () => store.profilesRepo);

const app = new Hono<AuthEnv>()
  .use(async (c, next) => {
    c.set("userId", c.req.header("x-user") ?? "alice");
    await next();
  })
  .route("/reports", sharesRoutes);
app.onError(handleError);

const appWithoutSession = new Hono().route("/share", sharedExportRoutes);
appWithoutSession.onError(handleError);

const dayMs = 24 * 60 * 60 * 1000;

function call(method: string, path: string, user = "alice", body?: object) {
  return app.request(path, {
    method,
    headers: { "x-user": user, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

async function share(body: object = {}) {
  const res = await call("POST", `/reports/${ids.done}/share`, "alice", body);
  return { res, body: (await res.json()) as { id: string; token: string; expiresAt: string } };
}

const open = (token: string) => appWithoutSession.request(`/share/${token}`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-10-13T06:00:00Z"));
  store.profile.name = "Arjun Mehta";
  store.profile.isSelf = true;
  store.getUserById.mockReset().mockResolvedValue({
    data: { user: { email: "asha.rao1984@example.com" } },
    error: null,
  });
  store.shares.length = 0;
  store.opens.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

test("a share token is 32 random bytes in base64url and only its hash is stored", async () => {
  const one = await share();
  const two = await share();
  expect(one.res.status).toBe(201);
  expect(one.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(Buffer.from(one.body.token, "base64url")).toHaveLength(32);
  expect(one.body.token).not.toBe(two.body.token);
  expect(store.shares[0]?.tokenHash).toBe(
    createHash("sha256").update(one.body.token).digest("hex"),
  );
  expect(JSON.stringify(store.shares)).not.toContain(one.body.token);
});

test("a link ends after 7 days by default, at most after 30 days, and 0 or 31 days is refused", async () => {
  const now = Date.now();
  expect(new Date((await share()).body.expiresAt).getTime()).toBe(now + 7 * dayMs);
  expect(new Date((await share({ days: 30 })).body.expiresAt).getTime()).toBe(now + 30 * dayMs);
  expect((await share({ days: 31 })).res.status).toBe(400);
  expect((await share({ days: 0 })).res.status).toBe(400);
});

test("a report that is not read yet cannot be shared", async () => {
  const res = await call("POST", `/reports/${ids.queued}/share`, "alice", {});
  expect(res.status).toBe(409);
});

const signInEmail = "asha.rao1984@example.com";

test.each([
  { name: undefined, lookup: signInEmail, firstName: "" },
  { name: signInEmail, lookup: signInEmail, firstName: "" },
  { name: "Asha.rao1984@example.com", lookup: signInEmail, firstName: "" },
  { name: "other@example.org", lookup: signInEmail, firstName: "" },
  { name: "Arjun Mehta", lookup: signInEmail, firstName: "Arjun" },
  { name: "Asha", lookup: "asha@example.com", firstName: "Asha" },
  { name: "Arjun Mehta", lookup: "no email", firstName: "" },
  { name: "Arjun Mehta", lookup: "error", firstName: "" },
  { name: "Arjun Mehta", lookup: "offline", firstName: "" },
  { name: "Arjun Mehta", lookup: "timeout", firstName: "" },
])(
  "a share shows '$firstName' for self name $name and lookup $lookup",
  async ({ name, lookup, firstName }) => {
    await ensureSelfProfile("alice", signInEmail, name);
    expect(store.profile.name).toBe(name ?? "asha.rao1984");
    if (lookup === "timeout") {
      store.getUserById.mockReturnValueOnce(new Promise<never>(() => {}));
    } else if (lookup === "offline") {
      store.getUserById.mockRejectedValueOnce(new Error("offline"));
    } else if (lookup === "error") {
      store.getUserById.mockResolvedValueOnce({ data: { user: null }, error: { status: 500 } });
    } else {
      const user = lookup === "no email" ? {} : { email: lookup };
      store.getUserById.mockResolvedValueOnce({ data: { user }, error: null });
    }

    const { body } = await share();
    const response = open(body.token);
    if (lookup === "timeout") await vi.advanceTimersByTimeAsync(6000);
    const res = await response;
    expect(res.status).toBe(200);
    expect(store.getUserById).toHaveBeenCalledWith("alice");
    expect(await res.json()).toMatchObject({
      report: { header: { title: "Panel B" } },
      person: { firstName },
    });
  },
);

test("a share hides a self name shortened from a long email prefix", async () => {
  const email = `${"a".repeat(81)}@example.com`;
  store.profile.name = "a".repeat(80);
  store.getUserById.mockResolvedValueOnce({ data: { user: { email } }, error: null });
  const { body } = await share();
  const res = await open(body.token);
  expect(await res.json()).toMatchObject({ person: { firstName: "" } });
});

test("a share keeps a typed non-self name without looking up the owner", async () => {
  store.profile.isSelf = false;
  store.profile.name = "asha.rao1984";
  const { body } = await share();
  expect(await (await open(body.token)).json()).toMatchObject({
    person: { firstName: "asha.rao1984" },
  });
  expect(store.getUserById).not.toHaveBeenCalled();
});

test("an open link returns the export without a session and counts each open", async () => {
  const { body } = await share();

  const res = await open(body.token);
  await open(body.token);

  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  const data = await res.json();
  expect(data).not.toHaveProperty("earlier");
  expect(data).toMatchObject({
    expiresAt: body.expiresAt,
    person: { firstName: "Arjun", age: 36 },
    report: {
      header: { labName: "Made-up Labs", collectedAt: "2026-09-01" },
      note: "Started walking daily.",
    },
  });
  const links = await (await call("GET", `/reports/${ids.done}/share`)).json();
  expect(links).toEqual([expect.objectContaining({ id: body.id, openCount: 2 })]);
});

test("a Hindi share translates only questions from the shared visit", async () => {
  const { body } = await share();
  const res = await appWithoutSession.request(`/share/${body.token}`, {
    headers: { "Accept-Language": "hi" },
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    report: { doctorQuestions: ["मैं अपने डॉक्टर से क्या पूछूँ?"] },
  });
});

test("the shared export never carries the full name, the date of birth or a file name", async () => {
  const { body } = await share();
  const text = await (await open(body.token)).text();
  expect(text).not.toContain("Mehta");
  expect(text).not.toContain("1990-05-20");
  expect(text).toContain('"images":["Image 1"]');
});

test("a link answers 404 after it expires", async () => {
  const { body } = await share({ days: 1 });
  vi.setSystemTime(Date.now() + dayMs + 1);
  expect((await open(body.token)).status).toBe(404);
  expect(await (await call("GET", `/reports/${ids.done}/share`)).json()).toEqual([]);
});

test("a link the owner ends early answers 404 and leaves the open list", async () => {
  const { body } = await share();
  expect((await open(body.token)).status).toBe(200);

  const res = await call("DELETE", `/reports/${ids.done}/share/${body.id}`);

  expect(res.status).toBe(204);
  expect((await open(body.token)).status).toBe(404);
  expect(await (await call("GET", `/reports/${ids.done}/share`)).json()).toEqual([]);
  expect((await call("DELETE", `/reports/${ids.done}/share/${body.id}`)).status).toBe(404);
});

test("only a well-formed unknown token reaches the lookup and all return the same 404", async () => {
  const lookup = store.sharesRepo.findOpenShare.mockClear();
  const prefix = "a".repeat(42);
  for (const token of ["a%2Bb", prefix, prefix + "aa", prefix + "%2B"]) {
    const res = await open(token);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ title: "This link has ended" });
    expect(lookup).not.toHaveBeenCalled();
  }
  const res = await open(prefix + "A");
  expect(res.status).toBe(404);
  expect(await res.json()).toMatchObject({ title: "This link has ended" });
  expect(lookup).toHaveBeenCalledOnce();
});

test("an unknown token answers 404", async () => {
  const { res, body } = await share();
  expect(res.status).toBe(201);
  const unknown = (body.token.startsWith("a") ? "b" : "a") + body.token.slice(1);
  const missing = await open(unknown);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({
    type: "about:blank",
    title: "This link has ended",
    status: 404,
  });

  const valid = await open(body.token);
  expect(valid.status).toBe(200);
  expect(await valid.json()).toMatchObject({
    expiresAt: body.expiresAt,
    report: { header: { title: "Panel B" } },
  });
});

test("another user cannot list, make or end the links of a report", async () => {
  const { body } = await share();
  expect((await call("GET", `/reports/${ids.done}/share`, "bob")).status).toBe(404);
  expect((await call("POST", `/reports/${ids.done}/share`, "bob", {})).status).toBe(404);
  expect((await call("DELETE", `/reports/${ids.done}/share/${body.id}`, "bob")).status).toBe(404);
  expect((await open(body.token)).status).toBe(200);
});
