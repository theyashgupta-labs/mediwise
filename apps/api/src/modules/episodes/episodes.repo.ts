import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { lockActiveAccount, type Tx } from "../../db/deleted-accounts.js";
import {
  remainingEpisodeStart,
  reportColumns,
  reportPageFiles,
  visitDate,
} from "../../db/fragments.js";
import { type CachedSentences, episodes, profiles, reports } from "../../db/schema.js";
import { type Cipher, cipherFor, cipherForEpisode, cipherForProfile } from "../../db/user-keys.js";

const openEpisode =
  (cipher: Cipher) =>
  <T extends { name: string; note: string | null }>(row: T) => ({
    ...row,
    name: cipher.decrypt(row.name),
    note: cipher.decrypt(row.note),
  });

const episodeColumns = {
  id: episodes.id,
  profileId: episodes.profileId,
  name: episodes.name,
  startedOn: episodes.startedOn,
  endedOn: episodes.endedOn,
  note: episodes.note,
};

export async function listEpisodes(profileId: string) {
  const query = db
    .select({
      id: episodes.id,
      name: episodes.name,
      startedOn: episodes.startedOn,
      endedOn: episodes.endedOn,
      note: episodes.note,
      reportIds: sql<
        string[]
      >`coalesce(array_agg(${reports.id}) filter (where ${reports.id} is not null), '{}')`,
    })
    .from(episodes)
    .leftJoin(reports, eq(reports.episodeId, episodes.id))
    .where(eq(episodes.profileId, profileId))
    .groupBy(episodes.id)
    .orderBy(desc(episodes.startedOn), desc(episodes.createdAt));
  const [rows, cipher] = await Promise.all([query, cipherForProfile(profileId)]);
  return cipher ? rows.map(openEpisode(cipher)) : [];
}

export async function listFreeReports(profileId: string) {
  return db
    .select({ id: reports.id, date: visitDate })
    .from(reports)
    .where(
      and(eq(reports.profileId, profileId), eq(reports.status, "done"), isNull(reports.episodeId)),
    )
    .orderBy(visitDate, reports.id);
}

export async function findDismissedOn(profileId: string) {
  const [row] = await db
    .select({ dismissedOn: profiles.episodeProposalDismissedOn })
    .from(profiles)
    .where(eq(profiles.id, profileId));
  return row?.dismissedOn ?? null;
}

export async function saveDismissedOn(profileId: string, date: string) {
  await db
    .update(profiles)
    .set({ episodeProposalDismissedOn: date })
    .where(eq(profiles.id, profileId));
}

export async function listOwnedReports(ownerUserId: string, ids: string[]) {
  return db
    .select({
      id: reports.id,
      profileId: reports.profileId,
      status: reports.status,
    })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(and(inArray(reports.id, ids), eq(profiles.ownerUserId, ownerUserId)));
}

async function leaveEpisode(tx: Tx, episodeId: string) {
  const [left] = await tx
    .update(episodes)
    .set({ summary: null, startedOn: remainingEpisodeStart })
    .where(eq(episodes.id, episodeId))
    .returning({ profileId: episodes.profileId });
  if (!left) return;
  await tx.update(profiles).set({ yearReviewIntro: null }).where(eq(profiles.id, left.profileId));
}

export async function insertEpisode(
  row: { profileId: string; name: string; note: string | null },
  reportIds: string[],
) {
  const [profile] = await db
    .select({ owner: profiles.ownerUserId })
    .from(profiles)
    .where(eq(profiles.id, row.profileId));
  if (!profile) throw new Error("insert into episodes found no profile");
  const cipher = await cipherFor(profile.owner);
  const values = { ...row, name: cipher.encrypt(row.name), note: cipher.encrypt(row.note) };
  return db.transaction(async (tx) => {
    await lockActiveAccount(tx, profile.owner);
    const selected = and(inArray(reports.id, reportIds), eq(reports.profileId, row.profileId));
    const [stored] = await tx
      .select({ startedOn: sql<string | null>`min(${visitDate}::date)::text` })
      .from(reports)
      .where(selected);
    const startedOn = stored?.startedOn;
    if (!startedOn) return null;
    const [episode] = await tx
      .insert(episodes)
      .values({ ...values, startedOn })
      .returning({ id: episodes.id });
    if (!episode) throw new Error("insert into episodes returned no row");
    const previous = await tx
      .selectDistinct({ episodeId: episodes.id })
      .from(reports)
      .innerJoin(episodes, eq(episodes.id, reports.episodeId))
      .where(selected);
    await tx.update(reports).set({ episodeId: episode.id }).where(selected);
    for (const { episodeId } of previous) await leaveEpisode(tx, episodeId);
    return episode;
  });
}

