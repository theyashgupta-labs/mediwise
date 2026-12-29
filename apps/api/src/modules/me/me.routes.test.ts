import { consentKinds, policyVersion } from "@mediwise/shared";
import { Hono } from "hono";
import { createHash, randomUUID } from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { env } from "../../config/env.js";
import type { QuestionCounts } from "../../db/fragments.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { atClaudeFailureLimit, recordClaudeFailure } from "../spend/index.js";
import type { exportByOwner } from "./me.repo.js";
import { meRoutes } from "./me.routes.js";

type Download = Awaited<ReturnType<typeof exportByOwner>>["data"];

const store = vi.hoisted(() => {
  const state = {
    markers: [] as object[],
    studyMeasurements: [] as object[],
    queued: [] as string[],
    names: new Map<string, string>(),
    paths: new Map<string, string[]>(),
    removeCalls: [] as string[][],
    deletedUsers: [] as string[],
    deletionLog: [] as { userIdHash: string; files: number }[],
    credits: 3,
    freeCredits: 3,
    packs: 0,
    purchases: new Set<string>(),
    charged: 2,
  };
  return {
    state,
    profilesRepo: {
      insertSelfProfileIfMissing: async (owner: string, name: string) => {
        if (!state.names.has(owner)) state.names.set(owner, name);
      },
    },
    repo: {
      listFilePathsByOwner: async (owner: string) =>
        (state.paths.get(owner) ?? []).map((path, index) => ({
          id: String(index),
          path,
          skipReason: null,
        })),
      findSelfName: async (owner: string) => state.names.get(owner),
      updateSelfName: async (owner: string, name: string) => {
        state.names.set(owner, name);
        return name;
      },
      deleteAllByOwner: async (owner: string, log: { userIdHash: string }) => {
        const paths = state.paths.get(owner) ?? [];
        state.queued.push(...paths);
        state.deletionLog.push({ ...log, files: paths.length });
        state.names.delete(owner);
        state.paths.delete(owner);
      },
      exportByOwner: async (owner: string, withFiles = false) => ({
        data: {
          profiles: [{ name: state.names.get(owner) }],
          episodes: [],
          reports: [],
          markers: state.markers,
          reportFiles: [],
          studies: [],
          studyMeasurements: state.studyMeasurements,
          findings: [],
          reportLinks: [],
          followUps: [],
          questions: [],
          consents: [],
          shares: [],
          shareOpens: [],
          credits: [],
          payments: [],
        } satisfies Record<keyof Download, unknown[]>,
        files: (withFiles ? (state.paths.get(owner) ?? []) : []).map((path, index) => ({
          id: String(index),
          skipReason: null,
          reportId: "r1",
          path,
          name: index === 0 ? null : `page ${index}.jpg`,
        })),
      }),
    },
    storage: {
      remove: async (paths: string[]) => {
        state.removeCalls.push(paths);
      },
      createSignedDownloadUrls: async (files: { path: string; name: string }[]) =>
        files.map((file) => ({ ...file, url: `https://signed.example/${file.path}` })),
    },
    supabase: {
      auth: {
        admin: {
          deleteUser: async (id: string): Promise<{ error: Error | null }> => {
            state.deletedUsers.push(id);
            return { error: null };
          },
        },
      },
    },
  };
});

type ConsentRow = {
  userId: string;
  kind: string;
  policyVersion: string;
  acceptedAt: Date;
  withdrawnAt: Date | null;
  userAgentHash: string | null;
};
const consents = vi.hoisted(() => [] as ConsentRow[]);

