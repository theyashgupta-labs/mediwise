import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { handleError } from "../../common/problem.js";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { jobs, profiles, reportFiles, reportMarkers, reports, studies } from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { runPaidCall } from "../spend/index.js";
import { findIntro } from "./year-review.repo.js";
import { yearReviewRoutes } from "./year-review.routes.js";
import { currentYearReviewIntroHash } from "./year-review.service.js";

const create = vi.hoisted(() => vi.fn());
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create } },
}));

const paid = ["Your score went from 80 to 86 across two reports."];
const fallback = [
  "This review covers 2 reports from 1 lab.",
  "Your score went from 80 to 86.",
  "No marker moved to a different status.",
];

beforeEach(() => {
  const cap = env.CLAUDE_MONTHLY_CAP_CENTS;
  env.CLAUDE_MONTHLY_CAP_CENTS = Number.MAX_SAFE_INTEGER;
  create.mockReset().mockResolvedValue({
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "write_intro",
        input: { sentences: paid.map((text) => ({ text, citedKeys: [] })) },
      },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 900, output_tokens: 80 },
  });
  return () => {
    env.CLAUDE_MONTHLY_CAP_CENTS = cap;
    create.mockReset();
  };
});

function account() {
  const userId = randomUUID();
  onTestFinished(async () => {
    await db.delete(jobs).where(eq(jobs.userId, userId));
  });
  return userId;
}

function review(userId: string, profileId: string) {
  const app = new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", userId);
      await next();
    })
    .route("/profiles", yearReviewRoutes)
    .onError(handleError);
  const path = `/profiles/${profileId}/year-review`;
  return {
    read: () => app.request(path),
    write: () => app.request(`${path}/intro`, { method: "POST" }),
  };
}

async function visits(userId: string) {
  const profileId = randomUUID();
  const cipher = await cipherFor(userId);
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: cipher.encrypt("Mira Sample"),
    relation: "other",
    ancestry: "unknown",
  });
  const first = randomUUID();
  const last = randomUUID();
  const report = { profileId, status: "done", sourceKind: "pdf", labName: "Moon Labs" } as const;
  await db.insert(reports).values([
    { ...report, id: first, collectedAt: "2025-01-10", score: 80 },
    { ...report, id: last, collectedAt: "2025-03-10", score: 86 },
  ]);
  return { profileId, first, last, ...review(userId, profileId) };
}

async function success(request: Response | Promise<Response>) {
  const response = await request;
  expect(response.status).toBe(200);
  return response.json() as Promise<unknown>;
}

test("the year in review flags an unread page in the first visit", async () => {
  const { first, read } = await visits(account());
  await db
    .update(reports)
    .set({ verdict: "We could not check 1 page." })
    .where(eq(reports.id, first));
  expect(await success(read())).toMatchObject({ unchecked: true });
});

test("the fallback intro avoids a no-change claim when a page is unread", async () => {
  const { last, write } = await visits(account());
  await db
    .update(reports)
    .set({ verdict: "We could not check 1 page." })
    .where(eq(reports.id, last));
  create.mockResolvedValueOnce({
    stop_reason: "refusal",
    content: [],
    usage: { input_tokens: 500, output_tokens: 10 },
  });
  expect(await success(write())).toMatchObject({
    intro: expect.not.arrayContaining(["No marker moved to a different status."]),
  });
});

test("a study file adds its distinct lab to the review", async () => {
  const { first, read } = await visits(account());
  expect(await success(read())).toMatchObject({ labCount: 1 });
  const reportFileId = randomUUID();
  await db.insert(reportFiles).values({
    id: reportFileId,
    reportId: first,
    storagePath: `${first}/scan.pdf`,
    mime: "application/pdf",
    size: 200,
    labName: "Star Imaging",
  });
  await db.insert(studies).values({ reportId: first, reportFileId, pageIndex: 0, kind: "xray" });
  expect(await success(read())).toMatchObject({ labCount: 2, reportCount: 2 });
});

test("a stranger cannot read a review or commission an intro", async () => {
  const owner = account();
  const stranger = account();
  const { profileId, read } = await visits(owner);
  expect(await success(read())).toMatchObject({ reportCount: 2 });
  const foreign = review(stranger, profileId);
  for (const request of [foreign.read, foreign.write]) {
    const response = await request();
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ title: "We could not find this profile" });
  }
  expect(create).not.toHaveBeenCalled();
  expect(await findIntro(profileId)).toBeNull();
  expect(await db.$count(jobs, eq(jobs.userId, stranger))).toBe(0);
  expect(await db.$count(jobs, eq(jobs.userId, owner))).toBe(0);
});