export async function findOwnedEpisode(ownerUserId: string, id: string) {
  const [row] = await db
    .select({ ...episodeColumns, summary: episodes.summary })
    .from(episodes)
    .innerJoin(profiles, eq(profiles.id, episodes.profileId))
    .where(and(eq(episodes.id, id), eq(profiles.ownerUserId, ownerUserId)));
  if (!row) return undefined;
  const cipher = await cipherFor(ownerUserId);
  return {
    ...openEpisode(cipher)(row),
    summary: cipher.decryptJson<CachedSentences>(row.summary),
  };
}

export async function updateEpisode(
  id: string,
  patch: { name?: string; note?: string | null; endedOn?: string | null },
) {
  const cipher = await cipherForEpisode(id);
  if (!cipher) return;
  await db
    .update(episodes)
    .set({ ...patch, name: cipher.encrypt(patch.name), note: cipher.encrypt(patch.note) })
    .where(eq(episodes.id, id));
}

export async function deleteEpisode(ownerUserId: string, id: string) {
  await db.transaction(async (tx) => {
    await lockActiveAccount(tx, ownerUserId);
    const members = tx
      .select({ profileId: reports.profileId })
      .from(reports)
      .where(eq(reports.episodeId, id));
    await tx
      .update(profiles)
      .set({ yearReviewIntro: null })
      .where(and(eq(profiles.ownerUserId, ownerUserId), inArray(profiles.id, members)));
    await tx.delete(episodes).where(eq(episodes.id, id));
  });
}

/** Lists the ids of an episode's done reports in visit order, reports of one date in upload order. */
export async function listEpisodeReports(episodeId: string) {
  const [rows, cipher] = await Promise.all([
    db
      .select({
        id: reports.id,
        title: reports.title,
        markerCount: reportColumns.markerCount,
        verdict: reports.verdict,
        pageFiles: reportPageFiles,
      })
      .from(reports)
      .where(and(eq(reports.episodeId, episodeId), eq(reports.status, "done")))
      .orderBy(visitDate, reports.createdAt),
    cipherForEpisode(episodeId),
  ]);
  return cipher ? rows.map((row) => ({ ...row, title: cipher.decrypt(row.title) })) : [];
}

/** Recompute the source start and lower the destination start with the moved report date. */
export async function setReportEpisode(
  ownerUserId: string,
  reportId: string,
  episodeId: string | null,
  leftEpisode: (previousId: string | null | undefined) => previousId is string,
) {
  await db.transaction(async (tx) => {
    await lockActiveAccount(tx, ownerUserId);
    const [before] = await tx
      .select({ episodeId: reports.episodeId })
      .from(reports)
      .where(eq(reports.id, reportId));
    const [moved] = await tx
      .update(reports)
      .set({ episodeId })
      .where(eq(reports.id, reportId))
      .returning({ date: visitDate });
    if (!moved) return;
    const left = before?.episodeId;
    if (leftEpisode(left)) await leaveEpisode(tx, left);
    if (episodeId) {
      await tx
        .update(episodes)
        .set({ startedOn: sql`least(${episodes.startedOn}, ${moved.date}::date)` })
        .where(eq(episodes.id, episodeId));
    }
  });
}

export async function saveSummary(
  id: string,
  summary: CachedSentences,
  ownerUserId: string,
  reportIds: string[],
) {
  const cipher = await cipherForEpisode(id);
  if (!cipher) return;
  await db.transaction(async (tx) => {
    await lockActiveAccount(tx, ownerUserId);
    const members = tx.$count(
      reports,
      and(eq(reports.episodeId, id), inArray(reports.id, reportIds)),
    );
    const owned = tx
      .select({ id: profiles.id })
      .from(profiles)
      .where(eq(profiles.ownerUserId, ownerUserId));
    await tx
      .update(episodes)
      .set({ summary: cipher.encryptJson(summary) })
      .where(
        and(eq(episodes.id, id), inArray(episodes.profileId, owned), eq(members, reportIds.length)),
      );
  });
}
