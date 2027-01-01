import {
  alertHeadlineStart,
  bloodSugarCopy,
  bloodSugarKeys,
  bloodSugarText,
  buildFindings,
  categories,
  categoryLabel,
  coreMarkerKeys,
  countsInScore,
  coverageCap,
  derived,
  fitsSeries,
  freeT4Question,
  hedgeStoredQuestion,
  hindiScoreFormula,
  isCountMarker,
  isFlaggedOptimal,
  isLabEcg,
  isPrintedCountUnit,
  isPrintedSpelling,
  isReversedRange,
  isUncheckedPrintedReading,
  isWhiteCell,
  labRangeUnitChanged,
  localizeAlertText,
  localizeFollowUp,
  localizeSharedText,
  localizeVerdict,
  type Marker,
  markers,
  markerText,
  matchRange,
  mergeEcg,
  noMarkersChecked,
  rankMoveFirst,
  rankReportFindings,
  repeatReadings,
  reportPattern,
  reportVerdict,
  restoreReportFindings,
  restoreStoredRepeats,
  reviewStoredAlert,
  scoreFormula,
  showExtraWhiteCell,
  storedDeviation,
  studyMarkers,
  type TextLocale,
  urgentLimit,
  whiteCellRank,
} from "@mediwise/engine";
import {
  type CreateReportInput,
  type PageClass,
  type ReportMime,
  type ReportStatus,
  wrongReportType,
} from "@mediwise/shared";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { AppError } from "../../common/errors.js";
import {
  monthLimitMessage,
  pageLimitMessage,
  pdfTrimFailureMessage,
  problemText,
  stoppedUploadMessage,
  trimFailureMessage,
  uncheckedFilesMessage,
} from "../../common/problem-copy.js";
import { env } from "../../config/env.js";
import { jobQueued } from "../../lib/job-wake.js";
import { createSignedUploadUrl, list, readFileHeader } from "../../lib/storage.js";
import { log } from "../../middleware/logger.js";
import { assertHealthDataConsent } from "../consents/index.js";
import { assertCanAddReport, assertCanRetryReport } from "../credits/index.js";
import { findVisit, findVisits, listFindings } from "../findings/index.js";
import { loadReportLinks, settleReport } from "../links/index.js";
import { reportUsage, type StepUsage, stepUsage } from "../extraction/index.js";
import { hindiSystem, writeHindi } from "../narrative/index.js";
import { getOwnedProfile } from "../profiles/index.js";
import {
  atClaudeFailureLimit,
  claudeCostCents,
  isAtMonthlyCostLimit,
  isOverBudget,
  pendingRequest,
  purgePendingSaves,
  recordUsage,
  retryAfterPause,
  runPaidCall,
  trackClaudeFailures,
} from "../spend/index.js";
import { drainStorageDeletions } from "../storage-deletions/index.js";
import { sizeInUnit } from "../studies/index.js";
import { assertReportPageLimit } from "./reports.page-limit.js";
import { readableClasses, savedReportPages } from "./reports.pages.js";
import * as repo from "./reports.repo.js";
import { engineFindings, rewriteHistory } from "./reports.rewrite.js";
import { matchesReportSignature } from "./reports.signature.js";
import { countMarkers, ruleTitle } from "./reports.title.js";

const pageSize = 20;
const siblingLimit = 100;
const draftLifetimeMs = 60 * 60 * 1000;

const extensions: Record<ReportMime, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

async function assertReportSpend(userId: string) {
  if (await isAtMonthlyCostLimit(userId)) throw new AppError(429, monthLimitMessage);
}

/** Upload links follow input order and last two hours, but a draft expires after one. */
export async function createReport(userId: string, input: CreateReportInput) {
  if (env.CLAUDE_HARD_STOP) {
    throw new AppError(503, "We do not accept new reports at the moment. Try again later.");
  }
  await getOwnedProfile(userId, input.profileId);
  await assertHealthDataConsent(userId);
  await assertReportSpend(userId);
  const id = randomUUID();
  const files = input.files.map((file, index) => ({
    storagePath: `${userId}/${id}/${index}.${extensions[file.mime]}`,
    mime: file.mime,
    size: file.size,
    pageIndex: index,
    name: file.name,
  }));
  const sourceKind = files[0]?.mime === "application/pdf" ? "pdf" : "photos";
  await deleteStaleDrafts(userId);
  await repo.insertDraftReport(
    userId,
    { id, profileId: input.profileId, sourceKind },
    files,
    assertCanAddReport,
  );
  try {
    const uploads = await Promise.all(files.map((file) => createSignedUploadUrl(file.storagePath)));
    return { id, uploadUrls: uploads.map((upload) => upload.signedUrl) };
  } catch (error) {
    await deleteReportById(userId, id).catch((cleanupError: unknown) => {
      const name = cleanupError instanceof Error ? cleanupError.name : "unknown";
      log.error(`create_report report=${id} step=cleanup error=${name}`);
    });
    throw error;
  }
}

async function assertReportFileTypes(files: Awaited<ReturnType<typeof repo.listReportFiles>>) {
  const active = files.filter((file) => !file.skipReason);
  if (active.some((file) => !Object.hasOwn(extensions, file.mime))) {
    throw new AppError(422, wrongReportType);
  }
  await Promise.all(
    active.map(async ({ mime, storagePath }) => {
      if (!matchesReportSignature(mime, await readFileHeader(storagePath))) {
        throw new AppError(422, wrongReportType);
      }
    }),
  );
}