vi.mock("../storage-deletions/storage-deletions.repo.js", () => ({
  listRemovablePaths: async (after?: string) =>
    store.state.queued.slice(after ? store.state.queued.indexOf(after) + 1 : 0).slice(0, 1000),
  finishDeletions: async () => {},
}));
vi.mock("./me.repo.js", () => store.repo);
vi.mock("../consents/consents.repo.js", () => ({
  listConsentsByUser: async (userId: string) =>
    consents
      .filter((row) => row.userId === userId)
      .map(({ kind, policyVersion, acceptedAt, withdrawnAt }) => ({
        kind,
        policyVersion,
        acceptedAt,
        withdrawnAt,
      })),
  insertConsents: async (
    userId: string,
    kinds: string[],
    policyVersion: string,
    userAgentHash: string | null,
  ) => {
    for (const kind of kinds) {
      consents.push({
        userId,
        kind,
        policyVersion,
        acceptedAt: new Date(),
        withdrawnAt: null,
        userAgentHash,
      });
    }
  },
}));
const spend = vi.hoisted(() => ({ global: false, user: false, offline: false }));
vi.mock("../spend/spend.repo.js", () => ({
  listJobsThisMonth: async () => {
    if (spend.offline) throw new Error("Spend unavailable");
    return spend.global ? [{ outputTokens: 2_000_000 }] : [];
  },
  listQuestionsThisMonth: async () => [],
  listUserJobsLast30Days: async (userId: string) =>
    spend.user && userId === "alice" ? [{ outputTokens: 400_000 }] : [],
  listUserQuestionsLast30Days: async (userId: string) => {
    if (userId === "unavailable") throw new Error("Spend unavailable");
    return [];
  },
}));
vi.mock("../credits/credits.repo.js", () => ({
  findCreditSummary: async () => ({
    balance: store.state.credits,
    waiting: store.state.credits - store.state.freeCredits,
    reads: 1,
    packs: store.state.packs,
    charged: store.state.charged,
  }),
  findQuestionCounts: async () => ({
    reads: 1,
    packs: store.state.packs,
    charged: store.state.charged,
  }),
  debitQuestionPack: async (
    userId: string,
    _note: string,
    canDebit: (usage: { balance: number; waiting: number }) => boolean,
    requestId: string,
    hasQuestions: (counts: QuestionCounts) => boolean,
  ) => {
    const key = `${userId}:${requestId}`;
    if (store.state.purchases.has(key)) return store.state.credits;
    const { packs, charged } = store.state;
    if (hasQuestions({ reads: 1, packs, charged })) return store.state.credits;
    const usage = {
      balance: store.state.credits,
      waiting: store.state.credits - store.state.freeCredits,
    };
    if (!canDebit(usage)) return undefined;
    if (requestId) store.state.purchases.add(key);
    store.state.freeCredits -= 1;
    store.state.packs += 1;
    return --store.state.credits;
  },
}));
vi.mock("../profiles/profiles.repo.js", () => store.profilesRepo);
vi.mock("../../lib/storage.js", () => store.storage);
vi.mock("../../lib/supabase.js", () => ({ supabase: store.supabase }));

const app = new Hono<AuthEnv>()
  .use(async (c, next) => {
    c.set("userId", c.req.header("x-user") ?? "alice");
    c.set("email", `${c.var.userId}@example.com`);
    c.set("name", c.req.header("x-name"));
    await next();
  })
  .route("/me", meRoutes);
app.onError(handleError);

function call(method: string, path: string, body?: object, user = "alice", name?: string) {
  return app.request(path, {
    method,
    headers: {
      "x-user": user,
      "Content-Type": "application/json",
      ...(name && { "x-name": name }),
    },
    body: body && JSON.stringify(body),
  });
}

beforeEach(() => {
  spend.offline = false;
  spend.global = false;
  spend.user = false;
  env.CLAUDE_MONTHLY_CAP_CENTS = 2000;
  store.state.purchases.clear();
  store.state.names.clear();
  store.state.paths.clear();
  store.state.markers.length = 0;
  store.state.studyMeasurements.length = 0;
  store.state.queued.length = 0;
  store.state.removeCalls.length = 0;
  store.state.deletedUsers.length = 0;
  store.state.deletionLog.length = 0;
  Object.assign(store.state, { credits: 3, freeCredits: 3, packs: 0, charged: 2 });
  env.ASSISTANT_ENABLED = true;
  env.ASSISTANT_REVIEW = false;
  env.CLAUDE_HARD_STOP = false;
  env.PAYMENTS_ENABLED = false;
  consents.length = 0;
});