async function nearLimit() {
  const userId = account();
  await db.insert(jobs).values(
    Array.from({ length: 19 }, () => ({
      userId,
      kind: "lost_usage",
      status: "failed" as const,
      payload: { userId, draft: true },
      inputTokens: 100,
    })),
  );
  return userId;
}

async function expectTwentieth(userId: string, inputTokens: number, outputTokens: number) {
  const rows = await db.select().from(jobs).where(eq(jobs.userId, userId));
  expect(rows).toHaveLength(20);
  expect(rows.filter((row) => row.inputTokens !== 100)).toMatchObject([
    {
      kind: "lost_usage",
      payload: { userId, draft: true },
      inputTokens,
      outputTokens,
    },
  ]);
  expect(create).toHaveBeenCalledOnce();
}

test("the twentieth intro stays cached while another profile gets unsaved engine text", async () => {
  const userId = await nearLimit();
  const current = await visits(userId);
  const other = await visits(userId);
  expect(await success(current.write())).toMatchObject({ intro: paid });
  expect(await findIntro(current.profileId)).toMatchObject({ sentences: paid });
  expect(await success(current.write())).toMatchObject({ intro: paid });
  expect(await success(other.write())).toMatchObject({ intro: fallback });
  expect(await findIntro(other.profileId)).toBeNull();
  expect(await success(other.read())).toMatchObject({ intro: null });
  await expectTwentieth(userId, 900, 80);
});

test("a refused twentieth intro consumes the last draft without caching text", async () => {
  const userId = await nearLimit();
  const current = await visits(userId);
  create.mockResolvedValueOnce({
    stop_reason: "refusal",
    content: [],
    usage: { input_tokens: 500, output_tokens: 10 },
  });
  expect(await success(current.write())).toMatchObject({ intro: fallback });
  expect(await findIntro(current.profileId)).toBeNull();
  expect(await success(current.write())).toMatchObject({ intro: fallback });
  expect(await findIntro(current.profileId)).toBeNull();
  await expectTwentieth(userId, 500, 10);
});

/** Hold the paid queue until PostgreSQL finishes the initial cache read, then commit the deletion. */
async function deleteWhileQueued(userId: string, profileId: string, reportId: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const blocker = runPaidCall(userId, () => gate);
  let request: Promise<Response> | undefined;
  try {
    await db.transaction(async (tx) => {
      request = Promise.resolve(review(userId, profileId).write());
      await vi.waitFor(
        async () => {
          await tx.execute(sql`select pg_stat_clear_snapshot()`);
          const rows = await tx.execute(sql`
            select 1 from pg_stat_activity
            where datname = current_database() and pid <> pg_backend_pid()
              and query_start >= transaction_timestamp() and state = 'idle'
              and query ilike 'select%year_review_intro%from%profiles%'
          `);
          if (!rows.length) throw new Error("Still waiting for the initial intro read");
        },
        { timeout: 2500, interval: 10 },
      );
      await tx.delete(reports).where(eq(reports.id, reportId));
    });
  } finally {
    release();
    await blocker;
  }
  return await request!;
}

test("a queued intro omits the deleted visit from the prompt review and cache key", async () => {
  const userId = account();
  const { profileId, read, write } = await visits(userId);
  const deleted = randomUUID();
  await db.insert(reports).values({
    id: deleted,
    profileId,
    sourceKind: "pdf",
    status: "done",
    collectedAt: "2025-04-10",
    score: 91,
  });
  await db.insert(reportMarkers).values({
    reportId: deleted,
    rawName: "Creatinine",
    markerKey: "creatinine",
    value: 1.1,
    unit: "mg/dL",
    status: "optimal",
  });
  expect(await success(read())).toMatchObject({
    reportCount: 3,
    measuredOnce: [{ markerKey: "creatinine" }],
  });
  const oldHash = await currentYearReviewIntroHash(userId, profileId);
  const result = await success(deleteWhileQueued(userId, profileId, deleted));
  expect(result).toMatchObject({
    reportCount: 2,
    to: "2025-03-10",
    score: { to: 86 },
    measuredOnce: [],
    intro: paid,
  });
  expect(await db.$count(reportMarkers, eq(reportMarkers.reportId, deleted))).toBe(0);
  const prompt = JSON.stringify(create.mock.calls[0]?.[0]);
  expect(prompt).toContain("2025-01-10 to 2025-03-10. Reports: 2");
  expect(prompt).not.toContain("creatinine");
  expect(prompt).not.toContain("2025-04-10");
  const hash = await currentYearReviewIntroHash(userId, profileId);
  expect(hash).not.toBe(oldHash);
  expect(await findIntro(profileId)).toEqual({ hash, sentences: paid });
  expect(await success(write())).toEqual(result);
  expect(create).toHaveBeenCalledOnce();
});