/** Verify declared sizes and types because signed URLs cannot enforce them. */
export async function markReportUploaded(
  userId: string,
  id: string,
  locale: TextLocale = "en",
  profileId?: string,
  replaces?: string,
) {
  const confirmed = await confirmUpload(userId, id, locale, profileId);
  if (confirmed.status === "failed") return confirmed;
  for (const previousId of new Set(replaces?.split(","))) {
    if (previousId === confirmed.id) continue;
    try {
      const previous = await repo.findReportById(userId, previousId);
      if (previous?.status !== "failed" || previous.error !== stoppedUploadMessage) continue;
      const { deletedCount } = await deleteReportById(userId, previousId, "failed");
      if (deletedCount) {
        purgePendingSaves(previousId, `reports:${previous.profileId}`);
        await drainStorageDeletions(`${userId}/${previousId}/`);
      }
    } catch (error) {
      const name = error instanceof Error ? error.name : "unknown";
      log.error(`confirm_upload report=${id} step=cleanup error=${name}`);
    }
  }
  return confirmed;
}

async function confirmUpload(userId: string, id: string, locale: TextLocale, profileId?: string) {
  const report = await getReport(userId, id, locale);
  if (report.status !== "draft") return report;
  if (profileId) await getOwnedProfile(userId, profileId);
  await assertHealthDataConsent(userId);
  const files = await repo.listReportFiles(id);
  const objects = await list(`${userId}/${id}`);
  const complete = files.every((file) =>
    objects.some(
      (object) =>
        object.name === posix.basename(file.storagePath) && object.metadata?.size === file.size,
    ),
  );
  if (complete) {
    await assertReportFileTypes(files);
    await assertReportPageLimit(userId, id, files);
    await repo.queueDraftReport(userId, id, profileId);
    jobQueued.emit("queued");
  }
  const { report: current, expiredDraft } = await getReportWithExpiry(userId, id, locale);
  if (current.status !== "draft") return current;
  if (complete && profileId) await getOwnedProfile(userId, profileId);
  if (!complete && !expiredDraft) throw new AppError(409, "Some files did not finish uploading");
  throw new AppError(409, "This upload is too old. Upload the report again.");
}

export async function listReportSiblings(userId: string, profileId: string) {
  const items = await repo.listReportSiblings(userId, profileId, siblingLimit);
  return { items };
}

export async function listReports(
  userId: string,
  profileId: string,
  cursor?: string,
  locale: TextLocale = "en",
) {
  const rows = await repo.listReportsByProfile(userId, profileId, pageSize + 1, cursor);
  const items = rows.slice(0, pageSize).map(({ pageFiles, ...report }) => ({
    ...report,
    verdict:
      report.status === "done"
        ? savedReportPages({ verdict: report.verdict, pageFiles }).verdict
        : report.verdict,
    error: report.error && problemText(report.error, locale),
  }));
  return { items, nextCursor: rows.length > pageSize ? (items.at(-1)?.cursor ?? null) : null };
}

/** Return 404 for foreign reports to prevent ID probing. */
async function getReportWithExpiry(userId: string, id: string, locale: TextLocale) {
  const row = await repo.findReportById(userId, id);
  if (!row) throw new AppError(404, "We could not find this report");
  const { expiredDraft, pageFiles, ...report } = row;
  if (report.status === "done") {
    report.verdict = savedReportPages({ verdict: report.verdict, pageFiles }).verdict;
  }
  return {
    expiredDraft,
    report: {
      ...report,
      canRetry: report.canRetry && report.error !== pageLimitMessage,
      error: report.error && problemText(report.error, locale),
    },
  };
}

export async function getReport(userId: string, id: string, locale: TextLocale = "en") {
  return (await getReportWithExpiry(userId, id, locale)).report;
}

function reportFinding(finding: ReturnType<typeof engineFindings>[number]) {
  return {
    kind: finding.kind,
    severity: finding.severity,
    title: finding.title,
    body: finding.kind === "good_news" ? "" : finding.body,
    citedKeys: finding.citedKeys,
    citedStudyIds: finding.citedStudyIds,
  };
}

async function singleReportFindings(id: string, userId: string) {
  const [current, stored] = await Promise.all([findVisit(id), listFindings(id, userId)]);
  if (!current) throw new AppError(404, "We could not find this report");
  const { visit, patterns } = current;
  const built = restoreStoredRepeats(visit, stored, buildFindings(visit, [], patterns));
  const findings = engineFindings(built.findings).map(reportFinding);
  const restored = restoreReportFindings(visit, findings, built.doctorQuestions, [], null);
  return rankReportFindings(restored.findings, [
    ...new Set([...restored.doctorQuestions, ...restored.restoredQuestions]),
  ]);
}