test("GET /me returns the email, the self profile name, defaulting to the email name, the credit balance and the questions left", async () => {
  expect(await (await call("GET", "/me")).json()).toEqual({
    userId: "alice",
    email: "alice@example.com",
    name: "alice",
    credits: 3,
    questionsLeft: 3,
    assistant: { enabled: true, outOfQuestions: null, reviewRequired: false, consented: false },
  });
});

async function getMeBody() {
  return (await (await call("GET", "/me")).json()) as {
    questionsLeft: number;
    assistant: {
      enabled: boolean;
      outOfQuestions: string | null;
      reviewRequired: boolean;
      consented: boolean;
    };
  };
}

test("GET /me at 0 questions with a free credit names use_credit as the next step", async () => {
  store.state.charged = 5;
  const body = await getMeBody();
  expect(body.questionsLeft).toBe(0);
  expect(body.assistant).toMatchObject({ enabled: true, outOfQuestions: "use_credit" });
});

test("GET /me at 0 questions with the only credit held by a waiting report names add_report while payments are off", async () => {
  Object.assign(store.state, { charged: 5, credits: 1, freeCredits: 0 });
  expect((await getMeBody()).assistant.outOfQuestions).toBe("add_report");
});

test("GET /me at 0 questions with no free credit names buy while payments are on", async () => {
  Object.assign(store.state, { charged: 5, credits: 0, freeCredits: 0 });
  env.PAYMENTS_ENABLED = true;
  expect((await getMeBody()).assistant.outOfQuestions).toBe("buy");
});

test("GET /me while the assistant is off says so and names no next step", async () => {
  store.state.charged = 5;
  env.ASSISTANT_ENABLED = false;
  expect((await getMeBody()).assistant).toEqual({
    enabled: false,
    outOfQuestions: null,
    reviewRequired: false,
    consented: false,
  });
});

function buyPack(requestId = randomUUID()) {
  return call("POST", "/me/question-packs", { requestId });
}

test.each([undefined, {}, { requestId: "invalid" }])(
  "POST /me/question-packs rejects %j without spending a credit",
  async (body) => {
    const res = await call("POST", "/me/question-packs", body);
    expect(res.status).toBe(400);
    expect(store.state.credits).toBe(3);
    expect(store.state.packs).toBe(0);
  },
);

test("a request with questions left answers 201 without spending a credit", async () => {
  const res = await buyPack();
  expect(res.status).toBe(201);
  expect(await res.json()).toEqual({ credits: 3, questionsLeft: 3 });
  expect(store.state.packs).toBe(0);
});

test("a different request buys a second pack after the first is used", async () => {
  store.state.charged = 5;
  const requestId = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await buyPack(requestId);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ credits: 2, questionsLeft: 20 });
  }
  expect(store.state.packs).toBe(1);
  store.state.charged += 20;
  const second = await buyPack();
  expect(second.status).toBe(201);
  expect(await second.json()).toEqual({ credits: 1, questionsLeft: 20 });
  expect(store.state.packs).toBe(2);
});

test("a replay after spending the last credit still answers 201", async () => {
  Object.assign(store.state, { charged: 5, credits: 1, freeCredits: 1 });
  const requestId = randomUUID();
  expect((await buyPack(requestId)).status).toBe(201);
  const replay = await buyPack(requestId);
  expect(replay.status).toBe(201);
  expect(await replay.json()).toEqual({ credits: 0, questionsLeft: 20 });
  expect(store.state.packs).toBe(1);
});

test.each(["global", "user"] as const)("the %s monthly cap blocks only new packs", async (cap) => {
  store.state.charged = 5;
  const requestId = randomUUID();
  expect((await buyPack(requestId)).status).toBe(201);
  spend[cap] = true;
  expect((await buyPack()).status).toBe(201);
  store.state.charged += 20;
  expect((await buyPack(requestId)).status).toBe(201);
  const res = await buyPack();
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({
    title:
      "You cannot get more questions at the moment. We did not use your credit. Try again later.",
  });
  expect(store.state.credits).toBe(2);
  expect(store.state.packs).toBe(1);
});

