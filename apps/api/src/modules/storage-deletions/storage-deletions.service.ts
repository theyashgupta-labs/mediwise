import { remove } from "../../lib/storage.js";
import { log } from "../../middleware/logger.js";
import { retryAfterPause } from "../spend/index.js";
import * as repo from "./storage-deletions.repo.js";

export function queueStorageDeletion(...args: Parameters<typeof repo.queueStorageDeletion>) {
  return repo.queueStorageDeletion(...args);
}

/** Signed uploads can recreate a removed object until the verification window closes. */
export async function drainStorageDeletions(prefix?: string) {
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
  }
}