/** Stored scores and statuses survive catalog changes, but settlement must reflect current links. */
export async function getReportDetail(
  userId: string,
  id: string,
  locale: TextLocale = "en",
  { alone = false } = {},
) {
  const row = await repo.findDetailById(userId, id);
  if (!row) throw new AppError(404, "We could not find this report");
  if (row.hasStorageDeletions) void drainStorageDeletions(`${userId}/${row.report.id}/`);
  const report = {
    ...row.report,
    canRetry: row.report.canRetry && row.report.error !== pageLimitMessage,
    error: row.report.error && problemText(row.report.error, locale),
  };
  const done = report.status === "done";
  const insights = done ? row.insights() : undefined;
  const [storedFiles, storedStudies, storedFindings, related, rows, followUps, costCents, single] =
    await Promise.all([
      repo.listReportFiles(id, userId),
      done ? repo.listStudies(id, userId) : [],
      done && !alone ? listFindings(id, userId) : [],
      done && !alone ? loadReportLinks(userId, report.profileId, id, row.date) : undefined,
      done ? repo.listReportMarkers(id) : [],
      done ? repo.listFollowUps(id) : [],
      env.ADMIN_USER_ID && userId === env.ADMIN_USER_ID ? reportCostCents(id) : undefined,
      done && alone ? singleReportFindings(id, userId) : undefined,
    ]);
  const sequence = related && {
    current: {
      date: row.date,
      labName: report.labName,
      markers: rows.flatMap((marker) =>
        marker.markerKey ? [{ ...marker, markerKey: marker.markerKey }] : [],
      ),
      studies: storedStudies
        .toSorted((a, b) => a.pageIndex - b.pageIndex || a.id.localeCompare(b.id))
        .map((study) => ({
          ...study,
          impression: study.impressionText,
          findings: study.findingsText,
        })),
    },
    later: related.later,
    typicalGap: related.typicalGap,
  };
  const files = describeFiles(storedFiles, storedStudies, done);
  const {
    verdict,
    narrative,
    unchecked: pagesUnchecked,
    uncheckedCause,
  } = savedReportPages({
    verdict: report.verdict,
    pageFiles: done ? storedFiles : [],
    narrative: insights?.narrative,
  });
  const merged = mergeEcg(rows, storedStudies, row.date);
  const withheld = rows.some(
    (marker) => marker.markerKey === "free_t4" && isFlaggedOptimal(marker),
  );
  const needsProfile = rows.some((marker) => {
    const entry = marker.markerKey && catalog.get(marker.markerKey)?.entry;
    return entry && isPrintedSpelling(entry, marker.unit) && isFlaggedOptimal(marker);
  });
  const read = buildReportDetail(
    report,
    merged.markers,
    followUps,
    needsProfile ? await repo.findReportProfile(userId, id) : undefined,
    alone && insights ? { ...insights, doctorQuestions: [], narrative: null } : insights,
    locale,
    withheld,
    repeatReadings(merged.markers, single?.findings ?? storedFindings),
  );
  const { reopenedQuestions, ...settled } = sequence
    ? settleReport(id, sequence, {
        findings: storedFindings,
        doctorQuestions: read.doctorQuestions,
        narrative,
      })
    : {
        reopenedQuestions: [],
        findings: (single?.findings ?? storedFindings).map((finding) => ({
          ...finding,
          sequence: null,
        })),
        settled: [],
        doctorQuestions: single?.doctorQuestions ?? read.doctorQuestions,
        narrative: read.narrative,
      };
  if (withheld) settled.doctorQuestions = settled.doctorQuestions.map(freeT4Question);
  const unchecked = noMarkersChecked(verdict);
  const detail = {
    ...read,
    ...(done && pagesUnchecked && { unchecked: true as const }),
    ...(done && uncheckedCause && { uncheckedCause }),
    verdict: verdict && reportVerdict(verdict, settled.findings, locale, unchecked),
    ...withClaudeText(settled, locale, insights?.translations, alone, reopenedQuestions, unchecked),
    studies: storedStudies.map((study) => toStudy(study, locale)),
    labs: [
      ...new Set([
        ...read.categories.flatMap((category) => category.labNames),
        ...storedStudies.flatMap((study) => study.labName ?? []),
      ]),
    ],
    files,
    links: related?.links ?? [],
    ...(locale === "en"
      ? {}
      : {
          translation: done
            ? (insights?.translations?.[locale]?.status ?? ("missing" as const))
            : null,
        }),
  };
  return costCents === undefined ? detail : { ...detail, costCents };
}

type ClaudeText = Pick<
  ReturnType<typeof settleReport>,
  "findings" | "settled" | "doctorQuestions" | "narrative"
>;

/** Settle in English first. Shares translate only the single-report engine templates. */
export function withClaudeText<T extends ClaudeText>(
  text: T,
  locale: TextLocale,
  translations: StoredTranslations | undefined,
  alone: boolean,
  reopenedQuestions: string[],
  unchecked: boolean,
): T {
  const stored = locale === "en" || alone ? undefined : translations?.[locale];
  const translate = locale !== "en" && (alone || stored?.status === "done");
  const sugar = bloodSugarText("en");
  const put = (english: string) => {
    if (!translate) return english;
    if (english === sugar.description || sugar.askDoctor.includes(english)) {
      return localizeSharedText(english);
    }
    return stored?.text[english] ?? localizeSharedText(english);
  };
  const translateSentence = (english: string) => {
    if (!translate) return reportVerdict(english, text.findings, "en", unchecked);
    const verdict = reportVerdict(english.trim(), text.findings, locale, unchecked);
    return verdict === english.trim() ? put(english) : verdict;
  };
  return {
    ...text,
    findings: text.findings.map((finding) => ({
      ...finding,
      title: put(finding.title),
      body: put(finding.body),
    })),
    settled: text.settled.map((item) => ({ ...item, title: put(item.title) })),
    doctorQuestions: text.doctorQuestions.map((question) =>
      translate && reopenedQuestions.includes(question)
        ? (stored?.text[question] ?? localizeAlertText(question, locale))
        : put(question),
    ),
    narrative: text.narrative && {
      sections: text.narrative.sections.map((section) => ({
        ...section,
        sentences: section.sentences.map((sentence) => ({
          ...sentence,
          text: translateSentence(sentence.text),
        })),
      })),
    },
  };
}