test("the hourly Claude pause returns 503 and keeps the credit", async () => {
  store.state.charged = 5;
  const userId = randomUUID();
  for (let i = 0; i < 5; i++) recordClaudeFailure(userId);
  expect(atClaudeFailureLimit(userId)).toBe(true);
  const res = await call("POST", "/me/question-packs", { requestId: randomUUID() }, userId);
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({
    title:
      "You cannot get more questions at the moment. We did not use your credit. Try again later.",
  });
  expect(store.state.credits).toBe(3);
  expect(store.state.packs).toBe(0);
});

test("a paused question pack returns a Hindi 503 problem without spending a credit", async () => {
  env.CLAUDE_HARD_STOP = true;
  store.state.charged = 5;
  const res = await app.request("/me/question-packs", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept-Language": "hi" },
    body: JSON.stringify({ requestId: randomUUID() }),
  });
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({
    title: "अभी आप और सवाल नहीं ले सकते। हमने आपका क्रेडिट नहीं काटा। बाद में फिर कोशिश करें।",
  });
  expect(store.state.credits).toBe(3);
  expect(store.state.packs).toBe(0);
});

test("POST /me/question-packs spends 1 credit for 20 questions", async () => {
  store.state.charged = 5;
  const res = await buyPack();
  expect(res.status).toBe(201);
  expect(await res.json()).toEqual({ credits: 2, questionsLeft: 20 });
});

test("POST /me/question-packs with no free credit answers 402 with the no-free-credit copy while payments are off", async () => {
  store.state.charged = 5;
  store.state.freeCredits = 0;
  const res = await buyPack();
  expect(res.status).toBe(402);
  expect(await res.json()).toMatchObject({ title: "You have no credits available." });
  expect(store.state.packs).toBe(0);
});

test("POST /me/question-packs with no free credit answers 402 with the buy copy while payments are on", async () => {
  store.state.charged = 5;
  store.state.freeCredits = 0;
  env.PAYMENTS_ENABLED = true;
  expect(await (await buyPack()).json()).toMatchObject({
    title: "You have no credits available. Buy credits to get more questions.",
  });
});

test("POST /me/question-packs answers 404 and spends nothing while the assistant is off", async () => {
  env.ASSISTANT_ENABLED = false;
  expect((await buyPack()).status).toBe(404);
  expect(store.state.packs).toBe(0);
});

test("a first Google sign-in creates the self profile with the Google name", async () => {
  const res = await call("GET", "/me", undefined, "gina", "Gina Rao");
  expect(await res.json()).toMatchObject({ email: "gina@example.com", name: "Gina Rao" });
});

test("a Google sign-in keeps the name of an existing self profile", async () => {
  await call("PATCH", "/me", { name: "Alice" });
  const res = await call("GET", "/me", undefined, "alice", "Alice From Google");
  expect(await res.json()).toMatchObject({ name: "Alice" });
});

test("PATCH /me changes the name that GET /me returns", async () => {
  const res = await call("PATCH", "/me", { name: "  Alice Rao " });
  expect(await res.json()).toEqual({
    userId: "alice",
    email: "alice@example.com",
    name: "Alice Rao",
  });
  expect(await (await call("GET", "/me")).json()).toMatchObject({ name: "Alice Rao" });
});

test("PATCH /me rejects an empty name", async () => {
  expect((await call("PATCH", "/me", { name: " " })).status).toBe(400);
});

test("DELETE /me without the typed confirm returns 400 and deletes nothing", async () => {
  await call("GET", "/me");
  store.state.paths.set("alice", ["alice/r1/0.pdf"]);
  for (const body of [undefined, {}, { confirm: "delete" }]) {
    expect((await call("DELETE", "/me", body)).status).toBe(400);
  }
  expect(store.state.removeCalls).toEqual([]);
  expect(store.state.names.has("alice")).toBe(true);
  expect(store.state.deletionLog).toEqual([]);
});

