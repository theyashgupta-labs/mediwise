import {
  assessMeasurements,
  assessReport,
  buildFindings,
  derived,
  type FindingDraft,
  type EngineOutput,
  type EngineProfile,
  type EngineValue,
  isPopulationRow,
  isReversedRange,
  isWhiteCell,
  joinWrappedNames,
  rankReportFindings,
  restoreMissingRisks,
  restoreReportFindings,
  round,
  showExtraWhiteCell,
  uncheckedVerdict,
  type Visit,
} from "@mediwise/engine";
import type { ExtractedMarker, ExtractedReport, PageClass } from "@mediwise/shared";
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import sharp from "sharp";
import {
  AppError,
  ClaimLostError,
  ReadStoppedError,
  ToolRefusalError,
} from "../../common/errors.js";
import { pdfTrimFailureMessage, trimFailureMessage } from "../../common/problem-copy.js";
import { isAccountDeleted } from "../../db/deleted-accounts.js";
import { claudeUser } from "../../lib/claude-user.js";
import { releaseFileBytes } from "../../lib/file-bytes.js";
import { assertJobClaim, jobClaim } from "../../lib/job-claim.js";
import { keepPdfPages } from "../../lib/pdf-pages.js";
import { renderPdfHeader } from "../../lib/poppler.js";
import { download, upload } from "../../lib/storage.js";
import { errorMessage, log } from "../../middleware/logger.js";
import { classificationAllowance, classifyPages } from "../classification/index.js";
import {
  addUnrecordedCall,
  callTool,
  checkedLabName,
  doubtfulRange,
  extractionAllowance,
  extractReport,
  hasUsage,
  isClaudeConnectionError,
  jobCostLimit,
  mapMarkers,
  mappingAllowance,
  markerAliases,
  outputAllowance,
  type ReportFileData,
  type ReportPage,
  readPages,
  type ReportUsage,
  type StepUsage,
  stepUsage,
  toolRequest,
  usageTotals,
  withJobRead,
} from "../extraction/index.js";
import { refundReport, skipReportJob } from "../credits/index.js";
import {
  fallbackFindings,
  findEarlierVisits,
  type FindingsUsage,
  writeFindings,
} from "../findings/index.js";
import { loadLaterVisits, proposeLinks, removeDetectedLinks } from "../links/index.js";
import { withHeadline, writeNarrative } from "../narrative/index.js";
import { pendingSave, retryAfterPause, stepCostCents } from "../spend/index.js";
import {
  assertStudyPageLength,
  rangeInUnit,
  readStudies,
  sizeInUnit,
  type StudyDraft,
  type StudyMeasurement,
  type StudyPage,
  studyRangeFields,
  studyRequest,
  vitalValues,
} from "../studies/index.js";
import {
  drainStorageDeletions,
  hasQueuedDeletion,
  queueStorageDeletion,
  releaseReservation,
} from "../storage-deletions/index.js";
import { assertReportPageLimit } from "./reports.page-limit.js";
import { emptyResultFiles, studyClasses, unreadPageCount } from "./reports.pages.js";
import * as repo from "./reports.repo.js";
import { engineFindings } from "./reports.rewrite.js";
import { matchesReportSignature } from "./reports.signature.js";
import { countMarkers, ruleTitle } from "./reports.title.js";

const maxPagesBytes = 40 * 1024 * 1024;
const batchRawByteLimit = 10 * 1024 * 1024;
const photoPixels = 1568;
const derivedNames = new Map(derived.map((entry) => [entry.key, entry.name]));

sharp.cache(false);

/** Keep distinct unchecked or flagged white cell readings and prefer the flagged print on ties. */
function foldRepeats<
  Row extends {
    markerKey: string | null;
    value: number | null;
    unit: string | null;
    status: "optimal" | "watch" | "risk" | null;
    labRangeLow: number | null;
    labRangeHigh: number | null;
    printedValue: number | null;
    valueText: string | null;
    printedUnit: string | null;
    note: string | null;
  },
>(rows: Row[], promotedPrints: Map<string, number>) {
  const first = new Map<string, Row>();
  const rounded = (value: number | null) => (value === null ? null : round(value, 2));
  const matches = (a: Row, b: Row) =>
    a.markerKey === b.markerKey &&
    rounded(a.value) === rounded(b.value) &&
    a.unit === b.unit &&
    a.status === b.status;
  for (const [key, index] of promotedPrints) {
    const row = rows[index];
    if (row?.markerKey === key) first.set(key, row);
  }
  for (const row of rows) {
    const key = row.markerKey;
    if (!key || !isWhiteCell(key) || !row.status) continue;
    const kept = first.get(key);
    if (!kept || (matches(row, kept) && showExtraWhiteCell(row) && !showExtraWhiteCell(kept))) {
      first.set(key, row);
    }
  }
  const additional: Row[] = [];
  return rows.filter((row) => {
    let kept = row.markerKey ? first.get(row.markerKey) : undefined;
    if (kept === row) return true;
    if (!kept) {
      if (row.markerKey) first.set(row.markerKey, row);
      return true;
    }
    if (showExtraWhiteCell(row)) {
      if (!matches(row, kept)) kept = additional.find((other) => matches(row, other));
      if (!kept) {
        additional.push(row);
        return true;
      }
    }
    const printed = [row.printedValue ?? row.valueText, row.printedUnit].filter(Boolean).join(" ");
    kept.note = kept.note ? `${kept.note}, ${printed}` : printed;
    return false;
  });
}

/**
 * Reject damaged PDF headers before paying for Claude.
 *
 * @remarks
 * Claude cannot read HEIC or images over 5 MB, so convert photos to JPEG within 1568 pixels.
 */
async function readableFile(mime: string, data: Buffer): Promise<ReportFileData> {
  if (mime === "application/pdf") {
    if (!matchesReportSignature(mime, data)) {
      throw new AppError(422, "This file is damaged or is not a PDF. Upload the report again.");
    }
    return { mime, data };
  }
  try {
    const jpeg = await sharp(data)
      .rotate()
      .resize(photoPixels, photoPixels, { fit: "inside", withoutEnlargement: true })
      .jpeg()
      .toBuffer();
    return { mime: "image/jpeg", data: jpeg };
  } catch {
    throw new AppError(422, "We could not open the photos. Upload JPEG or PNG photos.");
  }
}

type StudyFile = { fileId: string; pages: StudyPage[] };
type StoredReport = NonNullable<Awaited<ReturnType<typeof repo.findReportForProcessing>>>;
type StoredFile = StoredReport["files"][number];

const duplicateMessage =
  "Each file in this upload was already in your reports. If you deleted a report with one of these files, upload that file again.";

function isPdfTrimFailure(error: unknown) {
  return (
    error instanceof AppError && error.status === 422 && error.message === pdfTrimFailureMessage
  );
}

async function requireFileWrite(write: Promise<boolean>) {
  if (await write) return;
  await assertJobClaim("write");
  throw new AppError(422, trimFailureMessage);
}

const flaggedPages = new Map<string, Set<number>>();
const pendingOriginals = new Set<string>();