async function reportCostCents(id: string) {
  const [job, translations] = await Promise.all([
    repo.findReadJobTokens(id),
    repo.listTranslationJobTokens(id),
  ]);
  if (!job) return null;
  const read = claudeCostCents(job);
  const total = translations.reduce((sum, row) => sum + claudeCostCents(row), read);
  return Math.round(total * 100) / 100;
}

/** Use the first non-identity page for unread documents and request reports for unmatched films. */
function describeFiles(
  files: Awaited<ReturnType<typeof repo.listReportFiles>>,
  studies: Awaited<ReturnType<typeof repo.listStudies>>,
  done: boolean,
) {
  const attached = new Set(studies.map((study) => study.filmFileId));
  const kept = (pageClasses: PageClass[] | null) =>
    (pageClasses ?? []).filter((pageClass) => pageClass !== "identity_document");
  return {
    otherDocuments: files.flatMap(({ name, pageClasses, skipReason }) => {
      const classes = kept(pageClasses);
      const read = classes.some((pageClass) => readableClasses.includes(pageClass));
      const documentClass = classes[0];
      return name && documentClass && !skipReason && !read ? [{ name, documentClass }] : [];
    }),
    images: files.flatMap(({ id, name, pageClasses, skipReason }) => {
      const classes = kept(pageClasses);
      const film = classes.length > 0 && classes.every((pageClass) => pageClass === "raw_image");
      return name && film && !skipReason && !attached.has(id) ? [name] : [];
    }),
    duplicates: files.flatMap(({ name, skipReason, hasStoredCopy }) =>
      name && skipReason === "duplicate" && hasStoredCopy ? [name] : [],
    ),
    identityRemoved: files.some(
      ({ skipReason, pageClasses }) =>
        (done && skipReason === "identity") || pageClasses?.includes("identity_document"),
    ),
  };
}

const studyCatalog = new Map(studyMarkers.map((entry, order) => [entry.key, { entry, order }]));

function toStudy(study: Awaited<ReturnType<typeof repo.listStudies>>[number], locale: TextLocale) {
  return {
    id: study.id,
    kind: study.kind,
    bodyRegion: study.bodyRegion,
    impression: study.impressionText,
    findings: study.findingsText,
    familyHistory: study.familyHistory,
    specimen: study.specimen,
    adequacy: study.adequacy,
    result: study.result,
    performedAt: study.performedAt,
    signedBy: study.signedBy,
    fileName: study.fileName,
    labName: study.labName,
    page: study.pageIndex + 1,
    filmName: study.filmName,
    measurements: study.measurements
      .flatMap((measurement) => {
        const known = studyCatalog.get(measurement.key);
        return known ? [{ ...measurement, known }] : [];
      })
      .sort((a, b) => a.known.order - b.known.order)
      .map(({ known: { entry }, ...measurement }) => ({
        key: measurement.key,
        name: entry.name,
        description: markerText(entry, locale).description,
        value: measurement.value,
        valueText: sizeInUnit(measurement.key, measurement.valueText, measurement.value),
        unit: measurement.unit,
        precision: entry.precision,
        printedRange: measurement.printedRange,
        status: measurement.status ?? ("unknown" as const),
      })),
  };
}

type StoredReport = Awaited<ReturnType<typeof getReport>>;
type ReportProfile = Awaited<ReturnType<typeof repo.findReportProfile>> | undefined;
type StoredMarker = Awaited<ReturnType<typeof repo.listReportMarkers>>[number];
type StoredFollowUp = Awaited<ReturnType<typeof repo.listFollowUps>>[number];
type StoredInsights = Awaited<ReturnType<typeof repo.findReportInsights>>;
type StoredTranslations = NonNullable<StoredInsights>["translations"];

const catalog = new Map(
  [...markers, ...derived, ...studyMarkers].map((entry, order) => [entry.key, { entry, order }]),
);

export function preference(
  row: Pick<StoredMarker, "status" | "value"> & { markerKey?: string | null },
) {
  if (row.status) return -whiteCellRank(row.markerKey ?? null, row);
  return row.value === null ? 2 : 1;
}

export function toRange(low: number | null, high: number | null) {
  if (isReversedRange(low, high)) return null;
  return low === null && high === null ? null : { low, high };
}

const egfrEquations: [string, RegExp][] = [
  ["CKD-EPI 2021", /ckd[\s-]*epi\D*2021/i],
  ["CKD-EPI 2009", /ckd[\s-]*epi\D*2009/i],
  ["CKD-EPI", /ckd[\s-]*epi/i],
  ["MDRD", /mdrd/i],
  ["Cockcroft-Gault", /cockcroft/i],
];

/** Extraction preserves printed eGFR equations in the test name. */
export function egfrEquation(rawName: string) {
  return egfrEquations.find(([, pattern]) => pattern.test(rawName))?.[0] ?? null;
}

