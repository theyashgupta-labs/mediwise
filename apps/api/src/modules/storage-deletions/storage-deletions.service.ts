import { remove } from "../../lib/storage.js";
import { log } from "../../middleware/logger.js";
import { retryAfterPause } from "../spend/index.js";
import * as repo from "./storage-deletions.repo.js";

const drainingPrefixes = new Set<string>();

export function hasQueuedDeletion(storagePath: string) {
  return repo.hasQueuedDeletion(storagePath);
}

export function releaseReservation(storagePath: string) {
  return repo.releaseReservation(storagePath);
}

export function queueStorageDeletion(...args: Parameters<typeof repo.queueStorageDeletion>) {
  return repo.queueStorageDeletion(...args);
}

/** Signed uploads can recreate a removed object until the verification window closes. */
export async function drainStorageDeletions(prefix?: string) {
  if (prefix && drainingPrefixes.has(prefix)) return;
  if (prefix) drainingPrefixes.add(prefix);
  try {
    const startedAt = new Date();
    let after: string | undefined;
    while (true) {
      const paths = await repo.listRemovablePaths(after, prefix);
      if (!paths.length) return;
      after = paths.at(-1);
      try {
        await retryAfterPause(() => remove(paths));
      } catch {
        log.warn(`storage deletion failed count=${paths.length}`);
        continue;
      }
      await repo.finishDeletions(paths, startedAt);
    }
  } catch {
    log.warn("storage deletion queue failed");
  } finally {
    if (prefix) drainingPrefixes.delete(prefix);
  }
}