async function dropOriginal(file: StoredFile) {
  await retryAfterPause(() => repo.dropReportFile(file.id, file.storagePath));
  pendingOriginals.delete(file.storagePath);
  flaggedPages.delete(file.storagePath);
  await drainStorageDeletions(file.storagePath);
}

async function queueOriginal(reportId: string, file: StoredFile, reread: boolean) {
  pendingOriginals.add(file.storagePath);
  try {
    await queueStorageDeletion(file.storagePath, { untrimmed: true });
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    log.warn(`queue_original report=${reportId} file=${file.id} error=${name}`);
    await dropOriginal(file);
    throw new AppError(422, reread ? readFailureMessage : trimFailureMessage);
  }
  pendingOriginals.delete(file.storagePath);
}

function rememberFlags(path: string, wasQueued: boolean, classes: PageClass[]) {
  const previous = flaggedPages.get(path);
  if (wasQueued && !previous) return;
  const indexes = previous ?? new Set<number>();
  classes.forEach((pageClass, index) => {
    if (pageClass === "identity_document") indexes.add(index);
  });
  flaggedPages.set(path, indexes);
}

async function skipClassifiedCopies(report: StoredReport, files: StoredFile[]) {
  const stored = new Set(await repo.listProfileFileHashes(report.profileId, report.id));
  if (!files.every((file) => file.sha256 && stored.has(file.sha256))) return;
  for (const file of files) {
    await assertJobClaim("write");
    await requireFileWrite(
      repo.updateReportFile(file.id, { sha256: file.sha256, skipReason: "duplicate" }),
    );
  }
  await drainStorageDeletions();
  throw new AppError(409, duplicateMessage);
}

/**
 * Upload redacted files before saving classes so a crash cannot falsely mark identity pages removed.
 *
 * @remarks
 * Run the first classification alone so parallel calls can reuse its cached prompt.
 * Reclassification updates surviving pages only and cannot restore removed pages.
 */