function countFamily(key: string) {
  return key.replace(/_(pct|abs)$/, "");
}

function hasCatalogBounds(row: StoredMarker, entry: Marker, profile: ReportProfile) {
  if (!isPrintedSpelling(entry, row.unit)) return true;
  if (!profile || row.value === null) return false;
  const range = matchRange(
    entry,
    { sex: profile.sex ?? "other", ancestry: profile.ancestry },
    { value: row.value, status: "optimal", optimal: [row.calibratedLow, row.calibratedHigh] },
  );
  return range && (!range.sex || range.sex === profile.sex);
}

function toMarkerRow(
  row: StoredMarker,
  entry: Marker,
  locale: TextLocale,
  printedCountFamilies: Set<string>,
  profile: ReportProfile,
) {
  const { labRangeLow: low, labRangeHigh: high } = row;
  const changedUnit = labRangeUnitChanged(row);
  return {
    markerKey: entry.key,
    name: entry.name,
    shortName: entry.shortName ?? null,
    description: markerText(entry, locale).description,
    value: row.value,
    valueText: row.valueText,
    unit: row.unit,
    printed:
      changedUnit && row.printedValue !== null && row.printedUnit
        ? { value: row.printedValue, unit: row.printedUnit }
        : null,
    equation: entry.key === "egfr" && !row.derived ? egfrEquation(row.rawName) : null,
    precision: entry.precision,
    status: row.status ?? ("unknown" as const),
    ...(isFlaggedOptimal(row) &&
      !printedCountFamilies.has(countFamily(entry.key)) &&
      hasCatalogBounds(row, entry, profile) && {
        withheld: true,
      }),
    deviation: row.status && row.value !== null ? storedDeviation(row, row.value) : null,
    labRange: toRange(low, high),
    unreadLabRange:
      low !== null && high !== null && isReversedRange(low, high)
        ? {
            printed:
              row.printedValue === row.value && !changedUnit
                ? { low, high, unit: row.printedUnit ?? row.unit }
                : null,
          }
        : null,
    calibratedRange: row.status ? toRange(row.calibratedLow, row.calibratedHigh) : null,
    labName: row.labName,
  };
}

type MarkerRow = ReturnType<typeof toMarkerRow>;

type HistoryPoint = {
  reportId: string;
  collectedAt: string | null;
  createdAt: Date;
  value: number;
  status: MarkerRow["status"];
};

function buildReportDetail(
  report: StoredReport,
  rows: StoredMarker[],
  storedFollowUps: StoredFollowUp[],
  profile: ReportProfile,
  insights?: StoredInsights,
  locale: TextLocale = "en",
  withheldFreeT4 = false,
  repeats: ReturnType<typeof repeatReadings> = [],
) {
  const withheldFerritin = rows.some(
    (marker) => marker.markerKey === "ferritin" && isFlaggedOptimal(marker),
  );
  const readings = [...rows, ...repeats];
  const printedCountFamilies = new Set<string>();
  for (const { markerKey, printedUnit } of rows) {
    if (!markerKey || !(isCountMarker(markerKey) || isWhiteCell(markerKey))) continue;
    if (isPrintedCountUnit(printedUnit)) printedCountFamilies.add(countFamily(markerKey));
  }
  const seen = new Set<string>();
  const mapped: { row: MarkerRow; entry: Marker; order: number }[] = [];
  const derivedRows: { row: MarkerRow; order: number }[] = [];
  const unmapped: {
    rawName: string;
    value: number | null;
    valueText: string | null;
    unit: string | null;
  }[] = [];
  for (const row of rows.toSorted((a, b) => preference(a) - preference(b))) {
    const known = row.markerKey ? catalog.get(row.markerKey) : undefined;
    if (!known) {
      unmapped.push({
        rawName: row.rawName,
        value: row.value,
        valueText: row.valueText,
        unit: row.unit,
      });
      continue;
    }
    if (row.derived && countsInScore(known.entry)) {
      derivedRows.push({
        row: toMarkerRow(row, known.entry, locale, printedCountFamilies, profile),
        order: known.order,
      });
      continue;
    }
    if (seen.has(known.entry.key) && !showExtraWhiteCell(row)) continue;
    seen.add(known.entry.key);
    mapped.push({
      row: toMarkerRow(row, known.entry, locale, printedCountFamilies, profile),
      entry: known.entry,
      order: known.order,
    });
  }
  const byOrder = (a: { order: number }, b: { order: number }) => a.order - b.order;
  mapped.sort(byOrder);
  derivedRows.sort(byOrder);

  const core = coreMarkerKeys.length;
  const measuredCore = Math.round(((report.coverage ?? 0) * core) / 100);
  const moveFirst = rankMoveFirst(
    mapped
      .filter(({ entry }) => countsInScore(entry))
      .map(({ row }) => ({
        result: { status: row.status, deviation: row.deviation ?? 0 },
        row,
      })),
  ).map(({ row }) => ({
    ...row,
    severity: row.status === "risk" ? ("critical" as const) : ("out_of_optimal" as const),
  }));

  return {
    id: report.id,
    profileId: report.profileId,
    status: report.status,
    canRetry: report.canRetry,
    error: report.error,
    createdAt: report.createdAt,
    header: {
      title: report.title,
      titleEdited: report.titleEdited,
      labName: report.labName,
      collectedAt: report.collectedAt,
      reportedAt: report.reportedAt,
      dateAmbiguous: report.dateAmbiguous,
      markerCount: report.markerCount,
      score: report.score,
      tier: report.tier,
      coverage: { measured: measuredCore, core, pct: report.coverage },
      capped: report.status === "done" && coverageCap(measuredCore, core) < 100,
      formula: locale === "hi" ? hindiScoreFormula : scoreFormula,
    },
    note: report.note,
    moveFirst,
    categories: categories.flatMap(({ key }) => {
      const label = categoryLabel(key, locale);
      const items = mapped.filter(({ entry }) => entry.category === key).map(({ row }) => row);
      const labNames = [...new Set(items.flatMap((row) => row.labName ?? []))];
      return items.length > 0 ? [{ key, label, labNames, markers: items }] : [];
    }),
    derived: derivedRows.map(({ row }) => row),
    unmapped,
    followUps: storedFollowUps.map(({ kind, markerKey, title, why, rank }) =>
      localizeFollowUp({ kind, markerKey, title, why, rank }, locale),
    ),
    unmeasured: storedFollowUps.flatMap((followUp) => {
      const entry =
        followUp.kind === "measure" ? catalog.get(followUp.markerKey ?? "")?.entry : undefined;
      return entry
        ? [
            {
              markerKey: entry.key,
              name: entry.name,
              description: markerText(entry, locale).description,
            },
          ]
        : [];
    }),
    patterns: (insights?.patterns ?? []).map((match) => {
      const pattern = reportPattern(match, readings, locale, withheldFreeT4, withheldFerritin);
      if (match.key !== "prediabetes") return pattern;
      const matched = new Map(match.matched.map((item) => [item.markerKey, item]));
      for (const row of readings) {
        const { markerKey, status, value, unit } = row;
        if (!markerKey || !bloodSugarKeys.includes(markerKey) || status !== "risk") continue;
        const name = catalog.get(markerKey)!.entry.name;
        if (value !== null) matched.set(markerKey, { markerKey, name, value, unit: unit ?? "" });
      }
      return { ...pattern, matched: [...matched.values()] };
    }),
    doctorQuestions: (insights?.doctorQuestions ?? []).map(hedgeStoredQuestion),
    narrative: insights?.narrative ?? null,
  };
}

