import { AppError } from "../../common/errors.js";
import {
  stoppedUploadMessage,
  trimFailureMessage,
  uncheckedFilesMessage,
} from "../../common/problem-copy.js";
import { dayMs, untrimmedOriginalMs } from "../../config/constants.js";
import { log } from "../../middleware/logger.js";
import { failReport } from "../reports/index.js";
import { drainStorageDeletions } from "../storage-deletions/index.js";
import * as repo from "./retention.repo.js";

const hourMs = 60 * 60 * 1000;

let nextSweepAt = 0;

/** Set the next sweep before starting so failures wait an hour and the deadline persists across calls. */
export async function sweepIfDue() {
  const now = Date.now();
  if (now < nextSweepAt) return;
  nextSweepAt = now + hourMs;
  const daysAgo = (days: number) => new Date(now - days * dayMs);
  const twoYearsAgo = new Date(now);
  twoYearsAgo.setUTCFullYear(twoYearsAgo.getUTCFullYear() - 2);
  try {
    for (const { id, owner, status } of await repo.listExpiredReports()) {
      try {
        if (status === "paused") {
          await failReport(id, new AppError(422, trimFailureMessage), undefined, "retention");
        } else {
          await repo.dropExpiredOriginals(owner, id);
        }
      } catch {
        log.warn(`retention sweep report=${id} failed to remove untrimmed original`);
      }
    }
    const before = new Date(now - untrimmedOriginalMs);
    for (const { id, owner } of await repo.listUncheckedReports(before)) {
      try {
        await repo.dropUncheckedOriginals(owner, id, before, uncheckedFilesMessage);
      } catch {
        log.warn(`retention sweep report=${id} failed to remove unchecked originals`);
      }
    }
    const stopped = await repo.deleteExpiredStoppedUploads(stoppedUploadMessage, before);
    const jobs = await repo.deleteFinishedJobs(daysAgo(30));
    const errors = await repo.blankJobErrors(daysAgo(7));
    const questions = await repo.deleteClearedQuestions(daysAgo(90));
    const deletions = await repo.deleteDeletionLogRows(twoYearsAgo);
    const drafts = await repo.deleteOldDrafts(new Date(now - hourMs));
    const failed = await repo.deleteEmptyFailures(daysAgo(30));
    log.info(
      `retention sweep jobs=${jobs} job_errors=${errors} questions=${questions} deletion_log=${deletions} drafts=${drafts} failed_reports=${failed} stopped_uploads=${stopped}`,
    );
  } finally {
    await drainStorageDeletions();
  }
}
