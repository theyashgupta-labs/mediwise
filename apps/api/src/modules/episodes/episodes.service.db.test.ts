import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { lockUserCredits } from "../../db/deleted-accounts.js";
import { denseHistoryReports, insertDenseHistory } from "../../db/dense-history.js";
import { episodes, profiles, reports, userKeys } from "../../db/schema.js";
import { cipherFor, forgetUserKey } from "../../db/user-keys.js";
import { getSpendSummary, stepCostCents, userCostCentsLastDay } from "../spend/index.js";
import { createEpisodeSchema, reportEpisodeSchema } from "./episodes.schemas.js";
import {
  createEpisode,
  currentEpisodeSummaryHash,
  deleteEpisode,
  getEpisode,
  listEpisodes,
  setReportEpisode,
  updateEpisode,
} from "./episodes.service.js";

const create = vi.hoisted(() => vi.fn());
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create } },
}));

beforeEach(() => {
  create.mockReset();
});

test("an episode flags an unread page even when it uses the fallback summary", async () => {
  const userId = randomUUID();
  const history = denseHistoryReports("2026-10-13").slice(0, 1);
  history[0]!.verdict = "We could not check 1 page.";
  const { profileId, reportIds } = await insertDenseHistory(userId, history);
  const { id } = await createEpisode(userId, profileId, { name: "Autumn visit", reportIds });
  const cap = env.CLAUDE_MONTHLY_CAP_CENTS;
  onTestFinished(() => {
    env.CLAUDE_MONTHLY_CAP_CENTS = cap;
  });
  env.CLAUDE_MONTHLY_CAP_CENTS = 0;
  expect(await getEpisode(userId, id)).toMatchObject({ unchecked: true });
});

test("an episode skips generation at the cap and still returns cached prose", async () => {
  const userId = randomUUID();
  const history = denseHistoryReports("2026-10-13").slice(0, 1);
  const { profileId, reportIds } = await insertDenseHistory(userId, history);
  const { id } = await createEpisode(userId, profileId, { name: "Autumn visit", reportIds });
  const prose = "This episode covers one visit.";
  const input = { sentences: [{ text: prose, citedKeys: [] }] };
  create.mockResolvedValue({
    content: [{ type: "tool_use", name: "write_summary", input }],
    stop_reason: "tool_use",
    usage: { input_tokens: 1200, output_tokens: 90 },
  });
  const before = await getSpendSummary();
  onTestFinished(() => {
    env.CLAUDE_MONTHLY_CAP_CENTS = before.capCents;
  });

  env.CLAUDE_MONTHLY_CAP_CENTS = 0;
  const paused = await getEpisode(userId, id);
  expect(create).not.toHaveBeenCalled();
  expect(paused).not.toHaveProperty("unchecked");
  expect(paused).not.toHaveProperty("uncheckedCause");
  expect(paused.summary[0]).toBe("This episode has 1 report from one day.");
  const [stored] = await db.select().from(episodes).where(eq(episodes.id, id));
  expect(stored!.summary).toBeNull();

  env.CLAUDE_MONTHLY_CAP_CENTS = before.costCents + 100;
  expect((await getEpisode(userId, id)).summary).toEqual([prose]);
  expect(create).toHaveBeenCalledOnce();

  env.CLAUDE_MONTHLY_CAP_CENTS = 0;
  expect((await getEpisode(userId, id)).summary).toEqual([prose]);
  expect(create).toHaveBeenCalledOnce();

  const range = "Lab ranges that we could not read: 1.";
  const page = "We could not check 1 page.";
  for (const [verdict, cause] of [
    [page, undefined],
    [range, "range"],
    [`${range} ${page}`, "both"],
  ] as const) {
    await db.update(reports).set({ verdict }).where(eq(reports.id, reportIds[0]!));
    const result = await getEpisode(userId, id);
    expect(result.unchecked).toBe(true);
    if (cause) expect(result.uncheckedCause).toBe(cause);
    else expect(result).not.toHaveProperty("uncheckedCause");
    expect(result.summary).toEqual(paused.summary);
    expect(await currentEpisodeSummaryHash(userId, id)).toBeNull();
  }
  expect(create).toHaveBeenCalledOnce();
});

