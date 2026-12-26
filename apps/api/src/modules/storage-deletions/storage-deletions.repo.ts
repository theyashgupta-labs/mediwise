import { and, eq, gt, inArray, isNull, lt, lte, notExists, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import type { Tx } from "../../db/deleted-accounts.js";
import { reportFiles, storageDeletions } from "../../db/schema.js";

const path = storageDeletions.storagePath;
const deadline = sql`now() + interval '130 minutes'`;

/** Deadlines beyond the verification window protect uploads from a concurrent drain. */
export async function listRemovablePaths(after?: string) {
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

/** The one-hour lease protects the upload and expires so a crash cannot leave an orphan. */
export async function queueStorageDeletion(
  storagePath: string,
  { tx = db, reserve = false }: { tx?: Tx | typeof db; reserve?: boolean } = {},
) {
  const verifyAfter = !reserve ? deadline : sql`${deadline} + interval '1 hour'`;
  await tx
    .insert(storageDeletions)
    .values({ storagePath, verifyAfter })
    .onConflictDoUpdate({ target: path, set: { verifyAfter } });
}
