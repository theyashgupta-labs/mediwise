import { eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { expect, onTestFinished, test, vi } from "vitest";
import { setReportEpisode } from "../modules/episodes/episodes.service.js";
import { saveReportResult } from "../modules/reports/reports.repo.js";
import { deleteDraftsCreatedBefore, deleteReportById } from "../modules/reports/reports.service.js";
import { deleteEmptyFailures } from "../modules/retention/retention.repo.js";
import { db } from "./client.js";
import { lockUserCredits } from "./deleted-accounts.js";
import { episodes, profiles, reports, userKeys } from "./schema.js";
import { cipherFor, type Cipher, forgetUserKey } from "./user-keys.js";

const first = "2025-05-01";
const end = "2025-05-05";
const next = "2025-05-09";
const last = "2025-05-15";
const uploadDate = "1900-01-01";
const createdAt = new Date(`${uploadDate}T12:00:00Z`);
const cutoff = new Date("1900-01-02T00:00:00Z");

async function ownedProfile() {
  const userId = randomUUID();
  const profileId = randomUUID();
  await db.insert(profiles).values({
    id: profileId,
    ownerUserId: userId,
    name: "Test",
    relation: "self",
    ancestry: "unknown",
  });
  onTestFinished(async () => {
    await db.delete(profiles).where(eq(profiles.id, profileId));
    await db.delete(userKeys).where(eq(userKeys.userId, userId));
    forgetUserKey(userId);
  });
  return { userId, profileId };
}

async function episodeWithReports(
  profileId: string,
  members: Pick<typeof reports.$inferInsert, "collectedAt" | "status">[],
  endedOn: string | null = null,
  startedOn = first,
  cipher?: Cipher,
) {
  const episodeId = randomUUID();
  const summary = "Cached summary";
  await db.insert(episodes).values({
    id: episodeId,
    profileId,
    name: cipher?.encrypt("May tests") ?? "May tests",
    startedOn,
    endedOn,
    summary: cipher?.encryptJson({ hash: "cached", sentences: [summary] }) ?? summary,
  });
  const rows = members.map(({ collectedAt, status = "done" }) => ({
    id: randomUUID(),
    profileId,
    episodeId,
    sourceKind: "pdf" as const,
    collectedAt,
    status,
    createdAt,
  }));
  await db.insert(reports).values(rows);
  return { episodeId, reportIds: rows.map(({ id }) => id) };
}

async function episodeState(id: string) {
  const [row] = await db
    .select({ startedOn: episodes.startedOn, endedOn: episodes.endedOn, summary: episodes.summary })
    .from(episodes)
    .where(eq(episodes.id, id));
  return row;
}

test.each([
  { removed: "the earliest", dates: [first, last, next], endedOn: null, start: next },
  { removed: "a later", dates: [next, first], endedOn: null, start: first },
  { removed: "the only", dates: [first], endedOn: null, start: first },
  { removed: "an ended episode's first", dates: [first, next], endedOn: end, start: end },
])("deleting $removed report updates only its episode", async ({ dates, endedOn, start }) => {
  const { userId, profileId } = await ownedProfile();
  const { episodeId, reportIds } = await episodeWithReports(
    profileId,
    dates.map((collectedAt) => ({ collectedAt })),
    endedOn,
  );
  const other = await episodeWithReports(profileId, [{ collectedAt: next }]);

  expect(await deleteReportById(userId, reportIds[0]!)).toEqual({ deletedCount: 1 });

  expect(await episodeState(episodeId)).toEqual({ startedOn: start, endedOn, summary: null });
  expect(await episodeState(other.episodeId)).toEqual({
    startedOn: first,
    endedOn: null,
    summary: "Cached summary",
  });
});

test("bulk deletion of old drafts preserves their episodes' starts and summaries", async () => {
  const { userId, profileId } = await ownedProfile();
  const members = [{ collectedAt: first, status: "draft" as const }, { collectedAt: next }];
  const one = await episodeWithReports(profileId, members);
  const two = await episodeWithReports(profileId, members);

  expect(await deleteDraftsCreatedBefore(userId, cutoff)).toEqual({ deletedCount: 2 });

  for (const { episodeId } of [one, two]) {
    expect(await episodeState(episodeId)).toMatchObject({
      startedOn: first,
      summary: "Cached summary",
    });
  }
});

test("retention advances each episode start after its earliest failed report expires", async () => {
  const { profileId } = await ownedProfile();
  const failed = { collectedAt: first, status: "failed" as const };
  const one = await episodeWithReports(profileId, [failed, { collectedAt: next }]);
  const two = await episodeWithReports(profileId, [failed, { collectedAt: last }]);

  await deleteEmptyFailures(cutoff);

  const removed = [one.reportIds[0]!, two.reportIds[0]!];
  expect(await db.$count(reports, inArray(reports.id, removed))).toBe(0);
  expect(await episodeState(one.episodeId)).toMatchObject({ startedOn: next, summary: null });
  expect(await episodeState(two.episodeId)).toMatchObject({ startedOn: last, summary: null });
});

test.each([
  { scenario: "a later date", oldDate: first, collectedAt: last, endedOn: null, start: next },
  { scenario: "an earlier date", oldDate: next, collectedAt: first, endedOn: null, start: first },
  { scenario: "no date", oldDate: first, collectedAt: null, endedOn: null, start: uploadDate },
  { scenario: "a date after the end", oldDate: first, collectedAt: last, endedOn: end, start: end },
])("saving a read with $scenario updates its episode start", async (row) => {
  const { profileId } = await ownedProfile();
  const { oldDate, collectedAt, endedOn, start } = row;
  const members = [{ collectedAt: oldDate }, { collectedAt: next }];
  const { episodeId, reportIds } = await episodeWithReports(profileId, members, endedOn, oldDate);
  const other = await episodeWithReports(profileId, [{ collectedAt: last }]);
  const otherBefore = await episodeState(other.episodeId);

  expect(await saveReportResult(reportIds[0]!, { collectedAt }, [], [], [])).toBe(true);

  expect(await episodeState(episodeId)).toEqual({ startedOn: start, endedOn, summary: null });
  expect(await episodeState(other.episodeId), "unrelated episode control").toEqual(otherBefore);
});

test("control: saving an ungrouped report leaves the profile's episode intact", async () => {
  const { profileId } = await ownedProfile();
  const { episodeId } = await episodeWithReports(profileId, [{ collectedAt: next }]);
  const id = randomUUID();
  await db.insert(reports).values({ id, profileId, sourceKind: "pdf", status: "done" });
  const before = await episodeState(episodeId);

  expect(await saveReportResult(id, { collectedAt: first }, [], [], [])).toBe(true);

  expect(await episodeState(episodeId)).toEqual(before);
});

test.each(["stale", "skipped"] as const)(
  "control: a %s save leaves its episode intact",
  async (outcome) => {
    const { profileId } = await ownedProfile();
    const { episodeId, reportIds } = await episodeWithReports(profileId, [{ collectedAt: first }]);
    const before = await episodeState(episodeId);
    const saved = await saveReportResult(
      reportIds[0]!,
      { collectedAt: last },
      [],
      [],
      [],
      [],
      [],
      [],
      () => outcome === "skipped",
      undefined,
      undefined,
      outcome === "stale" ? [randomUUID()] : [],
    );

    expect(saved).toBe(outcome);
    expect(await episodeState(episodeId)).toEqual(before);
    const [report] = await db.select().from(reports).where(eq(reports.id, reportIds[0]!));
    expect(report?.collectedAt).toBe(first);
  },
);

test.each([
  {
    rule: "a move uses the new collection date when it changes while the move waits",
    newDate: end,
    start: end,
  },
  {
    rule: "a move leaves the destination intact when the report is deleted while the move waits",
    newDate: null,
    start: next,
  },
])("$rule", async ({ newDate, start }) => {
  const { userId, profileId } = await ownedProfile();
  const cipher = await cipherFor(userId);
  const source = await episodeWithReports(profileId, [{ collectedAt: first }]);
  const target = await episodeWithReports(profileId, [{ collectedAt: next }], null, next, cipher);
  const reportId = source.reportIds[0]!;
  const before = await episodeState(target.episodeId);
  let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;

  try {
    await db.transaction(async (tx) => {
      await lockUserCredits(tx, userId);
      pending = Promise.allSettled([setReportEpisode(userId, reportId, target.episodeId)]);
      await vi.waitFor(
        async () => {
          const waiting = await tx.execute(sql`
            select 1 from pg_locks
            where locktype = 'advisory' and not granted
              and pg_backend_pid() = any(pg_blocking_pids(pid))
          `);
          expect(waiting.length, "Move did not wait for the owner's advisory lock").not.toBe(0);
        },
        { interval: 10, timeout: 2000 },
      );
      if (newDate === null) {
        await tx.delete(reports).where(eq(reports.id, reportId));
      } else {
        await tx.update(reports).set({ collectedAt: newDate }).where(eq(reports.id, reportId));
      }
    });
  } finally {
    await pending;
  }

  expect(await pending).toEqual([{ status: "fulfilled", value: { episodeId: target.episodeId } }]);
  const [moved] = await db.select().from(reports).where(eq(reports.id, reportId));
  if (newDate === null) {
    expect(moved).toBeUndefined();
  } else {
    expect(moved).toMatchObject({ collectedAt: newDate, episodeId: target.episodeId });
  }
  expect(await episodeState(target.episodeId)).toEqual({ ...before, startedOn: start });
});

test.each([
  { scenario: "a later destination start", targetStart: next, start: end },
  { scenario: "an earlier destination start without a report", targetStart: first, start: first },
])("control: a normal move with $scenario", async ({ targetStart, start }) => {
  const { userId, profileId } = await ownedProfile();
  const cipher = await cipherFor(userId);
  const source = await episodeWithReports(profileId, [{ collectedAt: end }], end, end);
  const target = await episodeWithReports(
    profileId,
    [{ collectedAt: next }],
    last,
    targetStart,
    cipher,
  );
  const reportId = source.reportIds[0]!;

  await setReportEpisode(userId, reportId, target.episodeId);

  const [moved] = await db.select().from(reports).where(eq(reports.id, reportId));
  expect(moved?.episodeId).toBe(target.episodeId);
  expect(await episodeState(source.episodeId)).toEqual({
    startedOn: end,
    endedOn: end,
    summary: null,
  });
  expect(await episodeState(target.episodeId)).toMatchObject({ startedOn: start, endedOn: last });
});
