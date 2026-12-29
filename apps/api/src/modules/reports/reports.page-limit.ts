import { maxReportPages } from "@mediwise/shared";
import { AppError } from "../../common/errors.js";
import { pageLimitMessage } from "../../common/problem-copy.js";
import { releaseFileBytes } from "../../lib/file-bytes.js";
import { pdfPageCount } from "../../lib/poppler.js";
import { download } from "../../lib/storage.js";
import { errorMessage, log } from "../../middleware/logger.js";

let pdfQueue = Promise.resolve();
const pdfQueuesByUser = new Map<string, Promise<void>>();

function queuePdf(path: string) {
  const count = pdfQueue.then(async () => {
    const bytes = await download(path);
    try {
      return await pdfPageCount(bytes);
    } finally {
      releaseFileBytes(bytes);
    }
  });
  pdfQueue = count.then(
    () => undefined,
    () => undefined,
  );
  return count;
}

async function countStoredPdf(userId: string, reportId: string, path: string) {
  const previous = pdfQueuesByUser.get(userId) ?? Promise.resolve();
  const count = previous.then(() => queuePdf(path));
  const finish = () => {
    if (pdfQueuesByUser.get(userId) === tail) pdfQueuesByUser.delete(userId);
  };
  const tail = count.then(finish, finish);
  pdfQueuesByUser.set(userId, tail);
  try {
    return await count;
  } catch (error) {
    const name = error instanceof Error && /^\w{1,64}$/.test(error.name) ? error.name : "unknown";
    let code = "unknown";
    if (error instanceof Error) {
      const value = "code" in error ? error.code : undefined;
      if (typeof value === "number") code = String(value);
      else if (typeof value === "string" && /^[A-Z0-9_-]{1,64}$/.test(value)) code = value;
      else if ("killed" in error && error.killed) code = "KILLED";
      else if (errorMessage(error) === "pdfinfo did not return a page count") {
        code = "NO_PAGE_COUNT";
      }
    }
    log.error(`report=${reportId} step=pdf_page_count error=${name} code=${code}`);
    throw new AppError(503, "MediWise cannot read reports at the moment. Try again later.");
  }
}

export async function assertReportPageLimit(
  userId: string,
  reportId: string,
  files: { storagePath: string; mime: string; skipReason: string | null }[],
) {
  let pages = 0;
  for (const file of files) {
    if (file.skipReason) continue;
    pages +=
      file.mime === "application/pdf"
        ? await countStoredPdf(userId, reportId, file.storagePath)
        : 1;
    if (pages > maxReportPages) {
      throw new AppError(422, pageLimitMessage);
    }
  }
}
