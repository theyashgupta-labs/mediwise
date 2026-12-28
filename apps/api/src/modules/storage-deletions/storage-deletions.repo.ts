import { and, eq, gt, inArray, isNull, lt, lte, notExists, sql } from "drizzle-orm";
import { untrimmedOriginalMs } from "../../config/constants.js";
import { db } from "../../db/client.js";
import type { Tx } from "../../db/deleted-accounts.js";
import { storageDeadline as deadline } from "../../db/fragments.js";
import { reportFiles, storageDeletions } from "../../db/schema.js";

const path = storageDeletions.storagePath;

export async function hasQueuedDeletion(storagePath: string) {
  const [row] = await db.select({ path }).from(storageDeletions).where(eq(path, storagePath));
  return Boolean(row);
}

export async function releaseReservation(storagePath: string) {
  await db.update(storageDeletions).set({ verifyAfter: deadline }).where(eq(path, storagePath));
}

export async function listRemovablePaths(after?: string, prefix?: string) {
  const live = db
    .select({ id: reportFiles.id })
    .from(reportFiles)
    .where(and(eq(reportFiles.storagePath, path), isNull(reportFiles.skipReason)));
  const rows = await db
    .select({ path })
    .from(storageDeletions)
    .where(
      and(
        after === undefined ? undefined : gt(path, after),
        !prefix ? undefined : sql`starts_with(${path}, ${prefix})`,
        lte(storageDeletions.verifyAfter, deadline),
        notExists(live),
      ),
    )
    .orderBy(path)
    .limit(1000);
  return rows.map((row) => row.path);
}

/** A concurrent upload can extend the deadline during the storage call. */
export async function finishDeletions(paths: string[], startedAt: Date) {
  await db
    .delete(storageDeletions)
    .where(and(inArray(path, paths), lt(storageDeletions.verifyAfter, startedAt)));
}

type QueueOptions = {
  tx?: Tx | typeof db;
  reserve?: boolean;
  untrimmed?: boolean;
};

export async function queueStorageDeletion(
  storagePath: string,
  { tx = db, reserve = false, untrimmed = false }: QueueOptions = {},
) {
  if (!untrimmed) {
    const verifyAfter = !reserve ? deadline : sql`${deadline} + interval '1 hour'`;
    await tx
      .insert(storageDeletions)
      .values({ storagePath, verifyAfter })
      .onConflictDoUpdate({ target: path, set: { verifyAfter } });
    return;
  }
  const verifyAfter = sql`${deadline} + ${untrimmedOriginalMs} * interval '1 millisecond'`;
  await tx.insert(storageDeletions).values({ storagePath, verifyAfter }).onConflictDoNothing();
}