test("DELETE /me removes rows, files in batches of 1000 and the sign-in", async () => {
  await call("GET", "/me");
  await call("GET", "/me", undefined, "bob");
  const paths = Array.from({ length: 2001 }, (_, i) => `alice/r/${i}.jpg`);
  store.state.paths.set("alice", paths);
  const res = await call("DELETE", "/me", { confirm: "DELETE" });
  expect(res.status).toBe(204);
  expect(store.state.removeCalls.map((batch) => batch.length)).toEqual([1000, 1000, 1]);
  expect(store.state.removeCalls.flat()).toEqual(paths);
  expect(store.state.names.has("alice")).toBe(false);
  expect(store.state.names.has("bob")).toBe(true);
  expect(store.state.deletedUsers).toEqual(["alice"]);
});

test("DELETE /me logs the deletion with a hash of the user id and the file count, never the id", async () => {
  await call("GET", "/me");
  store.state.paths.set("alice", ["alice/r1/0.pdf", "alice/r1/1.jpg"]);
  expect((await call("DELETE", "/me", { confirm: "DELETE" })).status).toBe(204);
  expect(store.state.deletionLog).toEqual([
    { userIdHash: createHash("sha256").update("alice").digest("hex"), files: 2 },
  ]);
  expect(JSON.stringify(store.state.deletionLog)).not.toContain("alice");
});

test("DELETE /me deletes rows and sign-in even when storage fails", async () => {
  await call("GET", "/me");
  store.state.paths.set("alice", ["alice/r1/0.pdf"]);
  const remove = vi.spyOn(store.storage, "remove").mockRejectedValueOnce(new Error("storage down"));
  expect((await call("DELETE", "/me", { confirm: "DELETE" })).status).toBe(204);
  expect(store.state.names.has("alice")).toBe(false);
  expect(store.state.deletedUsers).toEqual(["alice"]);
  expect(store.state.deletionLog).toHaveLength(1);
  remove.mockRestore();
});

test("DELETE /me answers a problem when Supabase keeps the sign-in", async () => {
  await call("GET", "/me");
  const deleteUser = vi
    .spyOn(store.supabase.auth.admin, "deleteUser")
    .mockResolvedValueOnce({ error: new Error("auth down") });
  const res = await call("DELETE", "/me", { confirm: "DELETE" });
  expect(res.status).toBe(502);
  expect(store.state.names.has("alice")).toBe(false);
  deleteUser.mockRestore();
});

const convertedCreatinine = {
  markerKey: "creatinine",
  value: 1,
  unit: "mg/dL",
  printedValue: 88.4,
  printedUnit: "umol/L",
};