/** Reuse report ordering and let this report win same-day ties so its history point stays visible. */
export async function getMarkerDetail(
  userId: string,
  id: string,
  markerKey: string,
  locale: TextLocale = "en",
) {
  const report = await getReport(userId, id);
  const notFound = new AppError(404, "This marker is not in this report");
  if (report.status !== "done") throw notFound;
  const [rows, storedFollowUps, profile, studies] = await Promise.all([
    repo.listReportMarkers(id),
    repo.listFollowUps(id),
    repo.findReportProfile(userId, id),
    isLabEcg(markerKey) ? repo.listStudies(id, userId) : [],
  ]);
  const date = report.collectedAt ?? report.createdAt.toISOString().slice(0, 10);
  const merged = mergeEcg(rows, studies, date);
  const detail = buildReportDetail(
    report,
    merged.markers,
    storedFollowUps,
    profile,
    undefined,
    locale,
  );
  const measured = detail.categories.flatMap((category) => category.markers);
  const ordered = [...measured, ...detail.derived];
  const index = ordered.findIndex((row) => row.markerKey === markerKey);
  const marker = ordered[index];
  const entry = catalog.get(markerKey)?.entry;
  if (!marker || !entry || !profile) throw notFound;
  const text = markerText(entry, locale);

  const stored = merged.markers.find(
    (row) => !row.derived && row.markerKey === markerKey && row.value === marker.value,
  );
  const scoredUnknown =
    marker.status === "unknown" &&
    index < measured.length &&
    countsInScore(entry) &&
    marker.unreadLabRange !== null &&
    marker.value !== null &&
    marker.unit === entry.unit &&
    stored?.calibratedLow === null &&
    stored.calibratedHigh === null &&
    detail.categories.some(
      ({ key, markers }) =>
        countsInScore({ category: key }) && markers.some((row) => row.status !== "unknown"),
    );

  const calibrated = marker.calibratedRange;
  const range =
    calibrated && marker.value !== null && marker.status !== "unknown"
      ? matchRange(
          entry,
          { sex: profile.sex ?? "other", ancestry: profile.ancestry },
          {
            value: marker.value,
            status: marker.status,
            optimal: [calibrated.low, calibrated.high],
          },
        )
      : undefined;
  const selected = merged.markers
    .filter((row) => row.markerKey === markerKey)
    .toSorted((a, b) => preference(a) - preference(b))[0];
  const history = new Map<string, { point: HistoryPoint; rank: number; unchecked: boolean }>();
  for (const row of await repo.listMarkerHistory(userId, profile.id, markerKey)) {
    if (row.value === null) continue;
    if (row.unit !== marker.unit && (!selected || !fitsSeries(entry, row, selected))) continue;
    const { reportId, collectedAt, createdAt, value } = row;
    const date = collectedAt ?? createdAt.toISOString().slice(0, 10);
    const kept = history.get(date);
    const rank = whiteCellRank(markerKey, row);
    if (kept?.point.reportId === reportId && kept.point.status !== "unknown" && kept.rank >= rank)
      continue;
    if (kept?.point.reportId === id && reportId !== id) continue;
    history.set(date, {
      rank,
      unchecked: isUncheckedPrintedReading({ ...row, markerKey }),
      point: { reportId, collectedAt, createdAt, value, status: row.status ?? "unknown" },
    });
  }
  const neighbour = (row: MarkerRow | undefined) =>
    row ? { markerKey: row.markerKey, name: row.name } : null;

  return {
    report: {
      id: report.id,
      title: report.title,
      labName: report.labName,
      collectedAt: report.collectedAt,
      createdAt: report.createdAt,
    },
    profile: { id: profile.id, sex: profile.sex, ancestry: profile.ancestry },
    marker,
    scoredUnknown,
    urgent: Boolean(urgentLimit(marker, entry)),
    watchRange: range ? toRange(range.watch[0], range.watch[1]) : null,
    calibratedSource: range
      ? (entry.sources.find((source) => source.id === range.source) ?? null)
      : null,
    history: [...history.values()].map(({ point, unchecked }, index, points) => ({
      ...point,
      ...(point.reportId === id &&
        index > 0 &&
        (unchecked || points[index - 1]!.unchecked) && { comparisonUnchecked: true as const }),
    })),
    knowledge: {
      whatItIs: text.whatItIs,
      whyItMatters: text.whyItMatters,
      whatMovesIt: text.whatMovesIt,
    },
    southAsianNote: text.southAsianNote ?? null,
    sources: entry.sources,
    followUps: detail.followUps.filter((followUp) => followUp.markerKey === markerKey),
    previous: neighbour(ordered[index - 1]),
    next: neighbour(ordered.slice(index + 1).find((row) => row.markerKey !== markerKey)),
  };
}