async function sortFiles(
  report: StoredReport,
  usage: ReportUsage,
  reclassify: boolean,
  reread: boolean,
) {
  const files = report.files.filter((file) => !file.skipReason);
  const dropped = report.files.filter(
    (file) => file.skipReason === "identity" && file.pageClasses === null,
  );
  if (reread) {
    for (const file of files) {
      if (pendingOriginals.has(file.storagePath) || (await hasQueuedDeletion(file.storagePath))) {
        await dropOriginal(file);
        dropped.push(file);
      }
    }
    for (const file of dropped) {
      log.warn(`reread report=${report.id} file=${file.id} step=identity_check`);
    }
  }
  if (dropped.length) throw new AppError(422, reread ? readFailureMessage : trimFailureMessage);
  const classified = reread ? [] : files.filter((file) => file.pageClasses);
  const known = new Set(classified.flatMap((file) => (file.sha256 ? [file.sha256] : [])));
  const canCheckBeforeDownload =
    classified.length > 0 &&
    classified.length === files.length &&
    classified.every((file) => file.sha256);
  if (canCheckBeforeDownload) await skipClassifiedCopies(report, classified);
  const lab: ReportPage[] = [];
  const labFiles: string[] = [];
  const updates = new Map<string, { sha256: string; pageClasses: PageClass[] }>();
  const studyFiles: StudyFile[] = [];
  const films: string[] = [];
  const keptClasses: PageClass[] = [];
  const skipped = report.files.filter((file) => file.skipReason === "duplicate").length;
  let duplicates = 0;
  type PreparedFile = {
    file: StoredFile;
    wasQueued: boolean;
    raw: Buffer | undefined;
    sha256: string;
    pages: ReportPage[];
  };

  let checkFirst =
    !report.files.some((file) => file.pageClasses) && !Object.values(usage).some(hasUsage);
  let batchSize = 1;
  let windowEnd = 0;
  let firstFailure: { error: unknown } | undefined;
  let windowFailure: { error: unknown } | undefined;
  let connectionFailures = 0;
  let outage = false;
  let stopped: ReadStoppedError | ToolRefusalError | undefined;
  for (let offset = 0; offset < files.length;) {
    if (offset === windowEnd) windowEnd = Math.min(offset + batchSize, files.length);
    let retainedBytes = 0;
    const prepared: (PreparedFile | { error: unknown })[] = [];
    while (offset < windowEnd) {
      const file = files[offset++]!;
      try {
        if (pendingOriginals.has(file.storagePath)) await queueOriginal(report.id, file, reread);
        const wasQueued =
          !reread && file.pageClasses === null && (await hasQueuedDeletion(file.storagePath));
        if (!wasQueued) flaggedPages.delete(file.storagePath);
        const raw = await download(file.storagePath);
        const sha256 = file.sha256 ?? createHash("sha256").update(raw).digest("hex");
        if (!reread && file.pageClasses) {
          file.sha256 = sha256;
          known.add(sha256);
        } else if (!reread) {
          const hashes = await repo.listProfileFileHashes(report.profileId, report.id);
          if (known.has(sha256) || hashes.includes(sha256)) {
            await assertJobClaim("write");
            await requireFileWrite(
              repo.updateReportFile(file.id, { sha256, skipReason: "duplicate" }),
            );
            await drainStorageDeletions();
            duplicates++;
            continue;
          }
          known.add(sha256);
        }
        const pages = await readPages(await readableFile(file.mime, raw));
        const canTrim = file.mime === "application/pdf" && pages.length > 1;
        prepared.push({ file, wasQueued, raw: canTrim ? raw : undefined, sha256, pages });
        if (canTrim) retainedBytes += raw.length;
        else releaseFileBytes(raw);
        if (retainedBytes >= batchRawByteLimit) break;
      } catch (error) {
        if (error instanceof ClaimLostError) throw error;
        prepared.push({ error });
      }
    }

    const needsClassification = (item: (typeof prepared)[number]): item is PreparedFile =>
      !("error" in item) && (!item.file.pageClasses || reclassify);
    const pending = prepared.filter(needsClassification);
    const planned = () =>
      pending.flatMap(({ pages }) => {
        const allowance = classificationAllowance(pages, usage.classify);
        return [allowance, allowance];
      });
    const sequential = pending.length > 1 && (await jobCostLimit(planned).catch(() => true));
    const classify = async (item: (typeof prepared)[number]) => {
      if (!needsClassification(item)) return undefined;
      if (checkFirst) {
        const limit = await jobCostLimit(() => [
          classificationAllowance(item.pages, usage.classify),
          ...labAllowances([], usage),
        ]);
        if (limit) throw new ReadStoppedError(limit);
        checkFirst = false;
      }
      const classes = await classifyPages(item.pages, usage.classify);
      if (classes.includes("identity_document")) {
        const { file } = item;
        if (reread) {
          const flagged = classes.flatMap((pageClass, index) =>
            pageClass === "identity_document" ? [index + 1] : [],
          );
          log.warn(
            `reread report=${report.id} file=${file.id} pages=${flagged.join(",")} step=identity_check`,
          );
        } else {
          rememberFlags(file.storagePath, item.wasQueued, classes);
        }
        await queueOriginal(report.id, file, reread);
        if (reread) {
          await dropOriginal(file);
          throw new AppError(422, readFailureMessage);
        }
      }
      return classes;
    };
    const results: PromiseSettledResult<PageClass[] | undefined>[] = [];
    const batches = sequential ? prepared.map((item) => [item]) : [prepared];
    for (const batch of batches) {
      const settled = await Promise.allSettled(batch.map(classify));
      for (const result of settled) {
        if (result.status === "rejected" && result.reason instanceof ClaimLostError) {
          throw result.reason;
        }
      }
      results.push(...settled);
    }
    for (const [i, result] of results.entries()) {
      const item = prepared[i]!;
      if ("error" in item) {
        windowFailure ??= item;
        continue;
      }
      if (result.status === "rejected") {
        const error: unknown = result.reason;
        if (error instanceof ReadStoppedError || error instanceof ToolRefusalError) {
          stopped ??= error;
        } else if (isClaudeConnectionError(error)) {
          connectionFailures++;
          if (connectionFailures >= 2) outage = true;
        }
        windowFailure ??= { error };
        continue;
      }
      let pendingPath: string | undefined;
      try {
        const { file, sha256, pages } = item;
        let classes: PageClass[] | undefined = file.pageClasses?.filter(
          (pageClass) => pageClass !== "identity_document",
        );
        let uploadedIndexes = file.pageClasses?.flatMap((pageClass, index) =>
          pageClass === "identity_document" ? [] : [index],
        );
        if (result.value) {
          let fresh = result.value;
          connectionFailures = 0;
          batchSize = 4;
          if (reread && fresh.length === 0) throw new AppError(422, readFailureMessage);
          const flagged = fresh.includes("identity_document");
          const queued =
            item.wasQueued ||
            (!flagged && file.pageClasses === null && (await hasQueuedDeletion(file.storagePath)));
          if (queued && fresh.some((pageClass) => pageClass !== "identity_document")) {
            const indexes = flaggedPages.get(file.storagePath);
            if (!flagged || !indexes) {
              throw new AppError(422, reread ? readFailureMessage : trimFailureMessage);
            }
            fresh = fresh.map((pageClass, i) => (indexes.has(i) ? "identity_document" : pageClass));
          }
          let next = 0;
          const pageClasses =
            file.pageClasses?.map((pageClass) =>
              pageClass === "identity_document" ? pageClass : (fresh[next++] ?? pageClass),
            ) ?? fresh;
          const kept = fresh.flatMap((pageClass, index) =>
            pageClass === "identity_document" ? [] : [index],
          );
          if (flagged) {
            await assertJobClaim("write");
            if (kept.length === 0) {
              await requireFileWrite(
                repo.updateReportFile(file.id, { sha256, pageClasses, skipReason: "identity" }),
              );
              flaggedPages.delete(file.storagePath);
              await drainStorageDeletions();
              continue;
            }
            const trimmed = await keepPdfPages(item.raw!, kept);
            releaseFileBytes(item.raw!);
            item.raw = undefined;
            try {
              const dir = posix.dirname(file.storagePath);
              const storagePath = posix.join(dir, `${randomUUID()}.pdf`);
              await assertJobClaim("write");
              await queueStorageDeletion(storagePath, { reserve: true });
              await assertJobClaim("write");
              pendingPath = storagePath;
              await upload(storagePath, trimmed, file.mime);
            } finally {
              releaseFileBytes(trimmed);
            }
          }
          await assertJobClaim("write");
          if (pendingPath) {
            const storagePath = pendingPath;
            await requireFileWrite(
              repo.swapReportFile(
                report.ownerUserId,
                file.id,
                file.storagePath,
                { storagePath, sha256, pageClasses },
                queueStorageDeletion,
              ),
            );
            pendingPath = undefined;
            flaggedPages.delete(file.storagePath);
            file.storagePath = storagePath;
            await drainStorageDeletions();
          } else if (reread) {
            updates.set(file.id, { sha256, pageClasses });
          } else {
            await requireFileWrite(repo.updateReportFile(file.id, { sha256, pageClasses }));
          }
          classes = fresh;
          uploadedIndexes ??= fresh.map((_, index) => index);
        }
        const sorted = pages.flatMap((page, index) => {
          const pageClass = classes?.[index];
          if (pageClass === "identity_document") return [];
          const pageIndex = uploadedIndexes?.[index];
          return pageClass && pageIndex !== undefined ? [{ page, pageClass, pageIndex }] : [];
        });
        const labPages = sorted.filter(({ pageClass }) => pageClass === "lab_panel");
        const first = labPages[0];
        if (lab.length === 0 && first && "text" in first.page && !first.page.header) {
          const stored = item.raw ?? (await download(file.storagePath));
          try {
            first.page.header = await renderPdfHeader(stored, sorted.indexOf(first));
          } finally {
            releaseFileBytes(stored);
          }
        }
        lab.push(...labPages.map(({ page }) => page));
        labFiles.push(...labPages.map(() => file.id));
        const study = sorted.filter(({ pageClass }) => studyClasses.has(pageClass));
        if (study.length > 0) studyFiles.push({ fileId: file.id, pages: study });
        const types = sorted.map(({ pageClass }) => pageClass);
        keptClasses.push(...types);
        if (types.length && types.every((type) => type === "raw_image")) films.push(file.id);
      } catch (error) {
        if (error instanceof ClaimLostError) throw error;
        if (isPdfTrimFailure(error)) firstFailure = { error };
        windowFailure ??= { error };
        const name = error instanceof Error ? error.name : "unknown";
        log.error(`process_report report=${report.id} step=sort error=${name}`);
      } finally {
        if (pendingPath) {
          try {
            await releaseReservation(pendingPath);
          } catch {
            log.warn("storage deletion queue failed");
          }
          await drainStorageDeletions();
        }
      }
    }
    if (offset === windowEnd) {
      firstFailure ??= stopped ? { error: stopped } : windowFailure;
      if (stopped || outage) break;
      windowFailure = undefined;
    }
  }
  if (firstFailure) throw firstFailure.error;
  const remaining = files.length - duplicates;
  if (!canCheckBeforeDownload && remaining && classified.length === remaining) {
    await skipClassifiedCopies(report, classified);
  }
  if (lab.length + studyFiles.length + films.length === 0) {
    if (duplicates + skipped === report.files.length) {
      throw new AppError(409, duplicateMessage);
    }
    throw new AppError(422, "We found no lab values in this report. Upload a lab report.");
  }
  const size = lab.reduce(
    (total, page) => total + ("text" in page ? page.text.length : page.image.length),
    0,
  );
  if (size > maxPagesBytes) {
    throw new AppError(413, "These files are larger than 40 MB together. Upload a smaller PDF.");
  }
  const unread = unreadPageCount(keptClasses);
  return { lab, labFiles, studyFiles, films, unread, updates };
}

/** Fall back after two rejections or an exception to avoid repeating extraction for optional prose. */
async function narrate(
  reportId: string,
  output: EngineOutput,
  profile: EngineProfile,
  usage: StepUsage,
  completed?: ReportReads,
) {
  if (completed?.narrative !== undefined) return completed.narrative;
  let attempted = false;
  try {
    const narrative = await writeNarrative(output, profile, usage, (...args) => {
      attempted = true;
      return callTool(...args);
    });
    if (!attempted) return undefined;
    if (completed) completed.narrative = narrative;
    return narrative;
  } catch (error) {
    if (error instanceof ClaimLostError) throw error;
    await assertJobClaim("write");
    const name = error instanceof Error ? error.name : "unknown";
    log.error(`process_report report=${reportId} step=narrative error=${name}`);
    return null;
  }
}

