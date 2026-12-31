import { eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { expect, onTestFinished, test } from "vitest";
import { deleteDraftsCreatedBefore, deleteReportById } from "../modules/reports/reports.service.js";
import { deleteEmptyFailures } from "../modules/retention/retention.repo.js";
import { db } from "./client.js";
import { episodes, profiles, reports, userKeys } from "./schema.js";
import { forgetUserKey } from "./user-keys.js";

const first = "2025-05-01";
const end = "2025-05-05";
const next = "2025-05-09";
const last = "2025-05-15";
const createdAt = new Date("1900-01-01T12:00:00Z");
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
) {
  const episodeId = randomUUID();
  await db.insert(episodes).values({
    id: episodeId,
    profileId,
    name: "May tests",
    startedOn: first,
    endedOn,
    summary: "Cached summary",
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
