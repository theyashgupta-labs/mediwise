import type { UpdateMeInput } from "@mediwise/shared";
import { AppError } from "../../common/errors.js";
import { env } from "../../config/env.js";
import { hashUserId } from "../../db/deleted-accounts.js";
import { deleteSignIn } from "../../lib/delete-sign-in.js";
import { createSignedDownloadUrls } from "../../lib/storage.js";
import { isReviewRequired } from "../assistant/index.js";
import { hasConsent } from "../consents/index.js";
import { getCreditSummary } from "../credits/index.js";
import { ensureSelfProfile } from "../profiles/index.js";
import { purgePendingSaves } from "../spend/index.js";
import { drainStorageDeletions } from "../storage-deletions/index.js";
import * as repo from "./me.repo.js";

export async function getMe(userId: string, email: string, googleName?: string) {
  await ensureSelfProfile(userId, email, googleName);
  const enabled = env.ASSISTANT_ENABLED;
  const reviewRequired = isReviewRequired();
  const [name, { credits, questionsLeft, nextStep }, consented] = await Promise.all([
    repo.findSelfName(userId),
    getCreditSummary(userId, enabled),
    reviewRequired ? hasConsent(userId, "assistant_review") : false,
  ]);
  return {
    userId,
    email,
    name: name ?? userId,
    credits,
    questionsLeft,
    assistant: { enabled, outOfQuestions: nextStep, reviewRequired, consented },
  };
}

export async function updateMe(userId: string, email: string, input: UpdateMeInput) {
  await ensureSelfProfile(userId, email);
  return { userId, email, name: (await repo.updateSelfName(userId, input.name)) ?? input.name };
}

/** Commit retry records before storage cleanup and remove auth last so database failures leave sign-in available. */
export async function deleteMe(userId: string) {
  await repo.deleteAllByOwner(userId, { userIdHash: hashUserId(userId) });
  purgePendingSaves(userId);
  await drainStorageDeletions();
  const error = await deleteSignIn(userId);
  if (error) throw new AppError(502, "We deleted your data but not your sign-in. Try again.");
}

/** Use storage names for unnamed files. Recheck paths after signing because a trim can replace a file during signing. */
async function signFiles(
  userId: string,
  rows: Awaited<ReturnType<typeof repo.exportByOwner>>["files"],
) {
  const files = rows.filter((row) => row.skipReason === null).map((row) => ({ ...row }));
  const downloads = new Map<string, { reportId: string; name: string; url: string }>();
  let pending = files;
  while (pending.length) {
    const signed = await createSignedDownloadUrls(
      pending.map((row) => ({ ...row, name: row.name ?? row.path.split("/").at(-1)! })),
    );
    for (const { id, reportId, name, url } of signed) downloads.set(id, { reportId, name, url });

    const current = await repo.listFilePathsByOwner(userId);
    const byId = new Map(current.map((row) => [row.id, row]));
    pending = [];
    for (const file of files) {
      const row = byId.get(file.id);
      if (!row || row.skipReason !== null) {
        downloads.delete(file.id);
      } else if (row.path !== file.path) {
        downloads.delete(file.id);
        file.path = row.path;
        pending.push(file);
      }
    }
  }
  return files.flatMap(({ id }) => downloads.get(id) ?? []);
}

export async function exportMe(userId: string, withFiles = false) {
  const { data, files: rows } = await repo.exportByOwner(userId, withFiles);
  const files = withFiles ? await signFiles(userId, rows) : undefined;
  return { exportedAt: new Date().toISOString(), ...data, ...(files && { files }) };
}