/** Provider failures keep engine fallbacks without failing the job. */
async function describeFindings(
  reportId: string,
  drafts: FindingDraft[],
  current: Visit,
  usage: FindingsUsage,
  usesOtherReports: boolean,
  pending?: PendingJob,
) {
  const visits = [current];
  const input = pending && JSON.stringify([drafts, visits]);
  const kept = pending?.findings.value;
  if (kept && kept.input === input) return kept.value;
  pending?.findings.drop();
  try {
    const value = await writeFindings(drafts, visits, usage);
    if (input) pending?.keepFindings({ input, value }, usesOtherReports);
    return value;
  } catch (error) {
    if (error instanceof ClaimLostError) throw error;
    await assertJobClaim("write");
    const name = error instanceof Error ? error.name : "unknown";
    usage.failed = 1;
    log.error(`process_report report=${reportId} step=findings error=${name}`);
    return fallbackFindings(drafts);
  }
}

export function ageOn(dateOfBirth: string, on: string) {
  const years = Number(on.slice(0, 4)) - Number(dateOfBirth.slice(0, 4));
  return on.slice(5) < dateOfBirth.slice(5) ? years - 1 : years;
}

/**
 * Clamp to month end after subtracting years and months, then subtract days.
 *
 * @remarks
 * 13 Jan 2024 minus 24 Y 8 M 21 D gives an estimated birth date of 22 Apr 1999.
 */
function birthFromAge(collectedAt: string, age: NonNullable<ExtractedReport["patient"]>) {
  const { ageYears = 0, ageMonths, ageDays } = age;
  const [year = 0, month = 1, day = 1] = collectedAt.split("-").map(Number);
  const months = year * 12 + month - 1 - ageYears * 12 - (ageMonths ?? 0);
  const [birthYear, birthMonth] = [Math.floor(months / 12), months % 12];
  const monthEnd = new Date(Date.UTC(birthYear, birthMonth + 1, 0)).getUTCDate();
  const birth = new Date(Date.UTC(birthYear, birthMonth, Math.min(day, monthEnd) - (ageDays ?? 0)));
  return {
    dateOfBirth: birth.toISOString().slice(0, 10),
    approximate: true,
  };
}

/** Restrict logs to IDs, counts and timings to keep names, results and file contents private. */
function stepLogger(reportId: string) {
  let last = Date.now();
  return (name: string, detail = "") => {
    const now = Date.now();
    log.info(`process_report report=${reportId} step=${name} ms=${now - last}${detail}`);
    last = now;
  };
}

type Person = Pick<
  NonNullable<Awaited<ReturnType<typeof repo.findReportForProcessing>>>,
  "dateOfBirth" | "sex" | "ancestry"
>;

type StudyFacts = {
  vitals: EngineValue[];
  measurements?: EngineValue[];
  uncheckedStudyPages?: number;
  ageYears?: number;
  performedAt?: string;
  hasStudies: boolean;
  pageFiles?: string[];
  completed?: ReportReads;
  onMissingAge?: () => void;
};

/** Claude may cite a nonexistent page, but a sole lab file remains unambiguous. */
function fileOfPage(pageFiles: string[] = [], pageIndex: number) {
  return pageFiles[pageIndex] ?? (new Set(pageFiles).size === 1 ? pageFiles[0]! : null);
}

/** Builds the engine profile, or undefined when neither the profile nor a printed page gives an age. */
function engineProfile(person: Person, on: string, ageYears: number | undefined) {
  const age = person.dateOfBirth ? ageOn(person.dateOfBirth, on) : ageYears;
  if (age === undefined) return undefined;
  return { ageYears: age, sex: person.sex ?? "other", ancestry: person.ancestry } as EngineProfile;
}

function markersToMap(extraction: ExtractedReport, pages: ReportPage[]) {
  return joinWrappedNames(
    extraction.markers.filter((marker) => !isPopulationRow(marker.rawName)),
    pages.flatMap((page) => ("text" in page ? [page.text] : [])),
  );
}

/**
 * Record usage as calls finish so failed reads still count toward spend.
 *
 * @remarks
 * Examination vitals provide statuses and BMI but never affect the score.
 */