test.each([
  {
    scenario: "converted creatinine with reversed bounds",
    reading: convertedCreatinine,
    labRangeLow: 104,
    labRangeHigh: 59,
    keep: false,
  },
  {
    scenario: "converted creatinine with readable bounds",
    reading: convertedCreatinine,
    labRangeLow: 59,
    labRangeHigh: 104,
    keep: true,
  },
  {
    scenario: "a zero repeat that supplies the missing unit",
    reading: { ...convertedCreatinine, printedUnit: null, value: 0, printedValue: 0 },
    labRangeLow: 104,
    labRangeHigh: 59,
    keep: false,
  },
  {
    scenario: "a converted zero",
    reading: { ...convertedCreatinine, value: 0, printedValue: 0 },
    labRangeLow: 104,
    labRangeHigh: 59,
    keep: false,
  },
  {
    scenario: "a text result with different units",
    reading: { ...convertedCreatinine, value: null, printedValue: null, valueText: "<59" },
    labRangeLow: 104,
    labRangeHigh: 59,
    keep: false,
  },
  {
    scenario: "identical units",
    reading: { ...convertedCreatinine, printedValue: 1, printedUnit: "mg/dL" },
    labRangeLow: 0.67,
    labRangeHigh: 1.18,
    keep: true,
  },
  {
    scenario: "units that differ only in case",
    reading: { ...convertedCreatinine, printedValue: 1, printedUnit: "mg/dl" },
    labRangeLow: 0.67,
    labRangeHigh: 1.18,
    keep: true,
  },
  {
    scenario: "a different printed value without a printed unit",
    reading: { ...convertedCreatinine, printedUnit: null },
    labRangeLow: 104,
    labRangeHigh: 59,
    keep: false,
  },
  {
    scenario: "a text result with a numeric repeat and no printed unit",
    reading: { ...convertedCreatinine, printedUnit: null, printedValue: null, valueText: "<90" },
    labRangeLow: 104,
    labRangeHigh: 59,
    keep: false,
  },
  {
    scenario: "an old row with reversed bounds and no printed reading",
    reading: {
      markerKey: "ferritin",
      value: 5,
      unit: "ng/mL",
      printedValue: null,
      printedUnit: null,
      valueText: null,
    },
    labRangeLow: 30,
    labRangeHigh: 13,
    keep: true,
  },
])(
  "the account export handles lab bounds for $scenario and clears reversed calibrated bounds",
  async ({ reading, labRangeLow, labRangeHigh, keep }) => {
    const row = {
      reportId: "r1",
      ...reading,
      status: "risk",
      labRangeLow,
      labRangeHigh,
      calibratedLow: 30,
      calibratedHigh: 13,
    };
    store.state.markers.push({ ...row });
    const res = await call("GET", "/me/export");
    expect(await res.json()).toMatchObject({
      markers: [
        {
          ...row,
          labRangeLow: keep ? labRangeLow : null,
          labRangeHigh: keep ? labRangeHigh : null,
          calibratedLow: null,
          calibratedHigh: null,
        },
      ],
    });
    expect(store.state.markers).toEqual([row]);
  },
);

test("GET /me/export answers a JSON attachment with the user's data", async () => {
  await call("PATCH", "/me", { name: "Alice" });
  const res = await call("GET", "/me/export");
  expect(res.headers.get("Content-Disposition")).toBe(
    'attachment; filename="mediwise-export.json"',
  );
  const body = (await res.json()) as object;
  expect(body).toMatchObject({
    exportedAt: expect.any(String),
    profiles: [{ name: "Alice" }],
    reports: [],
    markers: [],
  });
  expect(Object.keys(body).sort()).toEqual([
    "consents",
    "credits",
    "episodes",
    "exportedAt",
    "findings",
    "followUps",
    "markers",
    "payments",
    "profiles",
    "questions",
    "reportFiles",
    "reportLinks",
    "reports",
    "shareOpens",
    "shares",
    "studies",
    "studyMeasurements",
  ]);
});

test("GET /me/export?files=1 adds a download URL with the name of every stored file", async () => {
  store.state.paths.set("alice", ["alice/r1/0.pdf", "alice/r1/1.jpg"]);
  const res = await call("GET", "/me/export?files=1");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { files: unknown[]; profiles: unknown[] };
  expect(body.files).toEqual([
    { reportId: "r1", name: "0.pdf", url: "https://signed.example/alice/r1/0.pdf" },
    { reportId: "r1", name: "page 1.jpg", url: "https://signed.example/alice/r1/1.jpg" },
  ]);
  expect(body.profiles).toHaveLength(1);
});

test("GET /me/export with an unknown files value answers 400", async () => {
  expect((await call("GET", "/me/export?files=yes")).status).toBe(400);
});

test("during the review month GET /me asks for consent until POST /me/consents stores assistant_review", async () => {
  env.ASSISTANT_REVIEW = true;
  expect((await getMeBody()).assistant).toMatchObject({ reviewRequired: true, consented: false });

  expect((await call("POST", "/me/consents", { kinds: ["assistant_review"] })).status).toBe(201);
  expect((await getMeBody()).assistant).toMatchObject({ reviewRequired: true, consented: true });
});

