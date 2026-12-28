import { hedgeStoredFinding, restoreReportFindings } from "@mediwise/engine";
import type { UpdateMeInput } from "@mediwise/shared";
import { AppError } from "../../common/errors.js";
import { env } from "../../config/env.js";
import { hashUserId } from "../../db/deleted-accounts.js";
import { deleteSignIn } from "../../lib/delete-sign-in.js";
import { createSignedDownloadUrls } from "../../lib/storage.js";
import { isReviewRequired } from "../assistant/index.js";
import { hasConsent } from "../consents/index.js";
import { getCreditSummary } from "../credits/index.js";
import { currentEpisodeSummaryHash } from "../episodes/index.js";
import { loadSequences, settleReport } from "../links/index.js";
import { ensureSelfProfile } from "../profiles/index.js";
import { savedReportPages } from "../reports/index.js";
import { purgePendingSaves } from "../spend/index.js";
import { drainStorageDeletions } from "../storage-deletions/index.js";
import { currentYearReviewIntroHash } from "../year-review/index.js";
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

/** Revoke sign-in after the database commits so a stalled storage drain cannot leave it active. */
export async function deleteMe(userId: string) {
  await repo.deleteAllByOwner(userId, { userIdHash: hashUserId(userId) });
  purgePendingSaves(userId);
  const error = await deleteSignIn(userId);
  await drainStorageDeletions();
  if (error) throw new AppError(502, "We deleted your data but not your sign-in. Try again.");
}

/** Reread paths after signing because a trim can replace a file in between. */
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

async function updateFindingText(data: Awaited<ReturnType<typeof repo.exportByOwner>>["data"]) {
  const byReport = new Map<string, typeof data.findings>();
  for (const row of data.findings ?? []) {
    const { title, body } = hedgeStoredFinding(row);
    row.title = title;
    row.body = body;
    const rows = byReport.get(row.reportId) ?? [];
    rows.push(row);
    byReport.set(row.reportId, rows);
  }
  const byProfile = new Map<string, string[]>();
  for (const { id, profileId, status } of data.reports ?? []) {
    if (status !== "done" || !byReport.has(id)) continue;
    const ids = byProfile.get(profileId) ?? [];
    ids.push(id);
    byProfile.set(profileId, ids);
  }
  for (const [profileId, ids] of byProfile) {
    const sequences = await loadSequences(profileId, ids);
    for (const reportId of ids) {
      const sequence = sequences.get(reportId);
      if (!sequence) continue;
      const findings = byReport.get(reportId)!.sort((a, b) => a.rank - b.rank);
      const byId = new Map(findings.map((row) => [row.id, row]));
      const input = { findings, doctorQuestions: [], narrative: null };
      const { current, later, typicalGap } = sequence;
      const restored = restoreReportFindings(current, findings, [], later, typicalGap).findings;
      const open = settleReport(reportId, sequence, input).findings;
      for (const finding of [...restored, ...open]) {
        if (!("id" in finding) || typeof finding.id !== "string") continue;
        const row = byId.get(finding.id);
        if (!row) continue;
        row.title = finding.title;
        row.body = finding.body;
      }
    }
  }
}

export async function exportMe(userId: string, withFiles = false) {
  const { data, files: rows } = await repo.exportByOwner(userId, withFiles);
  await updateFindingText(data);
  const markers = data.markers ?? [];
  const markerFiles = new Set(markers.map((row) => row.reportFileId));
  const studyFiles = new Set(data.studies?.map((row) => row.reportFileId));
  const noted = new Set(markers.filter((row) => row.note !== null).map((row) => row.reportId));
  type PageFiles = NonNullable<Parameters<typeof savedReportPages>[0]["pageFiles"]>;
  const filesByReport = new Map<string, PageFiles>();
  for (const file of data.reportFiles ?? []) {
    const files = filesByReport.get(file.reportId) ?? [];
    files.push({
      ...file,
      coverage: {
        hasMarker: markerFiles.has(file.id),
        hasStudy: studyFiles.has(file.id),
        hasNote: noted.has(file.reportId),
      },
    });
    filesByReport.set(file.reportId, files);
  }
  for (const report of data.reports ?? []) {
    if (report.status !== "done") continue;
    const { verdict, narrative } = savedReportPages({
      ...report,
      pageFiles: filesByReport.get(report.id),
    });
    report.verdict = verdict;
    report.narrative = narrative;
  }
  for (const episode of data.episodes) {
    const { id, summary } = episode;
    if (!summary?.sentences || summary.hash !== (await currentEpisodeSummaryHash(userId, id))) {
      episode.summary = null;
    }
  }
  for (const profile of data.profiles) {
    const { id, yearReviewIntro: intro } = profile;
    if (!intro?.sentences || intro.hash !== (await currentYearReviewIntroHash(userId, id))) {
      profile.yearReviewIntro = null;
    }
  }
  const files = withFiles ? await signFiles(userId, rows) : undefined;
  return { exportedAt: new Date().toISOString(), ...data, ...(files && { files }) };
}