export async function readReport(
  reportId: string,
  pages: ReportPage[],
  person: Person,
  usage: ReportUsage,
  facts: StudyFacts = { vitals: [], hasStudies: false },
) {
  const step = stepLogger(reportId);
  let extraction: ExtractedReport = { markers: [] };
  if (pages.length > 0) {
    extraction = facts.completed?.extraction ?? (await extractReport(pages, usage.extract));
    if (facts.completed) facts.completed.extraction = extraction;
  }
  const extracted = markersToMap(extraction, pages);
  step("extract", ` markers=${extracted.length}`);
  if (extracted.length === 0 && facts.vitals.length === 0 && !facts.hasStudies) {
    throw new AppError(422, "We found no lab values in this report. Upload a lab report.");
  }

  const { completed } = facts;
  const printedDate = extraction.collectedAt ?? facts.performedAt;
  const collectedAt =
    printedDate ?? completed?.fallbackDate ?? new Date().toISOString().slice(0, 10);
  const birth =
    !person.dateOfBirth && extraction.collectedAt && extraction.patient
      ? birthFromAge(extraction.collectedAt, extraction.patient)
      : undefined;
  const profile = engineProfile(
    person,
    collectedAt,
    extraction.patient?.ageYears ?? facts.ageYears,
  );
  if (!profile) {
    facts.onMissingAge?.();
    throw new AppError(422, "Add a date of birth to this profile. Then try again.");
  }

  const labMappings = completed?.mappings ?? (await mapMarkers(extracted, usage.map));
  if (completed) {
    completed.mappings = labMappings;
    if (!printedDate) completed.fallbackDate = collectedAt;
  }
  const mappedCount = labMappings.filter((mapping) => mapping.markerKey).length;
  step("map", ` mapped=${mappedCount}/${labMappings.length}`);

  const rows: ExtractedMarker[] = [
    ...extracted,
    ...facts.vitals.map(({ rawName, value, unit }) => ({ rawName, value, unit, pageIndex: 0 })),
  ];
  const mappings = [
    ...labMappings,
    ...facts.vitals.map((vital) => ({ markerKey: vital.markerKey ?? null, suggested: false })),
  ];
  const values = extracted.map((marker, i): EngineValue => ({
    rawName: marker.rawName,
    panel: marker.panel,
    markerKey: mappings[i]?.markerKey ?? undefined,
    value: marker.value,
    unit: marker.unit,
    flag: marker.flag,
    labLow: marker.referenceLow,
    labHigh: marker.referenceHigh,
    doubtfulRange: doubtfulRange(marker.value, marker.referenceText),
  }));
  values.push(...facts.vitals);
  const fileIds = extracted.map((marker) => fileOfPage(facts.pageFiles, marker.pageIndex));
  const markerFiles = new Set(fileIds);
  const cited = new Set(extracted.map((marker) => marker.pageIndex));
  if (pages.length === 1 && extracted.length > 0) cited.add(0);
  const uncheckedLabPages = pages.filter((_, index) => !cited.has(index)).length;
  const { output, readings, whiteCells, promotedPrints, flaggedKeys } = assessReport({
    profile,
    values,
    measurements: facts.measurements,
    uncheckedStudyPages: (facts.uncheckedStudyPages ?? 0) + uncheckedLabPages,
  });
  const hasLab = extracted.length > 0;
  step("engine", ` patterns=${output.patterns.length}`);

  const narrative = hasLab
    ? await narrate(reportId, output, profile, usage.narrative, completed)
    : undefined;
  const narrativeStatus: "done" | "failed" | null =
    narrative === undefined ? null : narrative ? "done" : "failed";
  step("narrative", ` status=${narrativeStatus ?? "skipped"}`);

  const results = new Map(output.markers.map((result) => [result.markerKey, result]));
  const printedRows = rows.map((marker, i) => {
    const cell = whiteCells.get(i);
    const markerKey = cell?.markerKey ?? mappings[i]?.markerKey ?? null;
    const numeric = typeof marker.value === "number" ? marker.value : null;
    const source = markerKey ? promotedPrints.get(markerKey) : undefined;
    const result = cell ?? (markerKey && (source ?? i) === i ? results.get(markerKey) : undefined);
    if (markerKey && result) results.delete(markerKey);
    const usePrinted =
      !result || (!result.labRange && isReversedRange(marker.referenceLow, marker.referenceHigh));
    const converted =
      typeof result?.value === "number" ? { value: result.value, unit: result.unit } : undefined;
    return {
      id: randomUUID(),
      reportId,
      reportFileId: fileIds[i] ?? null,
      markerKey,
      rawName: marker.rawName,
      value: converted?.value ?? numeric,
      valueText: numeric === null ? String(marker.value) : null,
      unit: converted?.unit ?? marker.unit ?? null,
      printedValue: numeric,
      printedUnit: marker.unit ?? null,
      labRangeLow: (usePrinted ? marker.referenceLow : result.labRange?.low) ?? null,
      labRangeHigh: (usePrinted ? marker.referenceHigh : result.labRange?.high) ?? null,
      status: result && result.status !== "unknown" ? result.status : null,
      calibratedLow: result?.calibrated?.optimalLow ?? null,
      calibratedHigh: result?.calibrated?.optimalHigh ?? null,
      note: null as string | null,
    };
  });
  const markerRows = foldRepeats(printedRows, promotedPrints);
  const derivedRows = output.derived.map((result) => ({
    reportId,
    markerKey: result.markerKey,
    rawName: derivedNames.get(result.markerKey) ?? result.markerKey,
    value: typeof result.value === "number" ? result.value : null,
    valueText: typeof result.value === "number" ? null : result.value,
    unit: result.unit,
    status: result.status === "unknown" ? null : result.status,
    calibratedLow: result.calibrated?.optimalLow ?? null,
    calibratedHigh: result.calibrated?.optimalHigh ?? null,
    derived: true,
  }));
  const suggestions = printedRows.flatMap((row, i) =>
    mappings[i]?.suggested && markerRows.includes(row)
      ? [
          {
            reportMarkerId: row.id,
            rawName: row.rawName,
            unit: rows[i]?.unit ?? null,
            suggestedMarkerKey: row.markerKey,
          },
        ]
      : [],
  );
  const followUpRows = hasLab
    ? output.followUps.map((followUp) => ({
        reportId,
        kind: followUp.kind,
        markerKey: followUp.markerKey,
        title: followUp.title,
        why: followUp.why,
        nextAction: followUp.next,
        rank: followUp.rank,
      }))
    : [];

  return {
    extraction,
    birth,
    mappedCount,
    hasLab,
    profile,
    output,
    readings,
    flaggedKeys,
    narrative: narrative ?? null,
    narrativeStatus,
    markerFiles,
    markerRows,
    derivedRows,
    suggestions,
    followUpRows,
  };
}

/** Match unread films by study kind, preferring X-rays and leaving unmatched films alone. */
function attachFilms(studies: StudyDraft[], films: string[]) {
  const scans = [
    ...studies.filter((study) => study.kind === "xray"),
    ...studies.filter((study) => ["ct", "mri", "ultrasound", "other"].includes(study.kind)),
  ];
  return new Map(films.flatMap((film, i) => (scans[i] ? [[scans[i], film] as const] : [])));
}

function firstText(pages: ReportPage[]) {
  return pages.flatMap((page) => ("text" in page ? [page.text] : []))[0];
}

type StudyReads = Map<string, Awaited<ReturnType<typeof readStudies>>>;
type ReportReads = {
  input: string;
  studies: StudyReads;
  studyIds: string[];
  extraction?: ExtractedReport;
  fallbackDate?: string;
  mappings?: Awaited<ReturnType<typeof mapMarkers>>;
  narrative?: Awaited<ReturnType<typeof writeNarrative>>;
};

type PendingFindings = {
  input: string;
  value: Awaited<ReturnType<typeof writeFindings>>;
};

function labAllowances(pages: ReportPage[], usage: ReportUsage, completed?: ReportReads) {
  const steps: StepUsage[] = [];
  const extraction = completed?.extraction;
  if (!extraction) steps.push(extractionAllowance(pages, usage.extract));
  if (!completed?.mappings) {
    const needed = !extraction || markerAliases(markersToMap(extraction, pages)).needsMapping;
    if (needed) steps.push(mappingAllowance(usage.map));
  }
  if (completed?.narrative === undefined) steps.push(outputAllowance(usage.narrative));
  steps.push(outputAllowance(usage.findings));
  return steps;
}

function studyAllowance(pages: StudyPage[], step: StepUsage) {
  const allowance = stepUsage(step.model);
  addUnrecordedCall(allowance, toolRequest(...studyRequest(pages, step)));
  return allowance;
}

function studyStep(file: StudyFile, usage: ReportUsage) {
  return file.pages.some(({ page }) => !("text" in page)) ? usage.studyScans : usage.studies;
}