export async function setReportNote(userId: string, id: string, note: string) {
  const row = await repo.updateReportNote(userId, id, note || null);
  if (!row) throw new AppError(404, "We could not find this report");
  return row;
}

async function storedRuleTitle(id: string) {
  const facts = await repo.findTitleFacts(id);
  if (!facts) return undefined;
  return ruleTitle({
    markerCount: countMarkers(facts.markerKeys.map((markerKey) => ({ markerKey }))),
    markerDate: facts.collectedAt,
    studies: facts.studies,
    uploadDate: facts.createdAt.toISOString().slice(0, 10),
  });
}

/** Saves the title the user wrote, or gives the report its rule title again when the title is empty. */
export async function setReportTitle(userId: string, id: string, title: string) {
  await getReport(userId, id);
  const next = title || (await storedRuleTitle(id));
  const row = next && (await repo.updateReportTitle(userId, id, next, title !== ""));
  if (!row) throw new AppError(404, "We could not find this report");
  return row;
}

export async function backfillReportTitles() {
  const ids = await repo.listRuleTitledReportIds();
  for (const id of ids) {
    const title = await storedRuleTitle(id);
    if (title) await repo.saveRuleTitle(id, title);
  }
  return ids.length;
}

export async function retryReport(
  userId: string,
  id: string,
  locale: TextLocale = "en",
  source: "user" | "operator" = "user",
) {
  const report = await getReport(userId, id);
  const files = await repo.listReportFiles(id, userId);
  if (files.some((file) => file.skipReason === "identity" && file.pageClasses === null)) {
    const message =
      report.error === pdfTrimFailureMessage || report.error === uncheckedFilesMessage
        ? report.error
        : trimFailureMessage;
    throw new AppError(409, message);
  }
  if (report.status !== "failed")
    throw new AppError(409, "You can retry only a report that failed");
  if (env.CLAUDE_HARD_STOP) {
    throw new AppError(503, "MediWise cannot read reports at the moment. Try again later.");
  }
  await assertHealthDataConsent(userId);
  if (source === "user") await assertReportSpend(userId);
  await assertReportFileTypes(files);
  if (source === "operator") {
    await repo.requeueFailedReport(userId, id, () => {}, true);
  } else {
    try {
      await assertReportPageLimit(userId, id, files);
    } catch (error) {
      if (error instanceof AppError && error.status === 422 && error.message === pageLimitMessage) {
        await repo.updateReportStatus(
          id,
          "failed",
          pageLimitMessage,
          (status) => status !== "failed",
        );
      }
      throw error;
    }
    await repo.requeueFailedReport(userId, id, assertCanRetryReport);
  }
  jobQueued.emit("queued");
  return getReport(userId, id, locale);
}

export function isUnfinished(status: ReportStatus) {
  return status === "queued" || status === "paused" || status === "failed";
}

export function deleteReportById(userId: string, id: string, required?: ReportStatus) {
  return repo.deleteReport(
    userId,
    id,
    isUnfinished,
    { findVisits, rewrite: rewriteHistory },
    required,
  );
}

export function deleteDraftsCreatedBefore(userId: string, before: Date) {
  return repo.deleteDraftsCreatedBefore(userId, before, isUnfinished);
}