test("creating an episode with upper-case report ids includes each report only once", async () => {
  const userId = randomUUID();
  const history = denseHistoryReports("2026-10-13").slice(0, 2);
  const { profileId, reportIds } = await insertDenseHistory(userId, history);
  const input = createEpisodeSchema.parse({
    name: "Autumn visit",
    reportIds: [...reportIds.map((id) => id.toUpperCase()), reportIds[0]!],
  });
  const { id } = await createEpisode(userId, profileId, input);

  const result = await listEpisodes(userId, profileId);
  expect(result.episodes).toMatchObject([{ id }]);
  expect(result.episodes[0]!.reportIds.toSorted()).toEqual(reportIds.toSorted());
});

test.each(["date changes", "oldest report is deleted", "only report is deleted"])(
  "creating an episode while the %s",
  async (change) => {
    const userId = randomUUID();
    const profileId = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const earliestDate = "2025-05-01";
    const survivingDate = "2025-05-05";
    const onlyReport = change === "only report is deleted";
    const reportIds = onlyReport ? [first] : [first, second];
    const cipher = await cipherFor(userId);
    onTestFinished(async () => {
      await db.delete(profiles).where(eq(profiles.id, profileId));
      await db.delete(userKeys).where(eq(userKeys.userId, userId));
      forgetUserKey(userId);
    });
    await db.insert(profiles).values({
      id: profileId,
      ownerUserId: userId,
      name: cipher.encrypt("Test"),
      relation: "self",
      ancestry: "unknown",
    });
    await db.insert(reports).values(
      reportIds.map((id) => ({
        id,
        profileId,
        collectedAt: id === first ? earliestDate : survivingDate,
        sourceKind: "pdf" as const,
        status: "done" as const,
      })),
    );
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;

    try {
      await db.transaction(async (tx) => {
        await lockUserCredits(tx, userId);
        const creation = createEpisode(userId, profileId, { name: "May", reportIds });
        pending = Promise.allSettled([creation]);
        await vi.waitFor(
          async () => {
            const waiting = await tx.execute(sql`
              select 1 from pg_locks
              where locktype = 'advisory' and not granted
                and pg_backend_pid() = any(pg_blocking_pids(pid))
            `);
            expect(waiting.length, "Creation did not wait for the owner lock").not.toBe(0);
          },
          { interval: 10, timeout: 2000 },
        );
        if (change === "date changes") {
          await tx.update(reports).set({ collectedAt: "2025-05-09" }).where(eq(reports.id, first));
        } else {
          await tx.delete(reports).where(eq(reports.id, first));
        }
      });
    } finally {
      await pending;
    }

    const result = await listEpisodes(userId, profileId);
    if (onlyReport) {
      expect(await pending).toMatchObject([
        { status: "rejected", reason: { status: 404, message: "We could not find this report" } },
      ]);
      expect(result.episodes).toEqual([]);
    } else {
      expect(await pending).toMatchObject([{ status: "fulfilled" }]);
      expect(result.episodes).toMatchObject([{ startedOn: survivingDate }]);
      expect(result.episodes[0]!.reportIds.toSorted()).toEqual(
        (change === "date changes" ? reportIds : [second]).toSorted(),
      );
    }
  },
);

test("an upper-case id for the current episode preserves its id and earlier start date", async () => {
  const userId = randomUUID();
  const history = denseHistoryReports("2026-10-13").slice(0, 1);
  const { profileId, reportIds } = await insertDenseHistory(userId, history);
  const startedOn = "2020-01-01";
  const { id } = await createEpisode(userId, profileId, { name: "Autumn visit", reportIds });
  await db.update(episodes).set({ startedOn }).where(eq(episodes.id, id));
  const { episodeId } = reportEpisodeSchema.parse({ episodeId: id.toUpperCase() });
  const result = await setReportEpisode(userId, reportIds[0]!, episodeId);

  const stored = await listEpisodes(userId, profileId);
  expect({ result, episodes: stored.episodes }).toMatchObject({
    result: { episodeId: id },
    episodes: [{ id, startedOn }],
  });
});

