import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { db } from "../../db/client.js";
import { episodes, profiles, reportMarkers, reports } from "../../db/schema.js";
import { cipherFor } from "../../db/user-keys.js";
import {
  findOwnedEpisode,
  insertEpisode,
  listEpisodeReports,
  listEpisodes,
  saveSummary,
  updateEpisode,
} from "./episodes.repo.js";

async function ownedProfile() {
  const userId = randomUUID();
  const [profile] = await db
    .insert(profiles)
    .values({
      ownerUserId: userId,
      name: (await cipherFor(userId)).encrypt("Asha"),
      relation: "self",
      ancestry: "unknown",
    })
    .returning({ id: profiles.id });
  return { userId, profileId: profile!.id };
}

async function seedReports(profileId: string, ...dates: string[]) {
  const rows = dates.map((collectedAt) => ({
    id: randomUUID(),
    profileId,
    collectedAt,
    status: "done" as const,
    sourceKind: "pdf" as const,
  }));
  await db.insert(reports).values(rows);
  return rows.map(({ id }) => id);
}

async function makeEpisode(
  profileId: string,
  name: string,
  reportIds: string[],
  note: string | null = null,
) {
  const episode = await insertEpisode({ profileId, name, note }, reportIds);
  if (!episode) throw new Error("Expected an episode for the fixture reports");
  return episode;
}

const rawEpisode = async (id: string) =>
  (await db.select().from(episodes).where(eq(episodes.id, id)))[0]!;

test("an episode's name, note and summary are stored as v1: strings and read back as written", async () => {
  const { userId, profileId } = await ownedProfile();
  const ids = await seedReports(profileId, "2025-05-01");
  const { id } = await makeEpisode(profileId, "Fever in May", ids, "Started after travel");
  await saveSummary(id, { hash: "h", sentences: ["The fever settled."] }, userId, ids);

  const raw = await rawEpisode(id);
  for (const column of [raw.name, raw.note, raw.summary]) expect(column).toMatch(/^v1:/);
  expect(JSON.stringify(raw)).not.toContain("Fever");

  expect(await findOwnedEpisode(userId, id)).toMatchObject({
    name: "Fever in May",
    note: "Started after travel",
    summary: { hash: "h", sentences: ["The fever settled."] },
  });
  expect(await listEpisodes(profileId)).toMatchObject([
    { name: "Fever in May", note: "Started after travel" },
  ]);
});

test("an episode update encrypts the fields it sets and leaves the others as they were", async () => {
  const { userId, profileId } = await ownedProfile();
  const ids = await seedReports(profileId, "2025-05-01");
  const { id } = await makeEpisode(profileId, "Fever", ids);

  await updateEpisode(id, { note: "A new note", endedOn: "2025-05-09" });

  const raw = await rawEpisode(id);
  expect(raw.note).toMatch(/^v1:/);
  expect(await findOwnedEpisode(userId, id)).toMatchObject({
    name: "Fever",
    note: "A new note",
    endedOn: "2025-05-09",
  });
});

test("moving the earliest report to a new episode advances the original episode's start date", async () => {
  const { profileId } = await ownedProfile();
  const ids = await seedReports(profileId, "2025-05-01", "2025-05-09");
  const { id: episodeId } = await makeEpisode(profileId, "May tests", ids);

  await makeEpisode(profileId, "Thyroid tests", [ids[0]!]);

  expect((await rawEpisode(episodeId)).startedOn).toBe("2025-05-09");
});

test("another owner gets no episode", async () => {
  const { profileId } = await ownedProfile();
  const ids = await seedReports(profileId, "2025-05-01");
  const { id } = await makeEpisode(profileId, "Fever", ids);

  expect(await findOwnedEpisode(randomUUID(), id)).toBeUndefined();
});

test("an episode report counts its markers like its title: a repeat print once, calculated rows and unread names", async () => {
  const { profileId } = await ownedProfile();
  const ids = await seedReports(profileId, "2025-05-01");
  const { id: episodeId } = await makeEpisode(profileId, "Thyroid tests", ids);
  const row = (markerKey: string | null, derived = false) => ({
    reportId: ids[0]!,
    markerKey,
    rawName: markerKey ?? "Unread test",
    value: 1,
    derived,
  });
  await db
    .insert(reportMarkers)
    .values([
      row("tsh"),
      row("tsh"),
      row("tsh"),
      row("ldl"),
      row(null),
      row("ldl_hdl_ratio", true),
    ]);

  expect(await listEpisodeReports(episodeId)).toMatchObject([{ id: ids[0]!, markerCount: 4 }]);
});

test.each(["move", "delete"])("a late summary cannot undo a report %s", async (change) => {
  const { userId, profileId } = await ownedProfile();
  const ids = await seedReports(profileId, "2025-05-01", "2025-05-09");
  const { id } = await makeEpisode(profileId, "May", ids);
  if (change === "move") await makeEpisode(profileId, "May", [ids[0]!]);
  else await db.delete(reports).where(eq(reports.id, ids[0]!));

  await saveSummary(id, { hash: "old", sentences: ["Two reports."] }, userId, ids);
  expect((await rawEpisode(id)).summary).toBeNull();
});