/** Each model reads its first file alone to warm its prompt cache for later calls. */
async function readStudyFiles(files: StudyFile[], usage: ReportUsage, completed: StudyReads) {
  const studies: (StudyDraft & { reportFileId: string })[] = [];
  const labs = new Map<string, string | undefined>();
  let ageYears: number | undefined;
  for (const file of files) assertStudyPageLength(file.pages);
  let uncheckedStudyPages = 0;
  const warm = new Set<StepUsage>();
  const pending = files.filter(({ fileId }) => !completed.has(fileId));
  const reads = pending.map((file) => ({ ...file, step: studyStep(file, usage) }));
  const readFile = async ({ fileId, pages, step }: (typeof reads)[number]) => {
    completed.set(fileId, await readStudies(pages, step));
  };
  for (let offset = 0; offset < reads.length;) {
    const { step } = reads[offset]!;
    let end = offset + 1;
    if (warm.has(step)) {
      while (end < reads.length && end - offset < 4 && warm.has(reads[end]!.step)) end++;
    }
    const batch = reads.slice(offset, end);
    offset = end;
    const planned = () =>
      batch.flatMap(({ pages, step }) => {
        const allowance = studyAllowance(pages, step);
        return [allowance, allowance];
      });
    if (batch.length > 1 && (await jobCostLimit(planned))) {
      for (const file of batch) await readFile(file);
      continue;
    }
    const results = await Promise.allSettled(batch.map(readFile));
    const failures = results.filter((result) => result.status === "rejected");
    const failure =
      failures.find(({ reason }) => reason instanceof ClaimLostError) ??
      failures.find(({ reason }) => reason instanceof ReadStoppedError) ??
      failures[0];
    if (failure) throw failure.reason;
    warm.add(step);
  }
  for (const { fileId, pages } of files) {
    const read = completed.get(fileId)!;
    uncheckedStudyPages += read.uncheckedStudyPages;
    studies.push(...read.studies.map((study) => ({ ...study, reportFileId: fileId })));
    labs.set(
      fileId,
      checkedLabName({ labName: read.labName }, firstText(pages.map(({ page }) => page))),
    );
    ageYears ??= read.ageYears;
  }
  return { studies, ageYears, labs, uncheckedStudyPages };
}

/** Extraction returns one lab across files, so additional lab files rely on printed letterheads. */
function fileLabs(
  lab: ReportPage[],
  labFiles: string[],
  extractedLab: string | undefined,
  studyLabs: Map<string, string | undefined>,
) {
  const labs = new Map(studyLabs);
  labFiles.forEach((fileId, index) => {
    if (index === 0) labs.set(fileId, extractedLab ?? labs.get(fileId));
    else if (labFiles.indexOf(fileId) === index) {
      const pages = lab.filter((_, page) => labFiles[page] === fileId);
      labs.set(fileId, checkedLabName({}, firstText(pages)) ?? labs.get(fileId));
    }
  });
  return labs;
}

function checkRereadJobs(state: { latest: string; hasUnfinished: boolean } | undefined) {
  if (state?.hasUnfinished) throw new Error("A job for this report is unfinished.");
  if (state && state.latest !== "done") throw new Error("The latest job for this report failed.");
}

type PendingReport = {
  propose: () => Promise<void>;
  save: () => ReturnType<typeof repo.saveReportResult>;
};

function pendingReport(jobId: string, reportId: string) {
  const result = pendingSave<PendingReport & { profile: string }>("report", jobId, reportId);
  const studies = pendingSave<{ profile: string; reads: ReportReads }>("studies", jobId, reportId);
  const findings = pendingSave<PendingFindings & { profile: string }>("findings", jobId, reportId);
  const missingAge = pendingSave<{ ownerUserId: string; reads: ReportReads }>("studies", reportId);
  function drop() {
    findings.drop();
    result.drop();
    studies.drop();
  }
  function forReport(report: StoredReport) {
    const { ownerUserId, profileId, dateOfBirth, sex, ancestry } = report;
    const profile = JSON.stringify([ownerUserId, profileId, dateOfBirth, sex, ancestry]);
    if (
      (result.value && result.value.profile !== profile) ||
      (studies.value && studies.value.profile !== profile) ||
      (findings.value && findings.value.profile !== profile)
    ) {
      drop();
    }
    return {
      jobId,
      drop,
      get value() {
        return result.value;
      },
      keep(value: PendingReport) {
        result.keep(
          { ...value, profile },
          ownerUserId,
          reportId,
          profileId,
          `reports:${profileId}`,
        );
      },
      findings,
      keepFindings(value: PendingFindings, usesOtherReports: boolean) {
        findings.keep(
          { ...value, profile },
          ownerUserId,
          reportId,
          profileId,
          ...(usesOtherReports ? [`reports:${profileId}`] : []),
        );
      },
      onMissingAge() {
        if (!studies.value) return;
        const { reads } = studies.value;
        studies.drop();
        missingAge.keep({ ownerUserId, reads }, ownerUserId, reportId, profileId);
      },
      reportReads(input: string) {
        if (studies.value?.reads.input === input) return studies.value.reads;
        const previous =
          studies.value?.reads ??
          (missingAge.value?.ownerUserId === ownerUserId ? missingAge.value.reads : undefined);
        studies.drop();
        const reads: ReportReads =
          previous?.input === input
            ? previous
            : { input, studies: previous?.studies ?? new Map(), studyIds: [] };
        missingAge.drop();
        studies.keep({ reads, profile }, ownerUserId, reportId, profileId);
        return reads;
      },
    };
  }
  return { drop, forReport };
}

type PendingJob = ReturnType<ReturnType<typeof pendingReport>["forReport"]>;

export function discardReportSave(jobId: string, reportId: string) {
  pendingReport(jobId, reportId).drop();
}

async function finishReport(reportId: string, result: PendingReport, pending?: PendingJob) {
  const { save } = result;
  let saved: Awaited<ReturnType<typeof save>>;
  try {
    saved = await retryAfterPause(save, (error) => {
      if (error instanceof ClaimLostError) throw error;
      log.error(`process_report report=${reportId} step=save_retry error=${errorMessage(error)}`);
    });
  } catch (error) {
    if (error instanceof ClaimLostError) pending?.drop();
    else pending?.keep(result);
    throw error;
  }
  pending?.drop();
  if (saved === "duplicate") {
    await drainStorageDeletions();
    throw new AppError(409, duplicateMessage);
  }
  return saved;
}

function hasPaidWork(usage: ReportUsage) {
  const { inputTokens, outputTokens } = usageTotals(usage);
  return inputTokens > 0 || outputTokens > 0 || Object.values(usage).some((s) => s.unrecordedCalls);
}

/** Workers lack request context, so carry the owner on each call and keep failed-attempt usage on the job. */
export async function processReport(
  reportId: string,
  usage: ReportUsage,
  reclassify = false,
  source: "job" | "operator" = "operator",
  operatorRetry = false,
  claim?: { id: string; attempts: number },
  saveUsage?: () => Promise<void>,
) {
  const job = source === "job" && claim ? pendingReport(claim.id, reportId) : undefined;
  const report = await repo.findReportForProcessing(reportId);
  if (!report) job?.drop();
  if (report === null) return false;
  if (!report && source === "job") return false;
  if (!report) throw new Error(`Report ${reportId} not found`);
  const pending = job?.forReport(report);
  const skip = (status: string) => source === "job" && skipReportJob(status);
  const started = await repo.updateReportStatus(
    reportId,
    "processing",
    null,
    skip,
    [],
    source === "operator" ? checkRereadJobs : undefined,
    claim,
    claim?.id,
  );
  if (started === "missing" || started === "skipped") {
    pending?.drop();
    return started === "skipped";
  }
  const reread =
    source === "operator" && (report.status === "done" || report.status === "processing");
  const read = () => readReportFiles(report, usage, reclassify, reread, skip, pending);
  try {
    const kept = pending?.value;
    if (claim && pending && kept) {
      if (await isAccountDeleted(report.ownerUserId)) {
        pending.drop();
        return false;
      }
      await assertJobClaim("write");
      const { propose } = kept;
      await retryAfterPause(propose, (error) => {
        if (error instanceof ClaimLostError) throw error;
      });
      const saved = await finishReport(reportId, kept, pending);
      if (saved === true) {
        log.info(`process_report report=${reportId} step=save_kept job=${claim.id}`);
      }
      return Boolean(saved);
    }
    if (source === "job" && !operatorRetry && !hasPaidWork(usage)) {
      await assertReportPageLimit(report.ownerUserId, reportId, report.files);
    }
    return await claudeUser.run(report.ownerUserId, () => {
      if (reread) {
        return jobClaim.run(async () => {
          if (!(await repo.findReportStatus(reportId))) throw new ClaimLostError("missing");
          return true;
        }, read);
      }
      if (source === "operator") return read();
      return withJobRead(report.ownerUserId, usage, read, {
        operatorRetry,
        jobId: claim?.id,
        saveUsage,
      });
    });
  } catch (error) {
    if (error instanceof ClaimLostError) {
      pending?.drop();
      if (error.reportStatus === "missing") return false;
    }
    throw error;
  }
}