test("an empty patch returns the episode ID and leaves the stored episode unchanged", async () => {
  const userId = randomUUID();
  const profileId = randomUUID();
  const cipher = await cipherFor(userId);
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: cipher.encrypt("Asha"),
    relation: "self",
    ancestry: "unknown",
  });
  const id = randomUUID();
  await db.insert(episodes).values({
    id,
    profileId,
    name: cipher.encrypt("Fever in May"),
    note: cipher.encrypt("Started after travel"),
    startedOn: "2025-05-01",
  });
  const readEpisode = () => db.select().from(episodes).where(eq(episodes.id, id));
  const before = await readEpisode();

  await expect(updateEpisode(userId, id, {})).resolves.toEqual({ id });
  expect(await readEpisode()).toEqual(before);
});

test("five failed episode summaries pause new calls for only that user for an hour", async () => {
  const history = denseHistoryReports("2026-10-13").slice(0, 1);
  async function reader() {
    const userId = randomUUID();
    const { profileId, reportIds } = await insertDenseHistory(userId, history);
    const { id } = await createEpisode(userId, profileId, { name: "Autumn visit", reportIds });
    return () => getEpisode(userId, id);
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
  expect((await read()).summary[0]).toBe("This episode has 1 report from one day.");
  expect(create).toHaveBeenCalledTimes(5);
  await other();
  expect(create).toHaveBeenCalledTimes(6);
  clock.mockReturnValue(start + hour);
  await read();
  expect(create).toHaveBeenCalledTimes(7);
});

test("The user's spend over the last day includes both rejected episode drafts.", async () => {
  const userId = randomUUID();
  const history = denseHistoryReports("2026-10-13");
  const { profileId, reportIds } = await insertDenseHistory(userId, history);
  const { id } = await createEpisode(userId, profileId, { name: "Autumn visits", reportIds });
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
  await getEpisode(userId, id);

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

test.each(["detach", "transfer", "create", "delete"])(
  "only the episode left and its profile lose text on %s",
  async (change) => {
    const userId = randomUUID();
    const history = denseHistoryReports("2026-10-13").slice(0, 3);
    const { profileId, reportIds } = await insertDenseHistory(userId, history);
    const [first, second, third] = reportIds;
    const make = (id: string) => createEpisode(userId, profileId, { name: "May", reportIds: [id] });
    const source = await make(first!);
    const other = await make(second!);
    const kept = await make(third!);
    const text = (await cipherFor(userId)).encryptJson({ hash: "h", sentences: ["One visit."] });
    await db.update(episodes).set({ summary: text }).where(eq(episodes.profileId, profileId));
    await db.update(profiles).set({ yearReviewIntro: text }).where(eq(profiles.id, profileId));
    const intro = async () =>
      (await db.select().from(profiles).where(eq(profiles.id, profileId)))[0]!.yearReviewIntro;
    const summary = async (id: string) =>
      (await db.select().from(episodes).where(eq(episodes.id, id)))[0]?.summary;

    await setReportEpisode(userId, first!, source.id);
    expect(await intro()).toBe(text);
    expect(await summary(source.id)).toBe(text);

    if (change === "create") {
      await createEpisode(userId, profileId, { name: "Both", reportIds: [first!, second!] });
    } else if (change === "delete") {
      await deleteEpisode(userId, source.id);
    } else {
      await setReportEpisode(userId, first!, change === "transfer" ? other.id : null);
    }
    expect(await intro()).toBeNull();
    expect(await summary(source.id)).toBe(change === "delete" ? undefined : null);
    expect(await summary(other.id)).toBe(change === "create" ? null : text);
    expect(await summary(kept.id)).toBe(text);
  },
);