test("a queued intro returns 404 when only one visit remains on that profile", async () => {
  const userId = account();
  const { profileId, last } = await visits(userId);
  await visits(userId);
  const response = await deleteWhileQueued(userId, profileId, last);
  expect(response.status).toBe(404);
  expect(await db.$count(reports, eq(reports.profileId, profileId))).toBe(1);
  expect(create).not.toHaveBeenCalled();
  expect(await findIntro(profileId)).toBeNull();
  expect(await db.$count(jobs, eq(jobs.userId, userId))).toBe(0);
});

test("unchecked visits bypass a cached intro and keep both warning causes", async () => {
  const userId = account();
  const { first, last, profileId, read, write } = await visits(userId);
  const checked = await success(write());
  expect(checked).toMatchObject({ intro: paid });
  expect(checked).not.toHaveProperty("unchecked");
  expect(checked).not.toHaveProperty("uncheckedCause");

  const intro = fallback.slice(0, 2);
  const page = "We could not check 1 page.";
  const range = "Lab ranges that we could not read: 1.";
  await db.update(reports).set({ verdict: page }).where(eq(reports.id, first));
  const pages = await success(read());
  expect(pages).toMatchObject({ unchecked: true, intro });
  expect(pages).not.toHaveProperty("uncheckedCause");

  await db.update(reports).set({ verdict: range }).where(eq(reports.id, first));
  expect(await success(read())).toMatchObject({ unchecked: true, uncheckedCause: "range", intro });
  expect(await currentYearReviewIntroHash(userId, profileId)).toBeNull();
  await db.update(reports).set({ verdict: page }).where(eq(reports.id, last));
  expect(await success(write())).toMatchObject({ unchecked: true, uncheckedCause: "both", intro });
  expect(create).toHaveBeenCalledOnce();
});

test("a review without a conflict keeps the parent response, facts and intro hash", async () => {
  const model = env.ANTHROPIC_NARRATIVE_MODEL;
  env.ANTHROPIC_NARRATIVE_MODEL = "claude-haiku-5-5";
  onTestFinished(() => {
    env.ANTHROPIC_NARRATIVE_MODEL = model;
  });
  const userId = account();
  const { profileId, read, write } = await visits(userId);
  const expected = {
    from: "2025-01-10",
    to: "2025-03-10",
    reportCount: 2,
    labCount: 1,
    score: { from: 80, to: 86 },
    moved: [],
    stillAtRisk: [],
    measuredOnce: [],
    intro: null,
  };
  const hash = "99e9342abe444a2bc8251103578e1c38b0f554a84a2215c6fa83cb1461c525a4";
  expect(await success(read())).toEqual(expected);
  expect(await currentYearReviewIntroHash(userId, profileId)).toBe(hash);
  expect(await success(write())).toEqual({ ...expected, intro: paid });
  expect(create.mock.calls[0]?.[0].messages[0].content[0].text).toBe(
    [
      "Review window: 2025-01-10 to 2025-03-10. Reports: 2. Labs: 1.",
      "Score: 80 at the start, 86 at the end.",
      "",
      "Review key list. Cite only these keys.",
      "Markers that moved or got worse (key | name | first value | last value | change):",
      "Markers that kept risk status (key | name | earlier value | last value | change):",
      "Markers measured once, with no trend (key | name | value):",
    ].join("\n"),
  );
  expect(await findIntro(profileId)).toEqual({ hash, sentences: paid });
  expect(await success(read())).toEqual({ ...expected, intro: paid });
  expect(create).toHaveBeenCalledOnce();
});