function storedStudyValue(
  measurement: StudyMeasurement,
  sourceUnit: string | null,
  rounded: number | null,
  unit: string | null,
  range: string | null,
) {
  if (rounded === null || measurement.value === null || !range || doubtfulRange(rounded, range)) {
    return rounded;
  }
  const text = rangeInUnit(measurement.key, String(measurement.value), sourceUnit, unit);
  if (text === null) return rounded;
  const exact = Number(text);
  return doubtfulRange(exact, range) ? exact : rounded;
}

function studyValue(measurement: StudyMeasurement): EngineValue {
  const fields = studyRangeFields(measurement);
  return {
    rawName: measurement.key,
    markerKey: measurement.key,
    value: measurement.value ?? measurement.valueText ?? "",
    ...fields,
    doubtfulRange:
      (measurement.valueText !== null && /\d/.test(measurement.printedRange ?? "")) ||
      fields.doubtfulRange,
  };
}

/** Study-only reads succeed without scores and changed page categories require explicit reclassification. */
async function readReportFiles(
  report: StoredReport,
  usage: ReportUsage,
  reclassify: boolean,
  reread: boolean,
  skip: (status: string) => boolean,
  pending?: PendingJob,
) {
  const reportId = report.id;
  const step = stepLogger(reportId);
  step("processing");

  const { lab, labFiles, studyFiles, films, unread, updates } = await sortFiles(
    report,
    usage,
    reclassify,
    reread,
  );
  step(
    "sort",
    ` files=${report.files.length} pages=${lab.length} study_files=${studyFiles.length} films=${films.length}`,
  );

  const studyFileIds = studyFiles.map(({ fileId }) => fileId);
  const completed =
    studyFiles.length || lab.length
      ? pending?.reportReads(JSON.stringify([labFiles, studyFileIds, films]))
      : undefined;
  const missing = studyFiles.filter(({ fileId }) => !completed?.studies.has(fileId));
  if (missing.length || (lab.length && (!completed?.extraction || !completed.mappings))) {
    const limit = await jobCostLimit(() => {
      const steps = lab.length ? labAllowances(lab, usage, completed) : [];
      let largest: StepUsage | undefined;
      for (const file of missing) {
        const allowance = studyAllowance(file.pages, studyStep(file, usage));
        if (!largest || stepCostCents(allowance) > stepCostCents(largest)) largest = allowance;
      }
      if (largest) steps.push(largest);
      return steps;
    });
    if (limit) throw new ReadStoppedError(limit);
  }
  const {
    studies,
    ageYears,
    labs: studyLabs,
    uncheckedStudyPages: unreadPages,
  } = await readStudyFiles(studyFiles, usage, completed?.studies ?? new Map());
  if (studyFiles.length && !studies.length && !lab.length && !films.length) {
    throw new AppError(422, readFailureMessage);
  }
  const uncheckedStudyPages = unreadPages + unread;
  const vitals = vitalValues(studies);
  const promoted = new Set(vitals.map(({ markerKey }) => markerKey));
  const measurements = studies.flatMap((study) => {
    const remaining = study.measurements.filter(
      ({ key, value }) => value === null || !promoted.delete(key),
    );
    return [...remaining, ...(study.repeats ?? [])].map(studyValue);
  });
  const performedAt = studies.flatMap((study) => study.performedAt ?? []).sort()[0];
  step("studies", ` studies=${studies.length} vitals=${vitals.length}`);

  const read =
    lab.length > 0 || vitals.length > 0
      ? await readReport(reportId, lab, report, usage, {
          vitals,
          measurements,
          uncheckedStudyPages,
          ageYears,
          performedAt,
          hasStudies: studies.length + films.length > 0,
          pageFiles: labFiles,
          completed,
          onMissingAge: pending?.onMissingAge,
        })
      : undefined;
  const collectedAt = read?.extraction.collectedAt ?? performedAt ?? null;
  const profile =
    read?.profile ??
    engineProfile(report, collectedAt ?? new Date().toISOString().slice(0, 10), ageYears);
  const assessment =
    read ??
    (profile && studies.length > 0
      ? assessReport({ profile, values: [], measurements, uncheckedStudyPages })
      : undefined);
  const verdict = assessment?.output.verdict ?? uncheckedVerdict(uncheckedStudyPages);
  const filmOf = attachFilms(studies, films);
  const studyIds = completed?.studyIds ?? [];
  const studyRows = studies.map((study, index) => {
    const statuses = profile ? assessMeasurements(study.measurements.map(studyValue), profile) : [];
    return {
      study: {
        id: (studyIds[index] ??= randomUUID()),
        reportId,
        kind: study.kind,
        bodyRegion: study.bodyRegion,
        findingsText: study.findingsText,
        impressionText: study.impressionText,
        familyHistory: study.familyHistory,
        specimen: study.specimen,
        adequacy: study.adequacy,
        resultText: study.resultText,
        performedAt: study.performedAt,
        signedBy: study.signedBy,
        reportFileId: study.reportFileId,
        pageIndex: study.pageIndex,
        filmFileId: filmOf.get(study) ?? null,
      },
      measurements: study.measurements.flatMap((measurement, i) => {
        if (vitals.some((vital) => vital.markerKey === measurement.key)) return [];
        const result = statuses[i];
        const status = result?.status;
        const flagged = status === "optimal" && read?.flaggedKeys.has(measurement.key);
        const converted = typeof result?.value === "number" ? result.value : undefined;
        const rounded = converted ?? measurement.value;
        const unit = converted === undefined ? measurement.unit : (result?.unit ?? null);
        const sourceUnit =
          converted === undefined ? measurement.unit : (studyRangeFields(measurement).unit ?? null);
        const printedRange = rangeInUnit(
          measurement.key,
          measurement.printedRange,
          sourceUnit,
          unit,
          measurement.value,
        );
        return [
          {
            key: measurement.key,
            value: storedStudyValue(measurement, sourceUnit, rounded, unit, printedRange),
            valueText: sizeInUnit(measurement.key, measurement.valueText, rounded),
            unit,
            printedRange,
            status: status && status !== "unknown" && !flagged ? status : null,
          },
        ];
      }),
    };
  });

  const markers = read ? [...read.markerRows, ...read.derivedRows] : [];
  const scored = read?.hasLab ? read : undefined;
  if (reread) {
    const previous = await repo.findReportSections(reportId);
    if (!previous) throw new ClaimLostError("missing");
    if (
      (previous.markers > 0 && markers.length === 0) ||
      (previous.studies > 0 && studyRows.length === 0) ||
      (previous.hasCollectionDate && collectedAt === null) ||
      (previous.hasScore && !scored) ||
      (previous.hasNarrative && !scored?.narrative)
    ) {
      throw new AppError(422, readFailureMessage);
    }
  }

  const labOf = fileLabs(lab, labFiles, read?.extraction.lab?.name, studyLabs);
  const fileUpdates = [...new Set([...labOf.keys(), ...updates.keys()])].map((id) => ({
    id,
    ...(labOf.has(id) && { labName: labOf.get(id) ?? null }),
    ...updates.get(id),
  }));
  const current: Visit = {
    date: collectedAt ?? report.createdAt.toISOString().slice(0, 10),
    labName: read?.extraction.lab?.name ?? null,
    markers: markers.flatMap(
      ({ markerKey, value, valueText, unit, status, calibratedLow, calibratedHigh }) =>
        markerKey
          ? [{ markerKey, value, valueText, unit, status, calibratedLow, calibratedHigh }]
          : [],
    ),
    studies: studyRows.map(({ study, measurements }) => ({
      id: study.id,
      kind: study.kind,
      bodyRegion: study.bodyRegion ?? null,
      performedAt: study.performedAt ?? null,
      labName: labOf.get(study.reportFileId) ?? null,
      impression: study.impressionText ?? null,
      findings: study.findingsText ?? null,
      adequacy: study.adequacy ?? null,
      result: study.resultText ?? null,
      measurements: measurements.map(({ key, value, valueText, unit, status }) => ({
        key,
        value: value ?? null,
        valueText,
        unit: unit ?? null,
        status,
      })),
    })),
  };
  const patterns = scored?.output.patterns ?? [];
  const dated = { id: reportId, createdAt: report.createdAt, date: current.date };
  const propose = proposeLinks.bind(null, report.ownerUserId, report.profileId, dated, current);
  const build = async (first?: Parameters<typeof engineFindings>[1]) => {
    const earlier = await findEarlierVisits(report.profileId, reportId, current.date);
    if (!first) await propose();
    const { later, typicalGap } = await loadLaterVisits(report.profileId, reportId, current.date);
    const built = buildFindings(current, earlier, patterns, later, typicalGap);
    const {
      findings: drafts,
      doctorQuestions,
      headline,
    } = first ? restoreMissingRisks(current, first.drafts, built) : built;
    const usesOtherReports =
      !first &&
      pending !== undefined &&
      (earlier.length > 0 || later.length > 0) &&
      JSON.stringify(drafts) !== JSON.stringify(buildFindings(current, [], patterns).findings);
    const described = first
      ? engineFindings(drafts, first)
      : await describeFindings(
          reportId,
          drafts,
          current,
          usage.findings,
          usesOtherReports,
          pending,
        );
    const restored = restoreReportFindings(
      current,
      described,
      doctorQuestions,
      later,
      typicalGap,
      assessment?.readings,
    );
    const ranked = rankReportFindings(
      restored.findings,
      restored.doctorQuestions,
      restored.restoredQuestions,
    );
    step(
      "findings",
      ` drafts=${drafts.length} kept=${ranked.findings.length} earlier=${earlier.length} later=${later.length}`,
    );
    const historyIds = [...new Set([...earlier, ...later].map((visit) => visit.reportId))];
    return { drafts, findings: described, ranked, headline, historyIds };
  };
  let result = await build();
  const title = ruleTitle({
    markerCount: countMarkers(markers),
    markerDate: collectedAt,
    studies: studyRows.map(({ study }) => study),
    uploadDate: report.createdAt.toISOString().slice(0, 10),
  });
  const emptyFiles = emptyResultFiles(labFiles, read?.markerFiles, studyFiles, studies);
  const persist = ({ ranked, headline, historyIds }: typeof result) =>
    repo.saveReportResult(
      reportId,
      {
        title,
        birth: read?.birth,
        labName: read?.extraction.lab?.name ?? null,
        collectedAt,
        reportedAt: read?.extraction.reportedAt ?? null,
        dateAmbiguous: Boolean(
          read?.extraction.dateAmbiguous &&
          (read.extraction.collectedAt || read.extraction.reportedAt),
        ),
        score: scored ? Math.round(scored.output.score.overall) : null,
        tier: scored ? scored.output.score.tier : null,
        coverage: scored ? Math.round(scored.output.score.coverage.pct) : null,
        verdict,
        patterns: scored ? scored.output.patterns : [],
        doctorQuestions: ranked.doctorQuestions,
        narrative: scored?.narrative ? withHeadline(scored.narrative, headline) : null,
        narrativeStatus: scored?.narrativeStatus ?? null,
      },
      markers,
      read?.suggestions ?? [],
      read?.followUpRows ?? [],
      studyRows,
      ranked.findings.map((finding, rank) => ({ ...finding, reportId, rank })),
      fileUpdates,
      skip,
      pending?.jobId,
      removeDetectedLinks,
      historyIds,
      emptyFiles,
    );
  const save = async () => {
    const saved = await persist(result);
    if (saved !== "stale") return saved;
    pending?.findings.drop();
    result = await build(result);
    const retried = await persist(result);
    if (retried === "stale") throw new Error("Report history changed during save");
    return retried;
  };
  const saved = await finishReport(reportId, { propose, save }, pending);
  if (saved === "skipped") return true;
  if (!saved) {
    step("discarded");
    return false;
  }
  step("save", ` studies=${studyRows.length}`);
  return true;
}