export async function deleteDraftReport(userId: string, id: string, keep?: "1") {
  const report = await getReport(userId, id);
  if (keep && report.status === "failed") return;
  if (keep && (report.status === "done" || report.status === "processing")) {
    throw new AppError(409, "This file is already in your reports.");
  }
  if (!keep || report.status === "draft") {
    const { deletedCount } = await repo.deleteDraftReport(
      userId,
      id,
      (status) => status === "processing" || isUnfinished(status),
      keep ? "draft" : undefined,
    );
    if (deletedCount) {
      purgePendingSaves(id, `reports:${report.profileId}`);
      await drainStorageDeletions();
      return;
    }
  }
  if (keep && (await repo.stopUpload(userId, id, ["queued", "paused"], stoppedUploadMessage))) {
    return;
  }
  const current = await getReport(userId, id);
  if (keep && current.status === "failed") return;
  throw new AppError(409, "This file is already in your reports.");
}

export async function deleteReport(userId: string, id: string) {
  const report = await getReport(userId, id);
  const { deletedCount } = await deleteReportById(userId, id);
  if (deletedCount === 0) throw new AppError(409, "We are reading this report");
  purgePendingSaves(id, `reports:${report.profileId}`);
  await drainStorageDeletions();
}

async function deleteStaleDrafts(userId: string) {
  const { deletedCount } = await deleteDraftsCreatedBefore(
    userId,
    new Date(Date.now() - draftLifetimeMs),
  );
  if (deletedCount > 0) await drainStorageDeletions();
}

export async function translateReport(userId: string, id: string) {
  const pendingSave = pendingRequest();
  const unfinished = "MediWise can write the Hindi text only after it reads the report";
  const report = await getReport(userId, id);
  if (report.status !== "done") throw new AppError(409, unfinished);
  const insights = await repo.findReportInsights(id);
  if (!insights) throw new AppError(404, "We could not find this report");
  const stored = insights.translations?.hi;
  if (stored) return { status: stored.status };
  return runPaidCall(userId, async () => {
    const current = await getReport(userId, id);
    if (current.status !== "done") throw new AppError(409, unfinished);
    const stamp = await repo.translationStamp(id);
    const [fresh, storedFindings, rows] = await Promise.all([
      repo.findReportInsights(id),
      listFindings(id),
      repo.listReportMarkers(id),
    ]);
    if (!fresh) throw new AppError(404, "We could not find this report");
    if (fresh.translations?.hi) return { status: fresh.translations.hi.status };
    const visit = storedFindings.some((finding) => reviewStoredAlert(finding))
      ? (await findVisit(id))?.visit
      : undefined;
    const retired = new Set<string>();
    const questions: string[] = [];
    const texts = storedFindings.flatMap((finding) => {
      const alert = reviewStoredAlert(finding, visit);
      if (!alert) return [finding.title, finding.body];
      if (alert.state === "omit") {
        retired.add(alert.askDoctor);
        return [];
      }
      if (alert.state === "replace") retired.add(alert.replacedQuestion);
      questions.push(alert.askDoctor);
      return [alert.title, alert.body];
    });
    const copy = bloodSugarCopy([...rows, ...repeatReadings(rows, storedFindings)]);
    const originals = [
      ...(fresh.narrative?.sections ?? [])
        .flatMap((section) => section.sentences.map((sentence) => sentence.text))
        .filter(
          (text) =>
            !text.startsWith(alertHeadlineStart) &&
            localizeVerdict(text.trim(), "hi") === text.trim(),
        ),
      ...texts,
      ...(fresh.doctorQuestions ?? [])
        .filter((question) => !retired.has(question))
        .map(hedgeStoredQuestion),
      ...questions,
    ];
    const english = [...new Set(originals.map(copy.replace))];
    const printedNames = [
      ...new Set(
        rows.flatMap((row) => {
          const entry = row.markerKey ? catalog.get(row.markerKey)?.entry : undefined;
          return entry ? [entry.name, ...(entry.shortName ? [entry.shortName] : [])] : [];
        }),
      ),
    ];
    const model = env.ANTHROPIC_NARRATIVE_MODEL;
    type Draft = { hindi: Map<string, string> | null; usage: StepUsage };
    const pending = pendingSave<Draft>(
      "translation",
      userId,
      id,
      model,
      hindiSystem,
      english,
      printedNames,
    );
    const save = async (draft: Draft) => {
      const translation = draft.hindi
        ? { status: "done" as const, text: Object.fromEntries(draft.hindi) }
        : { status: "failed" as const, text: {} };
      const write = () =>
        repo.saveTranslation(
          id,
          { ...fresh.translations, hi: translation },
          draft.usage,
          (latest) => latest !== stamp,
        );
      let saved: boolean;
      try {
        saved = await trackClaudeFailures(userId, retryAfterPause(write));
      } catch (error) {
        pending.keep(draft, userId, id, current.profileId);
        throw error;
      }
      pending.drop();
      if (!saved) throw new AppError(409, "The report changed. Try again.");
      return { status: translation.status };
    };
    if (pending.value) return save(pending.value);
    if (
      env.CLAUDE_HARD_STOP ||
      atClaudeFailureLimit(userId) ||
      (await isOverBudget()) ||
      (await isAtMonthlyCostLimit(userId))
    ) {
      throw new AppError(503, "We cannot write the Hindi text at the moment. Try again later.");
    }
    const usage = stepUsage(model);
    try {
      const hindi = await trackClaudeFailures(userId, writeHindi(english, printedNames, usage));
      return await save({ hindi, usage });
    } finally {
      await recordUsage(userId, { ...reportUsage(), translate: usage }, id);
    }
  });
}
