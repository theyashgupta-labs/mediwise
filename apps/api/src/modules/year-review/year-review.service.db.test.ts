import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { expect, onTestFinished, test, vi } from "vitest";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { denseHistoryReports, insertDenseHistory } from "../../db/dense-history.js";
import { profiles, reportFiles, reports, studies, studyMeasurements } from "../../db/schema.js";
import type { AuthEnv } from "../../middleware/auth.js";
import { meRoutes } from "../me/index.js";
import { getSpendSummary, stepCostCents, userCostCentsLastDay } from "../spend/index.js";
import { listSeries } from "../trends/index.js";
import { findIntro, saveIntro } from "./year-review.repo.js";
import {
  buildYearReview,
  currentYearReviewIntroHash,
  getYearReview,
  writeYearReviewIntro,
} from "./year-review.service.js";

const create = vi.hoisted(() => vi.fn());
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create } },
}));

test("audit row 20: the year in review score compares the two full panels, not the last glucose-only report", async () => {
  const userId = randomUUID();
  const { profileId } = await insertDenseHistory(userId, denseHistoryReports("2026-10-13"));
  const { reports, series } = await listSeries(userId, profileId);

  expect(buildYearReview(reports, series)).toMatchObject({
    from: "2026-08-04",
    to: "2026-10-13",
    reportCount: 12,
    labCount: 3,
    score: { from: 81, to: 86 },
  });
});

test("five failed year review intros pause new calls for only that user for an hour", async () => {
  const history = denseHistoryReports("2026-10-13");
  async function reader() {
    const userId = randomUUID();
    const { profileId } = await insertDenseHistory(userId, history);
    return () => writeYearReviewIntro(userId, profileId);
  }
  const read = await reader();
  const other = await reader();
  const cap = env.CLAUDE_MONTHLY_CAP_CENTS;
  const hour = 3_600_000;
  const start = Date.now() - 2 * hour;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  onTestFinished(() => {
    clock.mockRestore();
    env.CLAUDE_MONTHLY_CAP_CENTS = cap;
    create.mockReset();
  });
  env.CLAUDE_MONTHLY_CAP_CENTS = Number.MAX_SAFE_INTEGER;
  create.mockReset().mockRejectedValue(new TypeError("Offline"));

  for (let i = 0; i < 5; i++) await read();
  expect(create).toHaveBeenCalledTimes(5);
  expect((await read()).intro?.[0]).toBe("This review covers 12 reports from 3 labs.");
  expect(create).toHaveBeenCalledTimes(5);
  await other();
  expect(create).toHaveBeenCalledTimes(6);
  clock.mockReturnValue(start + hour);
  await read();
  expect(create).toHaveBeenCalledTimes(7);
});

test("The user's spend over the last day includes both rejected intro drafts.", async () => {
  const userId = randomUUID();
  const { profileId } = await insertDenseHistory(userId, denseHistoryReports("2026-10-13"));
  const summary = await getSpendSummary();
  env.CLAUDE_MONTHLY_CAP_CENTS = summary.costCents + 100;
  onTestFinished(() => {
    env.CLAUDE_MONTHLY_CAP_CENTS = summary.capCents;
  });
  create.mockResolvedValue({
    stop_reason: "end_turn",
    content: [],
    usage: { input_tokens: 10_000, output_tokens: 0 },
  });

  const before = await userCostCentsLastDay(userId);
  await writeYearReviewIntro(userId, profileId);

  expect(create).toHaveBeenCalledTimes(2);
  const cost = stepCostCents({
    model: env.ANTHROPIC_NARRATIVE_MODEL,
    inputTokens: 20_000,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
  });
  const after = await userCostCentsLastDay(userId);
  expect(after - before).toBeCloseTo(cost, 6);
});