export const readFailureMessage = "We could not read this report. Try again in a few minutes.";

/** Expose only user-facing errors so provider and billing details stay private. */
export async function failReport(
  reportId: string,
  error: unknown,
  claim?: { id: string; attempts: number },
  source: "worker" | "retention" = "worker",
) {
  if (claim) discardReportSave(claim.id, reportId);
  const message =
    error instanceof AppError || error instanceof ReadStoppedError
      ? error.message
      : readFailureMessage;
  const result = await repo.updateReportStatus(
    reportId,
    "failed",
    message,
    source === "retention" ? (status) => status !== "paused" : isDone,
    [reportId],
    undefined,
    claim,
    undefined,
    {
      message: isPdfTrimFailure(error) ? pdfTrimFailureMessage : trimFailureMessage,
      requireExpired: source === "retention",
    },
  );
  if (result === "dropped") await drainStorageDeletions();
  if (result === "missing") await refundReport(reportId, claim);
}

function isDone(status: string | undefined) {
  return status === "done";
}

export async function reportReadState(reportId: string): Promise<"missing" | "done" | "pending"> {
  const status = await repo.findReportStatus(reportId);
  if (status === undefined) return "missing";
  return isDone(status) ? "done" : "pending";
}

export async function pauseReport(reportId: string, claim?: { id: string; attempts: number }) {
  const result = await repo.updateReportStatus(reportId, "paused", null, skipReportJob);
  if (result === "missing") await refundReport(reportId, claim);
}
