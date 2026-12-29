import {
  freeT4Question,
  hedgeStoredFinding,
  hedgeStoredQuestion,
  isFlaggedOptimal,
  isReversedRange,
  labRangeUnitChanged,
  localizeFollowUp,
  noMarkersChecked,
  repeatReadings,
  reportPattern,
  reportVerdict,
  restoreReportFindings,
  reviewStoredAlert,
  withFerritinWarning,
  withFreeT4Warning,
} from "@mediwise/engine";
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
import { savedReportPages, withClaudeText } from "../reports/index.js";
import { purgePendingSaves } from "../spend/index.js";
import { drainStorageDeletions } from "../storage-deletions/index.js";
import { sizeInUnit } from "../studies/index.js";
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

type ExportData = Awaited<ReturnType<typeof repo.exportByOwner>>["data"];
type ReportText = ReturnType<typeof settleReport>;
type Finding = ReturnType<typeof restoreReportFindings>["findings"][number];
type ExportFinding = Finding & {
  reportId: string;
  rank?: number;
  sequence?: NonNullable<ReportText["findings"][number]["sequence"]>;
};

function shownStrings(page: ReportText) {
  return [
    ...page.findings.flatMap(({ title, body }) => [title, body]),
    ...page.settled.map(({ title }) => title),
    ...page.doctorQuestions,
    ...(page.narrative?.sections ?? []).flatMap(({ sentences }) =>
      sentences.map(({ text }) => text),
    ),
  ];
}

async function updateReportText(data: ExportData) {
  const byReport = new Map<string, typeof data.findings>();
  const byId = new Map<string, ExportFinding>();
  for (const row of data.findings ?? []) {
    byId.set(row.id, { ...row, title: "", body: "" });
    const rows = byReport.get(row.reportId) ?? [];
    rows.push(hedgeStoredFinding(row));
    byReport.set(row.reportId, rows);
  }
  const output = [...byId.values()];
  const byProfile = new Map<string, typeof data.reports>();
  for (const report of data.reports ?? []) {
    if (report.status !== "done") {
      report.verdict = report.verdict && reportVerdict(report.verdict, [], "en");
      report.patterns = null;
      report.doctorQuestions = null;
      report.narrative = null;
      report.translations = null;
      continue;
    }
    const reports = byProfile.get(report.profileId) ?? [];
    reports.push(report);
    byProfile.set(report.profileId, reports);
  }
  const markers = data.markers ?? [];
  const withheldReports = (key: string) =>
    new Set(
      markers
        .filter((row) => row.markerKey === key && isFlaggedOptimal(row))
        .map((row) => row.reportId),
    );
  const withheldFreeT4 = withheldReports("free_t4");
  const withheldFerritin = withheldReports("ferritin");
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
  for (const [profileId, reports] of byProfile) {
    const ids = reports.map(({ id }) => id);
    const sequences = await loadSequences(profileId, ids);
    for (const report of reports) {
      const reportId = report.id;
      const sequence = sequences.get(reportId);
      if (!sequence) throw new AppError(409, "The report changed. Try again.");
      const findings = (byReport.get(reportId) ?? []).sort((a, b) => a.rank - b.rank);
      const { verdict, narrative } = savedReportPages({
        ...report,
        pageFiles: filesByReport.get(reportId),
      });
      if (report.patterns) {
        const { markers } = sequence.current;
        const readings = [...markers, ...repeatReadings(markers, findings)];
        report.patterns = report.patterns.map((match) => reportPattern(match, readings));
      }
      const settled = settleReport(reportId, sequence, {
        findings,
        doctorQuestions: (report.doctorQuestions ?? []).map(hedgeStoredQuestion),
        narrative,
      });
      if (withheldFerritin.has(reportId)) {
        report.patterns = report.patterns?.map(withFerritinWarning) ?? null;
      }
      if (withheldFreeT4.has(reportId)) {
        report.patterns = report.patterns?.map(withFreeT4Warning) ?? null;
        settled.doctorQuestions = settled.doctorQuestions.map(freeT4Question);
      }
      const unchecked = noMarkersChecked(verdict);
      const { translations } = report;
      const page = (locale: "en" | "hi") =>
        withClaudeText(settled, locale, translations, false, settled.reopenedQuestions, unchecked);
      const en = page("en");
      report.verdict = verdict && reportVerdict(verdict, en.findings, "en", unchecked);
      report.narrative = en.narrative;
      report.doctorQuestions = en.doctorQuestions;
      const status = translations?.hi?.status;
      if (status === "done") {
        const hi = shownStrings(page("hi"));
        const text = Object.fromEntries(shownStrings(en).map((key, i) => [key, hi[i]!]));
        report.translations = { hi: { status, text } };
      } else {
        report.translations = status === "failed" ? { hi: { status, text: {} } } : null;
      }

      const show = (finding: Finding, steps: ExportFinding["sequence"] | null) => {
        const { id, kind, severity, title, body, citedKeys, citedStudyIds } = finding;
        const row = id && byId.get(id);
        const text = { severity, title, body, ...(steps && { sequence: steps }) };
        if (row) Object.assign(row, text);
        else output.push({ reportId, kind, citedKeys, citedStudyIds, ...text });
      };
      for (const finding of en.findings) show(finding, finding.sequence);
      if (!en.settled.length) continue;
      const { current, later, typicalGap } = sequence;
      const restored = restoreReportFindings(current, findings, [], later, typicalGap);
      const source = ({ id, kind, citedKeys, citedStudyIds, title }: Finding) =>
        id ?? JSON.stringify([kind, citedKeys, citedStudyIds, title]);
      const open = new Set(en.findings.map(source));
      const candidates = restored.findings.flatMap((finding) => {
        const alert = reviewStoredAlert(finding, current);
        if (alert?.state === "omit") return [];
        const shown = { ...finding, title: alert?.title ?? finding.title };
        return open.has(source(shown)) ? [] : [shown];
      });
      for (const { kind, title, ...steps } of en.settled) {
        const index = candidates.findIndex(
          (finding) => finding.kind === kind && finding.title === title,
        );
        if (index < 0) throw new AppError(409, "The report changed. Try again.");
        const [finding] = candidates.splice(index, 1);
        show({ ...finding!, body: "" }, steps);
      }
    }
  }
  return output;
}

export async function exportMe(userId: string, withFiles = false) {
  const { data, files: rows } = await repo.exportByOwner(userId, withFiles);
  const findings = await updateReportText(data);
  const markers = (data.markers ?? []).map((marker) => {
    const row = { ...marker };
    const replaced =
      !row.printedUnit &&
      ((row.printedValue != null && row.printedValue !== row.value) ||
        (row.valueText != null && typeof row.value === "number"));
    if (
      isReversedRange(row.labRangeLow, row.labRangeHigh) &&
      (replaced || labRangeUnitChanged(row))
    ) {
      row.labRangeLow = null;
      row.labRangeHigh = null;
    }
    if (isReversedRange(row.calibratedLow, row.calibratedHigh)) {
      row.calibratedLow = null;
      row.calibratedHigh = null;
    }
    return row;
  });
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
  return {
    exportedAt: new Date().toISOString(),
    ...data,
    followUps: (data.followUps ?? []).map((row) => ({
      ...row,
      nextAction: localizeFollowUp(row, "en").next,
    })),
    studyMeasurements: (data.studyMeasurements ?? []).map((row) => ({
      ...row,
      valueText: sizeInUnit(row.key, row.valueText, row.value),
    })),
    markers,
    findings,
    ...(files && { files }),
  };
}