test("a late intro cannot restore text after an input report is deleted", async () => {
  const userId = randomUUID();
  const history = denseHistoryReports("2026-10-13").slice(0, 2);
  const { profileId, reportIds } = await insertDenseHistory(userId, history);
  const intro = { hash: "old", sentences: ["Two visits."] };
  await saveIntro(profileId, intro, userId, reportIds);
  expect(await findIntro(profileId)).toEqual(intro);
  await db.delete(reports).where(eq(reports.id, reportIds[0]!));
  await db.update(profiles).set({ yearReviewIntro: null }).where(eq(profiles.id, profileId));

  await saveIntro(profileId, intro, userId, reportIds);
  expect(await findIntro(profileId)).toBeNull();
});

test.each([null, "2026-08-05"])("an ECG conflict on %s preserves the export", async (day) => {
  const userId = randomUUID();
  const history = denseHistoryReports("2026-10-13").slice(0, 2);
  const { profileId, reportIds } = await insertDenseHistory(userId, history);
  const files = reportIds.map((reportId) => ({
    id: randomUUID(),
    reportId,
    storagePath: `${userId}/${reportId}/ecg.pdf`,
    mime: "application/pdf",
    size: 1000,
  }));
  const scans = [files[0]!, files[0]!, files[1]!].map(({ id, reportId }, pageIndex) => ({
    id: randomUUID(),
    reportId,
    reportFileId: id,
    kind: "ecg" as const,
    pageIndex,
    performedAt: pageIndex < 2 ? day : null,
  }));
  await db.insert(reportFiles).values(files);
  await db.insert(studies).values(scans);
  const marker = { key: "heart_rate", unit: "bpm" };
  await db.insert(studyMeasurements).values([
    { ...marker, studyId: scans[0]!.id, value: 72, status: "optimal" },
    { ...marker, studyId: scans[2]!.id, value: 105, status: "watch" },
  ]);
  const hash = await currentYearReviewIntroHash(userId, profileId);
  expect(hash).not.toBeNull();
  const sentences = ["Two visits included ECGs."];
  const app = new Hono<AuthEnv>()
    .use(async (c, next) => {
      c.set("userId", userId);
      await next();
    })
    .route("/me", meRoutes);
  async function exportedProfiles() {
    const result = await app.request("/me/export");
    expect(result.status).toBe(200);
    const body = (await result.json()) as { profiles: unknown[] };
    return body.profiles;
  }
  const uncachedExport = await exportedProfiles();
  expect(uncachedExport).toMatchObject([{ id: profileId, yearReviewIntro: null }]);
  await saveIntro(profileId, { hash: hash!, sentences }, userId, reportIds);
  const beforeExport = await exportedProfiles();
  expect(beforeExport).toMatchObject([{ id: profileId, yearReviewIntro: { hash, sentences } }]);
  const baseSeries = await listSeries(userId, profileId);
  const before = await getYearReview(userId, profileId);
  expect(before.intro).toEqual(sentences);
  expect(before.moved).toContainEqual(
    expect.objectContaining({
      markerKey: "heart_rate",
      from: expect.objectContaining({ value: 72, status: "optimal" }),
      to: expect.objectContaining({ value: 105, status: "watch" }),
    }),
  );

  await db
    .insert(studyMeasurements)
    .values({ ...marker, studyId: scans[1]!.id, value: 150, status: "risk" });
  expect(await listSeries(userId, profileId)).toEqual(baseSeries);
  const { conflicts, ...legacy } = await getYearReview(userId, profileId);
  expect(legacy).toEqual({ ...before, intro: null });
  expect(conflicts).toMatchObject([
    {
      markerKey: "heart_rate",
      days: [
        {
          date: history[0]!.collectedAt,
          readings: expect.arrayContaining([
            expect.objectContaining({ reportId: reportIds[0], value: 72, status: "optimal" }),
            expect.objectContaining({ reportId: reportIds[0], value: 150, status: "risk" }),
          ]),
        },
      ],
    },
  ]);
  expect(await exportedProfiles()).toEqual(beforeExport);
  expect(await currentYearReviewIntroHash(userId, profileId)).toBe(hash);
  expect(await findIntro(profileId)).toEqual({ hash, sentences });
  await db.update(profiles).set({ yearReviewIntro: null }).where(eq(profiles.id, profileId));
  expect(await exportedProfiles()).toEqual(uncachedExport);
  expect((await getYearReview(userId, profileId)).intro).toBeNull();
});