test("the review month needs the assistant on", async () => {
  env.ASSISTANT_REVIEW = true;
  env.ASSISTANT_ENABLED = false;
  expect((await getMeBody()).assistant).toMatchObject({ reviewRequired: false, consented: false });
});

test("GET /me/consents names the terms and the health data consent as missing for a new user", async () => {
  const res = await call("GET", "/me/consents");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    policyVersion,
    consents: [],
    missing: ["terms", "health_data"],
  });
});

test("POST /me/consents stores each kind with the server policy version and the user agent hash", async () => {
  const res = await app.request("/me/consents", {
    method: "POST",
    headers: {
      "x-user": "alice",
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0 Test",
    },
    body: JSON.stringify({ kinds: ["terms", "health_data"] }),
  });

  expect(res.status).toBe(201);
  const body = (await res.json()) as { missing: string[]; consents: { policyVersion: string }[] };
  expect(body.missing).toEqual([]);
  expect(body.consents.map(({ policyVersion }) => policyVersion)).toEqual([
    policyVersion,
    policyVersion,
  ]);
  expect(consents.map(({ userAgentHash }) => userAgentHash)).toEqual([
    "907a76066e8277153f98ff4c6d15d90597ab5330471855cfe14dc60ba7067843",
    "907a76066e8277153f98ff4c6d15d90597ab5330471855cfe14dc60ba7067843",
  ]);
});

test("POST /me/consents ignores a policy version in the body", async () => {
  await call("POST", "/me/consents", { kinds: ["terms"], policyVersion: "1999-01-01" });
  expect(consents.map(({ policyVersion }) => policyVersion)).toEqual([policyVersion]);
});

test("POST /me/consents rejects more entries than there are consent kinds", async () => {
  const res = await call("POST", "/me/consents", { kinds: [...consentKinds, "terms"] });
  expect(res.status).toBe(400);
  expect(res.headers.get("Content-Type")).toContain("application/problem+json");
  expect(await res.json()).toMatchObject({ status: 400 });
  expect(consents).toEqual([]);
});

test("POST /me/consents answers 400 and stores nothing for an empty list or an unknown kind", async () => {
  expect((await call("POST", "/me/consents", { kinds: [] })).status).toBe(400);
  expect((await call("POST", "/me/consents", { kinds: ["marketing"] })).status).toBe(400);
  expect((await call("POST", "/me/consents", {})).status).toBe(400);
  expect(consents).toEqual([]);
});

test.each([
  { kind: "replay", source: "global" },
  { kind: "remaining", source: "global" },
  { kind: "purchase", source: "global" },
  { kind: "replay", source: "user" },
  { kind: "remaining", source: "user" },
  { kind: "purchase", source: "user" },
])("a pack $kind preserves the balance during a $source spend outage", async ({ kind, source }) => {
  spend.offline = source === "global";
  const userId = spend.offline ? "alice" : "unavailable";
  const requestId = randomUUID();
  if (kind !== "remaining") store.state.charged = 5;
  if (kind === "replay") {
    store.state.purchases.add(`${userId}:${requestId}`);
    store.state.packs = 1;
    store.state.charged = 25;
  }
  const response = await call("POST", "/me/question-packs", { requestId }, userId);
  expect(response.status).toBe(kind === "purchase" ? 500 : 201);
  if (kind !== "purchase") {
    expect(await response.json()).toEqual({
      credits: 3,
      questionsLeft: kind === "replay" ? 0 : 3,
    });
  }
  expect(store.state.credits).toBe(3);
});

test("the account export shows both dimensions of an older scan in the stored unit", async () => {
  const row = { studyId: "s1", key: "spleen_length", value: 13, valueText: "130 x 50", unit: "cm" };
  store.state.studyMeasurements.push({ ...row });
  const res = await call("GET", "/me/export");
  expect(await res.json()).toMatchObject({
    studyMeasurements: [{ ...row, valueText: "13 x 5" }],
  });
  expect(store.state.studyMeasurements).toEqual([row]);
});
