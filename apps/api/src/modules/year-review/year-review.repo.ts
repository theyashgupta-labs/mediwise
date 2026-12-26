import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../db/client.js";
import { lockActiveAccount } from "../../db/deleted-accounts.js";
import { type CachedSentences, profiles, reports } from "../../db/schema.js";
import { cipherForProfile } from "../../db/user-keys.js";

export async function findIntro(profileId: string) {
  const [[row], cipher] = await Promise.all([
    db.select({ intro: profiles.yearReviewIntro }).from(profiles).where(eq(profiles.id, profileId)),
    cipherForProfile(profileId),
  ]);
  return (row && cipher?.decryptJson<CachedSentences>(row.intro)) ?? null;
}

export async function saveIntro(
  profileId: string,
  intro: CachedSentences,
  ownerUserId: string,
  reportIds: string[],
) {
  const cipher = await cipherForProfile(profileId);
  if (!cipher) return;
  await db.transaction(async (tx) => {
    await lockActiveAccount(tx, ownerUserId);
    const present = tx.$count(
      reports,
      and(eq(reports.profileId, profileId), inArray(reports.id, reportIds)),
    );
    await tx
      .update(profiles)
      .set({ yearReviewIntro: cipher.encryptJson(intro) })
      .where(
        and(
          eq(profiles.id, profileId),
          eq(profiles.ownerUserId, ownerUserId),
          eq(present, reportIds.length),
        ),
      );
  });
}