test.each(["valid", "invalid"])(
  "deleting a visit during a %s draft exposes a conflict in the remaining window",
  async (draft) => {
    const userId = account();
    const { profileId, first, last, read, write } = await visits(userId);
    const earlier = randomUUID();
    const deleted = randomUUID();
    const report = { profileId, status: "done", sourceKind: "pdf" } as const;
    await db.insert(reports).values([
      { ...report, id: earlier, collectedAt: "2025-01-10" },
      { ...report, id: deleted, collectedAt: "2026-03-01", score: 93 },
    ]);
    const glucose = { rawName: "Glucose", markerKey: "glucose_fasting", unit: "mg/dL" };
    await db.insert(reportMarkers).values([
      { ...glucose, reportId: first, value: 90, status: "optimal" },
      { ...glucose, reportId: earlier, value: 160, status: "risk" },
      {
        reportId: last,
        rawName: "LDL",
        markerKey: "ldl_cholesterol",
        value: 190,
        unit: "mg/dL",
        status: "risk",
      },
      {
        reportId: deleted,
        rawName: "Ferritin",
        markerKey: "ferritin",
        value: 987,
        unit: "ng/mL",
        status: "risk",
      },
    ]);
    expect(await success(read())).not.toHaveProperty("conflicts");
    create.mockImplementationOnce(async () => {
      await db.delete(reports).where(eq(reports.id, deleted));
      const usage = { input_tokens: 900, output_tokens: 80 };
      if (draft === "invalid") return { content: [], stop_reason: "end_turn", usage };
      return {
        content: [
          {
            type: "tool_use",
            name: "write_intro",
            input: { sentences: [{ text: "Ferritin has risk status.", citedKeys: ["ferritin"] }] },
          },
        ],
        stop_reason: "tool_use",
        usage,
      };
    });

    const result = await success(write());
    expect(result).toMatchObject({
      reportCount: 3,
      to: "2025-03-10",
      intro: null,
      conflicts: [
        {
          markerKey: "glucose_fasting",
          days: [
            {
              date: "2025-01-10",
              readings: expect.arrayContaining([
                expect.objectContaining({ reportId: first, value: 90, status: "optimal" }),
                expect.objectContaining({ reportId: earlier, value: 160, status: "risk" }),
              ]),
            },
          ],
        },
      ],
      measuredOnce: expect.arrayContaining([
        expect.objectContaining({ markerKey: "ldl_cholesterol", value: 190, status: "risk" }),
      ]),
    });
    for (const omitted of [deleted, "2026-03-01", "Ferritin", "ferritin", '"value":987']) {
      expect(JSON.stringify(result)).not.toContain(omitted);
    }
    expect(await findIntro(profileId)).toBeNull();
    expect(await success(read())).toEqual(result);
    expect(await success(write())).toEqual(result);
    expect(create).toHaveBeenCalledOnce();
    expect(await db.$count(jobs, eq(jobs.userId, userId))).toBe(1);
  },
);

test("a text conflict appearing during a paid draft keeps its prompt and hash", async () => {
  const userId = account();
  const { profileId, first, last, read, write } = await visits(userId);
  const marker = { rawName: "HBsAg", markerKey: "hbsag" };
  await db.insert(reportMarkers).values({ ...marker, reportId: first, value: 2 });
  const base = await success(read());
  const hash = await currentYearReviewIntroHash(userId, profileId);
  expect(hash).toEqual(expect.any(String));

  const draft = create.getMockImplementation()!;
  create.mockImplementationOnce(async () => {
    await db.insert(reportMarkers).values([
      { ...marker, reportId: last, valueText: "Negative", status: "optimal" },
      { ...marker, reportId: last, valueText: "Positive", status: "risk" },
    ]);
    return draft();
  });

  const result = await success(write());
  expect(result).toEqual({
    ...(base as object),
    conflicts: [
      {
        markerKey: "hbsag",
        name: "Hepatitis B surface antigen",
        days: [
          {
            date: "2025-03-10",
            readings: [],
            textReadings: [
              { reportId: last, valueText: "Negative", status: "optimal", labName: "Moon Labs" },
              { reportId: last, valueText: "Positive", status: "risk", labName: "Moon Labs" },
            ],
          },
        ],
      },
    ],
  });
  expect(create.mock.calls[0]?.[0].messages[0].content[0].text).toBe(
    [
      "Review window: 2025-01-10 to 2025-03-10. Reports: 2. Labs: 1.",
      "Score: 80 at the start, 86 at the end.",
      "",
      "Review key list. Cite only these keys.",
      "Markers that moved or got worse (key | name | first value | last value | change):",
      "Markers that kept risk status (key | name | earlier value | last value | change):",
      "Markers measured once, with no trend (key | name | value):",
      "hbsag | Hepatitis B surface antigen | 2 (no status)",
    ].join("\n"),
  );
  expect(await currentYearReviewIntroHash(userId, profileId)).toBe(hash);
  expect(await findIntro(profileId)).toEqual({ hash, sentences: paid });
  expect(await success(read())).toEqual(result);
  expect(await success(write())).toEqual(result);
  expect(create).toHaveBeenCalledOnce();
});
