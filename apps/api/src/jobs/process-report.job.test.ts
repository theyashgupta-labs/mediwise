import Anthropic from "@anthropic-ai/sdk";
import type { Visit } from "@mediwise/engine";
import type { ExtractedReport } from "@mediwise/shared";
import { createHash, createHmac } from "node:crypto";
import { setTimeout as schedule } from "node:timers";
import sharp from "sharp";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { trimFailureMessage } from "../common/problem-copy.js";
import { env } from "../config/env.js";
import { keepPdfPages } from "../lib/pdf-pages.js";
import { pdfPageCount, pdfPageTexts } from "../lib/poppler.js";
import { readPages, reportUsage } from "../modules/extraction/index.js";
import { processReport } from "../modules/reports/index.js";
import { userDailyCostCapCents } from "../modules/spend/index.js";
import type { JobClaim } from "./jobs.repo.js";
import {
  failProcessReport,
  handleProcessReport,
  pauseProcessReport,
} from "./process-report.job.js";
import { startWorker } from "./worker.js";

const reportId = "0b8f7a52-2a4e-4f3c-9d5e-6f1a2b3c4d5e";
/** Builds a valid PDF with one Courier text line per entry, one page per array, so poppler reads it like a lab PDF. */
function textPdf(pages: string[][]) {
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Kids[${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}]/Count ${pages.length}>>`,
    "<</Type/Font/Subtype/Type1/BaseFont/Courier>>",
  ];
  for (const lines of pages) {
    const stream = `BT /F1 9 Tf 30 800 Td 11 TL ${lines.map((line) => `(${line}) Tj T*`).join(" ")} ET`;
    objects.push(
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F1 3 0 R>>>>/Contents ${objects.length + 2} 0 R>>`,
      `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    );
  }
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

const labPage = [
  "  Test Name                       Result     Unit      Bio.Ref.Range",
  "  HIGH SENSITIVITY C-REACTIVE     0.78       mg/L      0.1-10 mg/l",
  "  PROTEIN (HS-CRP)                                     < 1 mg/L = Low risk",
  "  Haemoglobin                     13.47      g/dL      12-15",
  "  TSH levels in infants and children",
  "  Cord blood         2.2 to 10.7",
];
const idPage = [
  "UNIQUE IDENTIFICATION AUTHORITY OF INDIA   Government of India   Aadhaar   1234 5678 9012",
  "This card is proof of identity of the card holder named above, not of citizenship.",
];
const xrayPage = [
  "  X-RAY CHEST PA   Both lung fields are clear. Heart size is normal. No bony injury seen.",
  "  IMPRESSION: No Abnormality Detected",
];
const papPage = [
  "  CYTOLOGY   Specimen type   Cervical smear",
  "  General consideration   Negative for Intraepithelial Lesion or Malignancy",
  "  Impression   Atrophy with inflammation",
];
const secondPanel = [...labPage, "Second panel"];
const secondPanels = {
  single: textPdf([secondPanel]),
  other: textPdf([secondPanel, ["Invoice", "Total 100"]]),
  imaging_report: textPdf([secondPanel, xrayPage]),
};
const pdfs = {
  lab: textPdf([labPage]),
  labWithId: textPdf([labPage, idPage]),
  labWithTwoIds: textPdf([labPage, idPage, idPage]),
  labWithXray: textPdf([labPage, xrayPage]),
  labWithPap: textPdf([labPage, papPage]),
  cyst: textPdf([["ULTRASOUND PELVIS", "Impression: Simple cyst in the left ovary."]]),
  noMass: textPdf([["ULTRASOUND PELVIS", "Impression: No adnexal mass."]]),
  xrayWithFilm: textPdf([xrayPage, ["Film"]]),
  xrayWithTwoFilms: textPdf([xrayPage, ["Film A"], ["Film B"]]),
};
const labPdf = pdfs.lab;
const hundredPages = textPdf(Array.from({ length: 100 }, () => labPage));

await pdfPageCount(hundredPages);
for (const data of [...Object.values(pdfs), ...Object.values(secondPanels)]) {
  await pdfPageCount(data);
  await readPages({ mime: "application/pdf", data });
}
await pdfPageTexts(await keepPdfPages(pdfs.labWithId, [0]));
await readPages({ mime: "application/pdf", data: await keepPdfPages(pdfs.labWithTwoIds, [0, 1]) });

const extraction: ExtractedReport = {
  lab: { name: "Sunrise Diagnostics", location: "Pune" },
  patient: { name: "Asha Verma", ageYears: 37, sex: "F" },
  collectedAt: "2024-03-10",
  reportedAt: "2024-03-11",
  markers: [
    {
      rawName: "Haemoglobin",
      value: 13.47,
      unit: "g/dL",
      referenceText: "12 - 15",
      pageIndex: 0,
    },
    { rawName: "Sugar (F)", value: 92.5, unit: "mg/dL", pageIndex: 0 },
    { rawName: "TSH Ultra 3rd Gen", value: 2.13, unit: "mg/dL", pageIndex: 1 },
    { rawName: "Mystery Factor", value: 7.77, unit: "U", pageIndex: 1 },
    { rawName: "Urine Glucose", value: "Negative", pageIndex: 2 },
    { rawName: "Hemoglobin", value: 13.47, unit: "g/dL", pageIndex: 2 },
    {
      rawName: "Total Cholesterol",
      value: 5.21,
      unit: "mmol/L",
      referenceText: "< 5.17",
      pageIndex: 1,
    },
    { rawName: "Protein", value: "Absent", pageIndex: 2 },
  ],
};

type StoredFile = {
  id: string;
  storagePath: string;
  mime: string;
  sha256: string | null;
  pageClasses: string[] | null;
  skipReason: string | null;
};

const edge = vi.hoisted(() => ({
  create: vi.fn(),
  logs: [] as string[],
  saved: [] as unknown[][],
  saveResult: vi.fn<() => Promise<true | "duplicate">>(),
  downloads: 0,
  onDownload: vi.fn<() => Promise<void>>(),
  claimJob: vi.fn(),
  renewalUnavailable: false,
  lostUsage: [] as number[],
  job: { id: "worker-job", attempts: 0, status: "running", outputTokens: 0 },
  ledger: [] as number[],
  statuses: [] as unknown[][],
  objects: new Map<string, Buffer>(),
  files: [] as StoredFile[],
  holders: [] as { sha256: string; status: "processing" | "done" }[],
  fileUpdates: [] as unknown[][],
  uploads: [] as [string, Buffer][],
  deleteDuringUpload: false,
  queued: [] as string[],
  reserved: new Set<string>(),
  removed: [] as string[],
  deleted: false,
  status: "queued",
  credits: { balance: 1, held: 0 },
  dateOfBirth: "1986-05-20" as string | null,
  earlier: [] as Visit[],
  note: null as string | null,
  visits: new Map<string, Visit>(),
  near: [] as { id: string; date: string; createdAt: Date }[],
  links: [] as { earlierReportId: string; laterReportId: string; kind: string }[],
}));

const pdfCache = vi.hoisted(() => {
  function cache<T>(copy: (value: Awaited<T>) => T) {
    const results = new Map<string, Promise<T>>();
    return function wrap<Args extends unknown[]>(
      read: (data: Buffer, ...args: Args) => Promise<T>,
    ) {
      return async (data: Buffer, ...args: Args) => {
        const key = data.toString("base64") + ":" + JSON.stringify(args);
        const cached = results.get(key);
        if (cached) return copy(await cached);
        const pending = read(data, ...args);
        results.set(key, pending);
        try {
          const value = await pending;
          if (value === undefined || value === 0) results.delete(key);
          return copy(value);
        } catch (error) {
          results.delete(key);
          throw error;
        }
      };
    };
  }
  return {
    count: cache<number>((count) => count),
    texts: cache<(string | null)[] | undefined>((texts) => texts?.slice()),
    page: cache<Buffer>((page) => Buffer.from(page)),
    header: cache<Buffer>((header) => Buffer.from(header)),
    trim: cache<Buffer>((pdf) => Buffer.from(pdf)),
  };
});

vi.mock("../lib/poppler.js", async (importOriginal) => {
  const pdf = await importOriginal<typeof import("../lib/poppler.js")>();
  const header = pdfCache.header(pdf.renderPdfHeader);
  return {
    ...pdf,
    pdfPageCount: pdfCache.count(pdf.pdfPageCount),
    pdfPageTexts: pdfCache.texts(pdf.pdfPageTexts),
    renderPdfPage: pdfCache.page(pdf.renderPdfPage),
    renderPdfHeader: (data: Buffer, page = 0) => header(data, page),
  };
});
vi.mock("../lib/pdf-pages.js", async (importOriginal) => {
  const pdf = await importOriginal<typeof import("../lib/pdf-pages.js")>();
  return { ...pdf, keepPdfPages: pdfCache.trim(pdf.keepPdfPages) };
});
vi.mock("../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/anthropic.js")>()),
  anthropic: { messages: { create: edge.create } },
}));
vi.mock("../modules/spend/spend.repo.js", () => ({
  hasParkedJobs: async () => false,
  deleteUsageEstimate: vi.fn(),
  insertLostUsage: async (_owner: string, tokens: { outputTokens: number; estimate?: true }) => {
    if (tokens.estimate) return;
    edge.lostUsage.push(tokens.outputTokens);
  },
  listUserJobsLastDay: async () => [],
  listUserJobsLast30Days: async () => [],
  listUserQuestionsLast30Days: async () => [],
  listJobsThisMonth: async () => [],
  listQuestionsThisMonth: async () => [],
  findPurchasesThisMonth: async () => ({}),
  resumeParkedJobs: async () => 0,
}));
vi.mock("../modules/admin/admin.repo.js", () => ({
  countRecentReads: async () => ({ failed: 0, total: 0 }),
  findQueue: async () => ({ depth: 0, oldestAt: null }),
  listAbandonedReportIds: async () => [],
}));
vi.mock("../modules/retention/retention.repo.js", () => ({
  listExpiredReports: async () => [],
  listUncheckedReports: async () => [],
  deleteExpiredStoppedUploads: async () => 0,
  deleteFinishedJobs: async () => 0,
  blankJobErrors: async () => 0,
  deleteClearedQuestions: async () => 0,
  deleteDeletionLogRows: async () => 0,
  deleteOldDrafts: async () => 0,
  deleteEmptyFailures: async () => 0,
}));
vi.mock("./jobs.repo.js", () => {
  const current = ({ id, attempts }: JobClaim) =>
    edge.job.id === id && edge.job.attempts === attempts && edge.job.status === "running";
  const write = (claim: JobClaim, patch: Partial<typeof edge.job>) => {
    if (!current(claim)) return false;
    Object.assign(edge.job, patch);
    return true;
  };
  return {
    claimJob: edge.claimJob,
    renewClaim: async (claim: JobClaim) => {
      if (edge.renewalUnavailable && claim.attempts < edge.job.attempts) {
        throw new Error("Renewal unavailable");
      }
      return current(claim);
    },
    finishPausedJob: async (id: string) => {
      if (id === edge.job.id && edge.job.status === "paused_budget") edge.job.status = "done";
    },
    saveJobUsage: async (claim: JobClaim, patch: Partial<typeof edge.job>) =>
      Number(write(claim, patch)),
    updateJob: async (claim: JobClaim, patch: Partial<typeof edge.job>) => write(claim, patch),
  };
});
vi.mock("../modules/storage-deletions/storage-deletions.repo.js", () => ({
  hasQueuedDeletion: async (path: string) => edge.reserved.has(path) || edge.queued.includes(path),
  queueStorageDeletion: async (path: string, { reserve = false, untrimmed = false } = {}) => {
    if (untrimmed) return;
    if (reserve) return edge.reserved.add(path);
    edge.reserved.delete(path);
    edge.queued.push(path);
  },
  releaseReservation: async (path: string) => {
    if (edge.reserved.delete(path)) edge.queued.push(path);
  },
  listRemovablePaths: async (after?: string) => (after ? [] : edge.queued.slice(0, 1000)),
  finishDeletions: async () => {},
}));
vi.mock("../lib/storage.js", () => ({
  download: async (path: string) => {
    edge.downloads++;
    await edge.onDownload();
    const data = edge.objects.get(path);
    if (!data) throw new Error(`No object at ${path}`);
    return Buffer.from(data);
  },
  upload: async (path: string, data: Buffer) => {
    if (edge.deleteDuringUpload) edge.files.length = 0;
    edge.uploads.push([path, Buffer.from(data)]);
    edge.objects.set(path, Buffer.from(data));
  },
  remove: async (paths: string[]) => {
    edge.removed.push(...paths);
    paths.forEach((path) => edge.objects.delete(path));
  },
}));
vi.mock("../middleware/logger.js", () => ({
  errorMessage: String,
  log: {
    warn: (...args: unknown[]) => edge.logs.push(args.join(" ")),
    info: (...args: unknown[]) => edge.logs.push(args.join(" ")),
    error: (...args: unknown[]) => edge.logs.push(args.join(" ")),
  },
}));
vi.mock("../db/deleted-accounts.js", () => ({ isAccountDeleted: async () => false }));
vi.mock("../modules/credits/credits.repo.js", () => ({
  debitReportCredit: async (
    _id: string,
    isHeld: (held: number) => boolean,
    _balance: unknown,
    skip: (status: string) => boolean,
  ) => {
    if (skip(edge.status)) return "skipped";
    if (edge.deleted) return "deleted";
    if (isHeld(edge.credits.held)) return true;
    if (edge.credits.balance < 1) return false;
    edge.ledger.push(-1);
    edge.credits.balance--;
    edge.credits.held--;
    return true;
  },
  refundReportCredit: async () => {
    if (edge.credits.held >= 0) return;
    edge.ledger.push(1);
    edge.credits.balance++;
    edge.credits.held++;
  },
}));
vi.mock("../modules/reports/reports.repo.js", () => ({
  findReportStatus: async () => edge.status,
  findReportSections: async () => ({
    markers: 1,
    studies: 0,
    hasCollectionDate: false,
    hasNarrative: false,
    hasScore: true,
  }),
  findReportForProcessing: async (id: string) => ({
    id,
    status: edge.status,
    profileId: "profile-1",
    ownerUserId: "owner-1",
    createdAt: new Date("2024-03-12T10:00:00Z"),
    dateOfBirth: edge.dateOfBirth,
    sex: "female",
    ancestry: "south_asian",
    note: edge.note,
    files: [...edge.files],
  }),
  listProfileFileHashes: async () =>
    edge.holders.filter((row) => row.status === "done").map((row) => row.sha256),
  swapReportFile: async (
    _owner: string,
    id: string,
    oldPath: string,
    file: Partial<StoredFile>,
  ) => {
    const row = edge.files.find((f) => f.id === id && f.storagePath === oldPath);
    if (!row) return false;
    edge.fileUpdates.push([id, file]);
    Object.assign(row, file);
    edge.reserved.delete(row.storagePath);
    edge.queued.push(oldPath);
    return true;
  },
  dropReportFile: async (id: string, path: string) => {
    const row = edge.files.find((file) => file.id === id && file.storagePath === path);
    if (!row || row.skipReason) return false;
    const update = { skipReason: "identity", pageClasses: null };
    edge.fileUpdates.push([id, update]);
    Object.assign(row, update);
    edge.queued.push(path);
    return true;
  },
  updateReportFile: async (id: string, file: { skipReason?: string }) => {
    edge.fileUpdates.push([id, file]);
    const row = edge.files.find((f) => f.id === id);
    if (row && file.skipReason) edge.queued.push(row.storagePath);
    return !!row;
  },
  updateReportStatus: (
    id: string,
    status: string,
    error: string | null,
    skip: (status: string) => boolean,
    refundIds: string[] = [],
  ) => {
    if (skip(edge.status)) return Promise.resolve("skipped");
    edge.status = status;
    edge.statuses.push(error ? [id, status, error] : [id, status]);
    if (refundIds.includes(id) && edge.credits.held < 0) {
      edge.ledger.push(1);
      edge.credits.balance++;
      edge.credits.held++;
    }
    return Promise.resolve("updated");
  },
  saveReportResult: async (...args: unknown[]) => {
    const skip = args[8] as (status: string) => boolean;
    if (skip(edge.status)) return "skipped";
    const result = await edge.saveResult();
    if (result === "duplicate") {
      for (const file of edge.files) {
        if (file.skipReason) continue;
        file.skipReason = "duplicate";
        edge.queued.push(file.storagePath);
      }
    } else {
      edge.saved.push(args);
      edge.status = "done";
    }
    return result;
  },
}));

vi.mock("../modules/findings/findings.repo.js", () => ({
  findEarlierVisits: async () => edge.earlier,
  findVisits: async (ids: string[]) =>
    new Map(
      ids.flatMap((id) => {
        const visit = edge.visits.get(id);
        return visit ? [[id, { profileId: "profile-1", patterns: [], visit }] as const] : [];
      }),
    ),
  findVisit: async (id: string) => {
    const visit = edge.visits.get(id);
    return visit && { profileId: "profile-1", patterns: [], visit };
  },
}));
vi.mock("../modules/links/links.repo.js", () => ({
  listNearReports: async () => edge.near,
  listReportsAfter: async () => [],
  listVisitDates: async () => [],
  insertDetectedLinks: async (_owner: string, rows: typeof edge.links) => edge.links.push(...rows),
  listLinks: async (reportId: string) =>
    edge.links.map((link, index) => ({
      ...link,
      id: `link-${index}`,
      createdBy: "detector",
      state: "proposed",
      other: { id: link.earlierReportId === reportId ? link.laterReportId : link.earlierReportId },
    })),
}));

function compact({ lab, patient, collectedAt, reportedAt, markers }: ExtractedReport) {
  const panels: { name: string | null; rows: unknown[][] }[] = [];
  for (const marker of markers) {
    const name = marker.panel ?? null;
    if (panels.at(-1)?.name !== name) panels.push({ name, rows: [] });
    panels
      .at(-1)
      ?.rows.push([
        marker.rawName,
        marker.value,
        marker.unit ?? null,
        marker.referenceText ?? null,
        marker.pageIndex + 1,
      ]);
  }
  return { labName: lab?.name, age: patient?.ageYears, collectedAt, reportedAt, panels };
}

const read = (usage = reportUsage()) => handleProcessReport({ reportId }, usage);

function toolUse(name: string, input: unknown) {
  return {
    content: [{ type: "tool_use", id: "toolu_1", name, input }],
    stop_reason: "tool_use",
    usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 50 },
  };
}

const mappings = {
  mappings: [
    { index: 1, markerKey: "glucose_fasting" },
    { index: 2, markerKey: "tsh" },
    { index: 3, markerKey: null },
    { index: 7, markerKey: "urine_protein" },
  ],
};

const narrative = {
  sections: [
    {
      heading: "The headline",
      sentences: [
        { text: "2 of 3 markers sit in your calibrated ranges.", markerKeys: [] },
        {
          text: "Total cholesterol is the one to move first.",
          markerKeys: ["total_cholesterol"],
        },
        { text: "Markers that we could not check: 4.", markerKeys: [] },
      ],
    },
    {
      heading: "What stands out",
      sentences: [{ text: "Total cholesterol is above range.", markerKeys: ["total_cholesterol"] }],
    },
    {
      heading: "What looks good",
      sentences: [{ text: "Haemoglobin is optimal.", markerKeys: ["hemoglobin"] }],
    },
    {
      heading: "What to do next",
      sentences: [{ text: "Retest cholesterol in 3 months.", markerKeys: ["total_cholesterol"] }],
    },
  ],
};

function addFile(index: number, data: Buffer, mime = "application/pdf") {
  const storagePath = `alice/${reportId}/${index}.${mime === "application/pdf" ? "pdf" : "jpg"}`;
  edge.objects.set(storagePath, data);
  const file: StoredFile = {
    id: `file-${index}`,
    storagePath,
    mime,
    sha256: null,
    pageClasses: null,
    skipReason: null,
  };
  edge.files.push(file);
  return file;
}

const classified = (...pages: string[]) => toolUse("classify_pages", { pages });

const draft = {
  sentences: narrative.sections.flatMap(({ heading, sentences }) =>
    sentences.map(({ text, markerKeys }) => ({ section: heading, text, citedKeys: markerKeys })),
  ),
};

/** Fire retry pauses immediately so real PDF and image work can use the test time. */
function scheduleJobTimer(callback: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) {
  return schedule(callback, ms === 1000 || ms === 2000 ? 0 : ms, ...args);
}

beforeEach(() => {
  vi.stubGlobal("setTimeout", scheduleJobTimer);
  edge.create.mockReset();
  edge.logs.length = 0;
  edge.saved.length = 0;
  edge.saveResult.mockReset().mockResolvedValue(true);
  edge.downloads = 0;
  edge.onDownload.mockReset();
  edge.renewalUnavailable = false;
  edge.lostUsage.length = 0;
  edge.ledger.length = 0;
  edge.statuses.length = 0;
  edge.objects.clear();
  edge.files.length = 0;
  edge.holders.length = 0;
  edge.fileUpdates.length = 0;
  edge.uploads.length = 0;
  edge.removed.length = 0;
  edge.deleteDuringUpload = false;
  edge.queued.length = 0;
  edge.reserved.clear();
  edge.deleted = false;
  edge.status = "queued";
  edge.credits = { balance: 1, held: 0 };
  edge.dateOfBirth = "1986-05-20";
  edge.earlier = [];
  edge.note = null;
  edge.visits.clear();
  edge.near.length = 0;
  edge.links.length = 0;
  addFile(0, labPdf);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test("parking a refunded job again keeps the report failed with its original error", async () => {
  edge.status = "failed";
  edge.statuses.push([reportId, "failed", trimFailureMessage]);

  await pauseProcessReport({ reportId }, { id: "job-1", attempts: 2 });

  expect(edge.statuses.at(-1)).toEqual([reportId, "failed", trimFailureMessage]);
  expect(edge.credits).toEqual({ balance: 1, held: 0 });
});

test("pausing an existing report keeps its credit held", async () => {
  edge.credits = { balance: 0, held: -1 };
  await pauseProcessReport({ reportId });
  expect(edge.statuses).toEqual([[reportId, "paused"]]);
  expect(edge.credits).toEqual({ balance: 0, held: -1 });
});

test("a report is extracted, mapped, scored, narrated and written in one save", async () => {
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings))
    .mockResolvedValueOnce(toolUse("write_narrative", draft));

  const usage = reportUsage();
  await read(usage);

  expect(usage.extract).toMatchObject({
    model: "claude-haiku-5-5",
    inputTokens: 1000,
    cachedInputTokens: 50,
    outputTokens: 200,
  });
  expect(usage.map).toMatchObject({ model: "claude-sonnet-5-5", inputTokens: 1000 });
  expect(usage.narrative).toMatchObject({
    model: "claude-haiku-5-5",
    inputTokens: 1000,
    cachedInputTokens: 50,
    outputTokens: 200,
  });
  expect(usage.classify).toMatchObject({ model: "claude-haiku-5-5", inputTokens: 1000 });
  const [, extractCall, mapCall, narrativeCall] = edge.create.mock.calls.map(
    ([request]) => request as { model: string; thinking: unknown; system: unknown[] },
  );
  expect(extractCall).toMatchObject({ model: "claude-haiku-5-5", thinking: { type: "disabled" } });
  expect(extractCall?.system).toMatchObject([{ cache_control: { type: "ephemeral" } }]);
  expect(mapCall).toMatchObject({ model: "claude-sonnet-5-5" });
  expect(narrativeCall).toMatchObject({
    model: "claude-haiku-5-5",
    thinking: { type: "disabled" },
  });
  expect(edge.statuses).toEqual([[reportId, "processing"]]);
  const [[id, report, markers, suggestions, followUps]] = edge.saved as [
    [string, Record<string, unknown>, Record<string, unknown>[], unknown[], unknown[]],
  ];
  expect(id).toBe(reportId);
  expect(report).toMatchObject({
    labName: "Sunrise Diagnostics",
    collectedAt: "2024-03-10",
    reportedAt: "2024-03-11",
    tier: expect.any(String),
    verdict: expect.any(String),
    patterns: expect.any(Array),
    doctorQuestions: expect.any(Array),
    narrative,
    narrativeStatus: "done",
  });
  expect(Number.isInteger(report.score)).toBe(true);
  expect(markers.map((row) => [row.rawName, row.markerKey])).toEqual([
    ["Haemoglobin", "hemoglobin"],
    ["Sugar (F)", "glucose_fasting"],
    ["TSH Ultra 3rd Gen", null],
    ["Mystery Factor", null],
    ["Urine Glucose", "urine_glucose"],
    ["Total Cholesterol", "total_cholesterol"],
    ["Protein", "urine_protein"],
  ]);
  expect(markers[0]).toMatchObject({
    value: 13.47,
    labRangeLow: 12,
    labRangeHigh: 15,
    note: "13.47 g/dL",
  });
  expect(markers[0]?.status).not.toBeNull();
  expect(markers[4]).toMatchObject({ value: null, valueText: "Negative", status: null });
  expect(markers[5]).toMatchObject({ value: 201, unit: "mg/dL" });
  expect(suggestions).toEqual([
    {
      reportMarkerId: markers[1]?.id,
      rawName: "Sugar (F)",
      unit: "mg/dL",
      suggestedMarkerKey: "glucose_fasting",
    },
    {
      reportMarkerId: markers[6]?.id,
      rawName: "Protein",
      unit: null,
      suggestedMarkerKey: "urine_protein",
    },
  ]);
  const mapRequest = edge.create.mock.calls[2]?.[0] as {
    messages: { content: { text: string }[] }[];
  };
  const printed = mapRequest.messages[0]?.content[0]?.text ?? "";
  expect(printed).toContain('"rawName":"Mystery Factor"');
  expect(printed).not.toContain("Haemoglobin");
  expect(printed).not.toContain("7.77");
  expect(followUps.length).toBeGreaterThan(0);
  expect(followUps[0]).toMatchObject({ reportId, rank: expect.any(Number) });
});

async function readWithAge(age: string, collectedAt: string) {
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(
      toolUse("record_extraction", { ...compact(extraction), age, collectedAt }),
    )
    .mockResolvedValueOnce(toolUse("map_markers", mappings))
    .mockResolvedValueOnce(toolUse("write_narrative", draft));
  await read();
  return /Person: (\d+) years/.exec(JSON.stringify(edge.create.mock.calls[3]?.[0]))?.[1];
}

test("a profile without a date of birth gets the collection date minus the printed years, months and days", async () => {
  edge.dateOfBirth = null;

  const engineAge = await readWithAge("24 Y 8 M 21 D /M", "2024-01-13");

  expect(edge.saved[0]?.[1]).toMatchObject({
    birth: { dateOfBirth: "1999-04-22", approximate: true },
  });
  expect(engineAge).toBe("24");
});

test("a report that prints only years fills an approximate date of birth, clamped to the month end", async () => {
  edge.dateOfBirth = null;

  const engineAge = await readWithAge("47 Y /F", "2024-02-29");

  expect(edge.saved[0]?.[1]).toMatchObject({
    birth: { dateOfBirth: "1977-02-28", approximate: true },
  });
  expect(engineAge).toBe("47");
});

test("a date of birth already on the profile is kept and scores the report", async () => {
  edge.dateOfBirth = "1999-08-21";

  const engineAge = await readWithAge("24 Y 8 M 21 D /M", "2024-01-13");

  expect(edge.saved[0]?.[1]).toMatchObject({ birth: undefined });
  expect(engineAge).toBe("24");
});

test("every Claude call of a worker read names the owner by a salted hash, never by the raw id", async () => {
  env.ANTHROPIC_USER_SALT = "test-salt-0123456789";
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings))
    .mockResolvedValueOnce(toolUse("write_narrative", draft));

  await read().finally(() => (env.ANTHROPIC_USER_SALT = undefined));

  const hashed = createHmac("sha256", "test-salt-0123456789").update("owner-1").digest("hex");
  const users = edge.create.mock.calls.map(
    ([request]) => (request as { metadata?: { user_id: string } }).metadata?.user_id,
  );
  expect(users).toEqual([hashed, hashed, hashed, hashed]);
  expect(JSON.stringify(edge.create.mock.calls)).not.toContain("owner-1");
});

test("a narrative rejected twice leaves the report done with narrative status failed", async () => {
  const unknownKey = structuredClone(draft);
  unknownKey.sentences.find(({ section }) => section === "What stands out")!.citedKeys = [
    "ldl_cholesterol",
  ];
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings))
    .mockResolvedValue(toolUse("write_narrative", unknownKey));

  await read();

  expect(edge.create).toHaveBeenCalledTimes(5);
  const [[, report]] = edge.saved as [[string, Record<string, unknown>]];
  expect(report).toMatchObject({ narrative: null, narrativeStatus: "failed" });
});

test("a narrative call that throws leaves the report done without a narrative", async () => {
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings))
    .mockRejectedValueOnce(new Error("overloaded"));

  await read();

  const [[, report]] = edge.saved as [[string, Record<string, unknown>]];
  expect(report).toMatchObject({ narrative: null, narrativeStatus: "failed" });
});

function earlierHemoglobin() {
  edge.earlier = [
    {
      date: "2023-02-01",
      labName: "Lakeview Lab",
      markers: [
        {
          markerKey: "hemoglobin",
          value: 10.2,
          valueText: null,
          unit: "g/dL",
          status: "risk",
          calibratedLow: 12,
          calibratedHigh: 15.5,
        },
      ],
      studies: [],
    },
  ];
}

test("the report saves engine results when the limit blocks narrative and findings", async () => {
  earlierHemoglobin();
  const usage = reportUsage();
  usage.map.model = "claude-sonnet-5-5";
  const mapped = toolUse("map_markers", mappings);
  mapped.usage.output_tokens = userDailyCostCapCents * 1_000;
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(mapped);

  await read(usage);

  expect(edge.create).toHaveBeenCalledTimes(3);
  expect(edge.saved[0]?.[1]).toMatchObject({ narrative: null, narrativeStatus: "failed" });
  expect(edge.saved[0]?.[6]).toEqual([]);
});

test.each(["refusal", "max_tokens"])(
  "a narrative %s saves the report without optional text",
  async (reason) => {
    edge.create
      .mockResolvedValueOnce(classified("lab_panel"))
      .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
      .mockResolvedValueOnce(toolUse("map_markers", mappings))
      .mockResolvedValueOnce({
        stop_reason: reason,
        content: [],
        usage: { input_tokens: 7, output_tokens: 5 },
      });

    await read();

    expect(edge.create.mock.calls[3]?.[0]).toMatchObject({ tools: [{ name: "write_narrative" }] });
    expect(edge.saved[0]?.[1]).toMatchObject({ narrative: null, narrativeStatus: "failed" });
  },
);

test("a marker that moved status since its last earlier value is stored as a change finding", async () => {
  earlierHemoglobin();
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings))
    .mockResolvedValueOnce(toolUse("write_narrative", draft))
    .mockImplementationOnce(async (request: { messages: { content: { text: string }[] }[] }) => {
      const facts = request.messages[0]!.content[0]!.text;
      const cites = [...facts.matchAll(/^Cite list: (\S+?)(,|$)/gm)].map((match) => match[1]);
      return toolUse("write_findings", {
        findings: cites.map((key, i) => ({ number: i + 1, body: "It moved.", citedKeys: [key] })),
      });
    });

  await read();

  const [[, report, , , , , findings]] = edge.saved as [
    [string, { doctorQuestions: string[] }, ...unknown[]],
  ];
  expect(findings).toContainEqual({
    reportId,
    kind: "change",
    severity: "optimal",
    title: "Hemoglobin improving: 10.2 g/dL in Feb 2023, 13.47 g/dL in Mar 2024",
    body: "It moved. Different labs measured these values, so the method may differ. Compare them with care.",
    citedKeys: ["hemoglobin"],
    citedStudyIds: [],
    rank: expect.any(Number),
  });
  expect(report.doctorQuestions.length).toBeLessThanOrEqual(6);
});

test("the visit note never reaches any Claude prompt, narrative and findings included", async () => {
  const note = "Zorbel note: tired for two weeks, started walking daily";
  edge.note = note;
  edge.earlier = [
    {
      date: "2023-02-01",
      labName: "Lakeview Lab",
      note,
      markers: [
        {
          markerKey: "hemoglobin",
          value: 10.2,
          valueText: null,
          unit: "g/dL",
          status: "risk",
          calibratedLow: 12,
          calibratedHigh: 15.5,
        },
      ],
      studies: [],
    } as Visit,
  ];
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings))
    .mockResolvedValueOnce(toolUse("write_narrative", draft))
    .mockResolvedValueOnce(
      toolUse("write_findings", {
        findings: [{ number: 1, body: "It moved.", citedKeys: ["hemoglobin"] }],
      }),
    );

  await read();

  const tools = edge.create.mock.calls.map(
    ([request]) => (request as { tools: { name: string }[] }).tools[0]?.name,
  );
  expect(tools).toEqual([
    "classify_pages",
    "record_extraction",
    "map_markers",
    "write_narrative",
    "write_findings",
  ]);
  const prompts = JSON.stringify(edge.create.mock.calls);
  expect(prompts).toContain("10.2");
  expect(prompts).not.toContain("Zorbel");
});

test("a urine panel line never stores a blood marker, by alias or by Claude", async () => {
  const urine = "Urine Routine And Microscopy*";
  const panels: ExtractedReport = {
    collectedAt: "2024-03-10",
    markers: [
      {
        rawName: "RBC Count",
        panel: "Complete Haemogram, Peripheral Smear and ESR,EDTA",
        value: 5.53,
        unit: "mill/µL",
        pageIndex: 0,
      },
      {
        rawName: "Bilirubin (Total)",
        panel: "Liver Function Test (LFT)*, Serum",
        value: 0.913,
        unit: "mg/dL",
        pageIndex: 1,
      },
      { rawName: "Bilirubin", panel: urine, value: "ABSENT", pageIndex: 2 },
      { rawName: "Red Blood Cells (RBC)", panel: urine, value: "ABSENT", pageIndex: 2 },
      { rawName: "Yeast Cells", panel: urine, value: "ABSENT", pageIndex: 2 },
    ],
  };
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(panels)))
    .mockResolvedValueOnce(
      toolUse("map_markers", { mappings: [{ index: 4, markerKey: "rbc_count" }] }),
    );

  await read();

  const [[, , markers, suggestions]] = edge.saved as [
    [string, unknown, Record<string, unknown>[], unknown[]],
  ];
  expect(markers.filter((row) => !row.derived).map((row) => [row.rawName, row.markerKey])).toEqual([
    ["RBC Count", "rbc_count"],
    ["Bilirubin (Total)", "bilirubin_total"],
    ["Bilirubin", "urine_bilirubin"],
    ["Red Blood Cells (RBC)", "urine_rbc"],
    ["Yeast Cells", null],
  ]);
  expect(suggestions).toEqual([]);
  const mapCall = edge.create.mock.calls[2]?.[0] as { messages: { content: { text: string }[] }[] };
  expect(mapCall.messages[0]?.content[0]?.text).toContain(`"panel":"${urine}"`);
});

test("no log line carries a marker value, a test name or the patient name", async () => {
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await read();

  expect(edge.logs.length).toBeGreaterThanOrEqual(6);
  const secrets = ["Asha", "Verma", "13.47", "92.5", "5.21", "Negative", "Haemoglobin", "Sugar"];
  for (const line of edge.logs) {
    for (const secret of secrets) expect(line).not.toContain(secret);
  }
});

test("an invalid extraction is retried once with the validation errors in the prompt", async () => {
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", { markers: [{ rawName: "Haemoglobin" }] }))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await read();

  const retry = edge.create.mock.calls[2]?.[0] as { messages: { content: { text?: string }[] }[] };
  expect(retry.messages[0]?.content.at(-1)?.text).toContain("failed validation");
  expect(edge.saved).toHaveLength(1);
});

test("a second invalid extraction fails with a message the user can read", async () => {
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValue(toolUse("record_extraction", { markers: "none" }));

  const error = await read().catch((e: unknown) => e);
  await failProcessReport({ reportId }, error);

  expect(edge.create).toHaveBeenCalledTimes(3);
  expect(edge.saved).toEqual([]);
  expect(edge.statuses.at(-1)).toEqual([
    reportId,
    "failed",
    "We could not read the values in this report. Upload clearer photos or a PDF.",
  ]);
});

test("a file with no test results fails without asking about the profile", async () => {
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", { panels: [] }));

  const error = await read().catch((e: unknown) => e);
  await failProcessReport({ reportId }, error);

  expect(edge.create).toHaveBeenCalledTimes(2);
  expect(edge.statuses.at(-1)).toEqual([
    reportId,
    "failed",
    "We found no lab values in this report. Upload a lab report.",
  ]);
});

test("a queued report counts pages across its PDFs before the first read", async () => {
  addFile(1, hundredPages);
  const error = await read().catch((caught: unknown) => caught);
  await failProcessReport({ reportId }, error);

  expect(edge.create).not.toHaveBeenCalled();
  expect(edge.statuses.at(-1)).toEqual([
    reportId,
    "failed",
    "This report has more than 100 pages. Upload 100 pages or fewer.",
  ]);
  expect(edge.credits).toEqual({ balance: 1, held: 0 });
});

test("a file that is not a PDF fails before Claude is called, with a readable error", async () => {
  edge.objects.set(edge.files[0]?.storagePath ?? "", Buffer.from("PK\u0003\u0004 not a pdf"));

  const error = await read().catch((e: unknown) => e);
  await failProcessReport({ reportId }, error);

  expect(edge.create).not.toHaveBeenCalled();
  expect(edge.statuses.at(-1)).toEqual([
    reportId,
    "failed",
    "This file is damaged or is not a PDF. Upload the report again.",
  ]);
});

test("a provider error such as a billing 400 does not blame the user's file", async () => {
  const error = new Anthropic.BadRequestError(
    400,
    {},
    "Your credit balance is too low to access the Anthropic API.",
    new Headers(),
  );

  await failProcessReport({ reportId }, error);

  expect(edge.statuses).toEqual([
    [reportId, "failed", "We could not read this report. Try again in a few minutes."],
  ]);
});

test("a read debits one credit, and a retry of the same report does not debit again", async () => {
  edge.create.mockRejectedValueOnce(new Error("overloaded"));
  await expect(read()).rejects.toThrow("overloaded");
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings))
    .mockResolvedValueOnce(toolUse("write_narrative", draft));

  await read();

  expect(edge.credits).toEqual({ balance: 0, held: -1 });
});

test("a read that fails after a Claude call still reports the tokens it spent", async () => {
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockRejectedValueOnce(new Error("overloaded"));
  const usage = reportUsage();

  await expect(read(usage)).rejects.toThrow("overloaded");

  expect(usage.extract).toMatchObject({ inputTokens: 1000, outputTokens: 200 });
  expect(usage.map).toMatchObject({ inputTokens: 0 });
});

test("A missing report at debit time returns the held credit without starting the read.", async () => {
  edge.deleted = true;
  edge.credits = { balance: 0, held: -1 };
  await read();
  expect(edge.credits).toEqual({ balance: 1, held: 0 });
  expect(edge.statuses).toHaveLength(0);
  expect(edge.create).not.toHaveBeenCalled();
  expect(edge.saved).toHaveLength(0);
});

test("a read without a credit fails with 402 before any Claude call", async () => {
  edge.credits = { balance: 0, held: 0 };
  const error = await read().catch((caught: unknown) => caught);
  await failProcessReport({ reportId }, error);

  expect(edge.create).not.toHaveBeenCalled();
  expect(edge.statuses.at(-1)).toEqual([reportId, "failed", "You have no report credits left."]);
  expect(edge.credits).toEqual({ balance: 0, held: 0 });
});

test("a damaged PDF fails the read and gives the credit back", async () => {
  edge.objects.set(edge.files[0]?.storagePath ?? "", Buffer.from("not a pdf"));
  const error = await read().catch((caught: unknown) => caught);
  expect(edge.credits).toEqual({ balance: 0, held: -1 });

  await failProcessReport({ reportId }, error);

  expect(edge.create).not.toHaveBeenCalled();
  expect(edge.statuses.at(-1)?.[1]).toBe("failed");
  expect(edge.credits).toEqual({ balance: 1, held: 0 });
});

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

test("a second copy of a file in the same upload is skipped and removed, and the first is read", async () => {
  addFile(1, Buffer.from(labPdf));
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await read();

  expect(edge.fileUpdates).toEqual([
    ["file-0", { sha256: sha256(labPdf), pageClasses: ["lab_panel"] }],
    ["file-1", { sha256: sha256(labPdf), skipReason: "duplicate" }],
  ]);
  expect(edge.removed).toEqual([`alice/${reportId}/1.pdf`]);
  expect(edge.saved).toHaveLength(1);
});

test("a later file is kept when its previous copy is deleted during classification", async () => {
  const later = secondPanels.single;
  const file = addFile(1, later);
  edge.holders.push({ sha256: sha256(later), status: "done" });
  edge.create
    .mockImplementationOnce(async () => {
      edge.holders = [];
      return classified("lab_panel");
    })
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await read();

  expect(edge.objects.has(file.storagePath)).toBe(true);
  expect(edge.fileUpdates).toContainEqual([
    file.id,
    { sha256: sha256(later), pageClasses: ["lab_panel"] },
  ]);
  expect(edge.saved).toHaveLength(1);
});

const claim = { id: "save-job", attempts: 1 };
const claimedRead = () => handleProcessReport({ reportId }, reportUsage(), claim);

test.each([
  ["folded", 1, null, []],
  ["empty", 0, null, ["file-1"]],
  ["unknown page", 9, null, ["file-1"]],
  ["bill page", 0, "other", ["file-1"]],
  ["study page", 0, "imaging_report", []],
  ["empty study", 0, "imaging_report", ["file-1"]],
] as const)("file results survive folding (%s)", async (scenario, pageIndex, extra, ids) => {
  addFile(1, secondPanels[extra ?? "single"]);
  const markers = [extraction.markers[0]!, { ...extraction.markers[5]!, pageIndex }];
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(extra ? classified("lab_panel", extra) : classified("lab_panel"));
  if (extra === "imaging_report") {
    edge.create.mockResolvedValueOnce(scenario === "empty study" ? studies() : studies(xrayStudy));
  }
  const result = compact({ ...extraction, markers });
  edge.create.mockResolvedValueOnce(toolUse("record_extraction", result));

  await claimedRead();

  expect(edge.saved[0]?.[2]).toMatchObject([{ reportFileId: "file-0", note: "13.47 g/dL" }]);
  expect(edge.saved[0]?.[12]).toEqual(ids);
});

test("a classified retry skips a saved twin before another Claude call", async () => {
  const file = edge.files[0]!;
  file.sha256 = sha256(labPdf);
  file.pageClasses = ["lab_panel"];
  edge.holders.push({ sha256: file.sha256, status: "done" });

  await expect(claimedRead()).rejects.toMatchObject({ status: 409 });
  expect(edge.create).not.toHaveBeenCalled();
});

test("a retry skips the classified lab when the unclassified file also has a copy", async () => {
  const first = edge.files[0]!;
  first.sha256 = sha256(labPdf);
  first.pageClasses = ["lab_panel"];
  const other = secondPanels.single;
  addFile(1, other);
  edge.holders.push(
    { sha256: first.sha256, status: "done" },
    { sha256: sha256(other), status: "done" },
  );

  await expect(claimedRead()).rejects.toMatchObject({ status: 409 });
  expect(edge.create).not.toHaveBeenCalled();
});

test.each(["initial save", "kept result"])(
  "a duplicate at the %s removes the file and refunds the read once",
  async (stage) => {
    edge.create
      .mockResolvedValueOnce(classified("lab_panel"))
      .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
      .mockResolvedValueOnce(toolUse("map_markers", mappings))
      .mockResolvedValueOnce(toolUse("write_narrative", draft));
    if (stage === "kept result") {
      edge.saveResult
        .mockRejectedValueOnce(new Error("Offline"))
        .mockRejectedValueOnce(new Error("Offline"));
      await expect(claimedRead()).rejects.toThrow("Offline");
      edge.status = "processing";
    }
    const downloads = edge.downloads;
    edge.saveResult.mockResolvedValueOnce("duplicate");
    const error = await claimedRead().catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      status: 409,
      message:
        "Each file in this upload was already in your reports. If you deleted a report with one of these files, upload that file again.",
    });
    expect(edge.credits).toEqual({ balance: 0, held: -1 });
    if (stage === "kept result") expect(edge.downloads).toBe(downloads);
    expect(edge.removed).toEqual([`alice/${reportId}/0.pdf`]);
    expect(edge.saved).toEqual([]);
    expect(edge.logs.join("\n")).not.toMatch(/step=save(?:_kept)? /);
    await failProcessReport({ reportId }, error, claim);
    expect(edge.credits).toEqual({ balance: 1, held: 0 });
  },
);

test("a file already in another report of the profile fails with the duplicate message and no Claude call", async () => {
  edge.holders.push({ sha256: sha256(labPdf), status: "done" });

  const error = await read().catch((caught: unknown) => caught);
  const message =
    "Each file in this upload was already in your reports. If you deleted a report with one of these files, upload that file again.";
  expect(error).toMatchObject({ status: 409, message });
  await failProcessReport({ reportId }, error);

  expect(edge.create).not.toHaveBeenCalled();
  expect(edge.removed).toEqual([`alice/${reportId}/0.pdf`]);
  expect(edge.statuses.at(-1)).toEqual([reportId, "failed", message]);
  expect(edge.credits).toEqual({ balance: 1, held: 0 });
});

test("a vanished original fails the read and the worker removes the replacement PDF", async () => {
  edge.files.length = 0;
  const { storagePath } = addFile(0, pdfs.labWithId);
  edge.deleteDuringUpload = true;
  edge.create.mockResolvedValueOnce(classified("lab_panel", "identity_document"));

  await expect(read()).rejects.toMatchObject({
    status: 422,
    message:
      "We could not remove the ID page, so we deleted every file of this report. Upload the report again.",
  });

  const [path] = edge.uploads[0]!;
  expect(path).not.toBe(storagePath);
  expect(edge.queued).toEqual([path]);
  expect(edge.removed).toEqual([path]);
  expect(edge.objects.has(path)).toBe(false);
  expect(edge.create).toHaveBeenCalledTimes(1);
});

test("an identity page is cut from the stored PDF and never reaches extraction", async () => {
  edge.files.length = 0;
  addFile(0, pdfs.labWithId);
  edge.create
    .mockResolvedValueOnce(classified("lab_panel", "identity_document"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await read();

  const [[path, stored]] = edge.uploads as [[string, Buffer]];
  expect(path).toMatch(new RegExp(`^alice/${reportId}/[a-f0-9-]{36}\\.pdf$`));
  expect(edge.removed).toEqual([`alice/${reportId}/0.pdf`]);
  expect(edge.objects.has(path)).toBe(true);
  const pages = await pdfPageTexts(stored);
  expect(pages).toHaveLength(1);
  expect(pages?.join("")).not.toContain("Aadhaar");
  const extractCall = edge.create.mock.calls[1]?.[0] as { messages: unknown[] };
  expect(JSON.stringify(extractCall.messages)).toContain("Haemoglobin");
  expect(JSON.stringify(extractCall.messages)).not.toContain("Aadhaar");
  expect(edge.fileUpdates).toEqual([
    [
      "file-0",
      {
        storagePath: path,
        sha256: expect.any(String),
        pageClasses: ["lab_panel", "identity_document"],
      },
    ],
  ]);
});

test("a queued read trims identity pages and a reread removes the flagged file", async () => {
  edge.files.length = 0;
  const pdf = pdfs.labWithTwoIds;
  const file = addFile(0, pdf);
  const original = file.storagePath;
  edge.create
    .mockResolvedValueOnce(classified("lab_panel", "lab_panel", "identity_document"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));
  await read();

  const trimmed = file.storagePath;
  expect(trimmed).not.toBe(original);
  expect(edge.removed).toEqual([original]);
  expect(edge.objects.has(original)).toBe(false);
  expect(file.pageClasses).toEqual(["lab_panel", "lab_panel", "identity_document"]);
  expect(await pdfPageTexts(edge.objects.get(trimmed)!)).toHaveLength(2);
  edge.status = "done";
  edge.create.mockReset().mockResolvedValueOnce(classified("lab_panel", "identity_document"));
  await expect(processReport(reportId, reportUsage(), true)).rejects.toMatchObject({ status: 422 });
  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(edge.saved).toHaveLength(1);
  expect(edge.uploads).toHaveLength(1);
  expect(new Set(edge.removed)).toEqual(new Set([original, trimmed]));
  expect(edge.objects.has(trimmed)).toBe(false);
  expect(file.storagePath).toBe(trimmed);
  expect(file.sha256).toBe(sha256(pdf));
  expect(edge.fileUpdates.at(-1)).toEqual([
    "file-0",
    { skipReason: "identity", pageClasses: null },
  ]);
});

test("an identity photo is deleted from storage and the lab file is still read", async () => {
  const photo = await sharp({
    create: { width: 40, height: 25, channels: 3, background: "#ffffff" },
  })
    .jpeg()
    .toBuffer();
  addFile(1, photo, "image/jpeg");
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(classified("identity_document"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await read();

  expect(edge.removed).toEqual([`alice/${reportId}/1.jpg`]);
  expect(edge.fileUpdates.at(-1)).toEqual([
    "file-1",
    { sha256: sha256(photo), pageClasses: ["identity_document"], skipReason: "identity" },
  ]);
  const extractCall = edge.create.mock.calls[2]?.[0] as { messages: { content: unknown[] }[] };
  expect(JSON.stringify(extractCall.messages)).not.toContain(photo.toString("base64"));
  expect(edge.saved).toHaveLength(1);
});

test("reference table rows are dropped and a name printed over two lines maps as hs-CRP", async () => {
  edge.create.mockResolvedValueOnce(classified("lab_panel")).mockResolvedValueOnce(
    toolUse(
      "record_extraction",
      compact({
        collectedAt: "2025-02-01",
        markers: [
          { rawName: "HIGH SENSITIVITY C-REACTIVE", value: 0.78, unit: "mg/L", pageIndex: 0 },
          { rawName: "Haemoglobin", value: 13.47, unit: "g/dL", pageIndex: 0 },
          { rawName: "Cord blood", value: "2.2 to 10.7", pageIndex: 0 },
          { rawName: "1 to 4 days", value: "2.7 to 26.5", pageIndex: 0 },
        ],
      }),
    ),
  );

  await read();

  const [[, , markers]] = edge.saved as [[string, unknown, Record<string, unknown>[]]];
  expect(markers.filter((row) => !row.derived).map((row) => [row.rawName, row.markerKey])).toEqual([
    ["HIGH SENSITIVITY C-REACTIVE PROTEIN (HS-CRP)", "hs_crp"],
    ["Haemoglobin", "hemoglobin"],
  ]);
});

const xrayStudy = {
  page: 1,
  kind: "xray",
  bodyRegion: "Chest PA",
  performedAt: "2025-02-01",
  signedBy: "Dr. P K Sen",
  findings: "Lungs: Bilateral lung fields are clear.",
  impression: "No Abnormality Detected",
  familyHistory: null,
  measurements: [],
};
const examStudy = {
  page: 1,
  kind: "examination",
  bodyRegion: null,
  performedAt: null,
  signedBy: "Dr. R Patil",
  findings: "Distant vision: 6/6, 6/5",
  impression: "Fit",
  familyHistory: "Mother is a k/c/o thyroid disorder.",
  measurements: [
    ["height", 166, null, null],
    ["weight", 73, null, null],
    ["systolic_bp", 107, "mmHg", null],
    ["diastolic_bp", 67, "mmHg", null],
    ["pulse", 83, "bpm", null],
  ],
};
const ecgStudy = {
  page: 1,
  kind: "ecg",
  bodyRegion: null,
  performedAt: "2025-02-01",
  signedBy: null,
  findings: null,
  impression: "Sinus rhythm\nOtherwise normal ECG\nUnconfirmed report",
  familyHistory: null,
  measurements: [
    ["heart_rate", 70, "bpm", null],
    ["qtc_interval", 433, "ms", null],
    ["right_kidney_length", "90 x 44", "mm", null],
  ],
};
const studies = (...items: object[]) => toolUse("record_studies", { ageYears: 25, studies: items });
const photo = () =>
  sharp({ create: { width: 40, height: 25, channels: 3, background: "#ffffff" } })
    .jpeg()
    .toBuffer();

type SavedStudy = { study: Record<string, unknown>; measurements: Record<string, unknown>[] };
type Saved = [
  string,
  Record<string, unknown>,
  Record<string, unknown>[],
  unknown[],
  unknown[],
  SavedStudy[],
];

test("an empty lab and an unreadable study fail with the original available for retry", async () => {
  edge.files.length = 0;
  addFile(0, pdfs.labWithXray);
  edge.create
    .mockResolvedValueOnce(classified("lab_panel", "imaging_report"))
    .mockResolvedValueOnce(toolUse("record_studies", {}))
    .mockResolvedValueOnce(toolUse("record_studies", {}))
    .mockResolvedValueOnce(toolUse("record_extraction", { panels: [] }));

  const error = await read().catch((reason: unknown) => reason);
  expect(error).toMatchObject({ status: 422 });
  await failProcessReport({ reportId }, error);
  expect(edge.statuses.at(-1)).toEqual([
    reportId,
    "failed",
    "We found no lab values in this report. Upload a lab report.",
  ]);
  expect(edge.saved).toEqual([]);
  expect(edge.removed).toEqual([]);
  expect(edge.objects.has(edge.files[0]!.storagePath)).toBe(true);
});

test("an imaging page goes to the study reader, never to lab extraction, and its film sits with it", async () => {
  edge.files.length = 0;
  addFile(0, pdfs.labWithXray);
  addFile(1, await photo(), "image/jpeg");
  edge.create
    .mockResolvedValueOnce(classified("lab_panel", "imaging_report"))
    .mockResolvedValueOnce(classified("raw_image"))
    .mockResolvedValueOnce(studies(xrayStudy))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await read();

  expect(edge.uploads).toEqual([]);
  const [studiesCall, extractCall] = edge.create.mock.calls
    .slice(2)
    .map(([request]) => request as { system: { text: string }[]; messages: unknown[] });
  expect(studiesCall).toMatchObject({ model: "claude-haiku-5-5" });
  expect(JSON.stringify(studiesCall?.messages)).toContain("X-RAY");
  expect(JSON.stringify(studiesCall?.messages)).not.toContain("Haemoglobin");
  expect(JSON.stringify(studiesCall?.messages)).not.toContain('"type":"image"');
  expect(studiesCall?.system[0]?.text).toContain(
    "Never read an X-ray film, a scan image or an ECG trace.",
  );
  expect(JSON.stringify(extractCall?.messages)).toContain("Haemoglobin");
  expect(JSON.stringify(extractCall?.messages)).not.toContain("X-RAY");
  const [[, report, , , , stored]] = edge.saved as [Saved];
  expect(report).toMatchObject({
    score: expect.any(Number),
    verdict: expect.stringContaining("We could not check 1 page."),
  });
  expect(stored).toEqual([
    {
      study: expect.objectContaining({
        kind: "xray",
        impressionText: "No Abnormality Detected",
        reportFileId: "file-0",
        pageIndex: 1,
        filmFileId: "file-1",
      }),
      measurements: [],
    },
  ]);
});

test("a blood panel and two ultrasounds from three centres keep a lab per file and a title with no lab", async () => {
  edge.files.length = 0;
  addFile(0, labPdf);
  addFile(1, pdfs.cyst);
  addFile(2, pdfs.noMass);
  const ultrasound = (performedAt: string) => ({
    page: 1,
    kind: "ultrasound",
    bodyRegion: "Pelvis",
    performedAt,
    signedBy: null,
    findings: null,
    impression: "Ovaries are normal.",
    familyHistory: null,
    measurements: [],
  });
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(classified("imaging_report"))
    .mockResolvedValueOnce(classified("imaging_report"))
    .mockResolvedValueOnce(
      toolUse("record_studies", {
        labName: "Lakeview Imaging",
        studies: [ultrasound("2024-03-10")],
      }),
    )
    .mockResolvedValueOnce(
      toolUse("record_studies", {
        labName: "Riverside Scans",
        studies: [ultrasound("2024-03-20")],
      }),
    )
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await read();

  const [[, report, markers, , , stored, , fileLabs]] = edge.saved as [
    [...Saved, unknown[], { id: string; labName: string | null }[]],
  ];
  const printed = markers.filter((marker) => !marker.derived);
  expect(report.title).toBe(
    `10 to 20 Mar 2024 · blood panel (${printed.length} markers), ultrasound x2`,
  );
  expect(report.labName).toBe("Sunrise Diagnostics");
  expect(new Set(printed.map((marker) => marker.reportFileId))).toEqual(new Set(["file-0"]));
  expect(stored.map(({ study }) => study.reportFileId)).toEqual(["file-1", "file-2"]);
  expect(fileLabs).toEqual(
    expect.arrayContaining([
      { id: "file-0", labName: "Sunrise Diagnostics" },
      { id: "file-1", labName: "Lakeview Imaging" },
      { id: "file-2", labName: "Riverside Scans" },
    ]),
  );
});

test("examination vitals alone cannot replace a scored lab report without a narrative", async () => {
  edge.status = "done";
  edge.files[0]!.pageClasses = ["lab_panel"];
  edge.create
    .mockResolvedValueOnce(classified("examination_form"))
    .mockResolvedValueOnce(studies(examStudy));

  await expect(processReport(reportId, reportUsage(), true)).rejects.toMatchObject({ status: 422 });
  expect(edge.create).toHaveBeenCalledTimes(2);
  expect(edge.saved).toEqual([]);
  expect(edge.fileUpdates).toEqual([]);
});

test("an examination stores a risk finding for high systolic pressure", async () => {
  const exam = { ...examStudy, measurements: [["systolic_bp", 164, "mmHg", null]] };
  edge.create
    .mockResolvedValueOnce(classified("examination_form"))
    .mockResolvedValueOnce(studies(exam));

  await read();

  expect(edge.saved[0]?.[2]).toContainEqual(
    expect.objectContaining({ markerKey: "systolic_bp", status: "risk" }),
  );
  expect(edge.saved[0]?.[6]).toContainEqual(
    expect.objectContaining({ kind: "risk", severity: "risk", citedKeys: ["systolic_bp"] }),
  );
});

test("the stored pressure risk and its question precede a watch measurement", async () => {
  const measurements = [
    ["systolic_bp", 164, "mmHg", null],
    ["heart_rate", 105, "bpm", null],
  ];
  edge.create
    .mockResolvedValueOnce(classified("ecg_printout"))
    .mockResolvedValueOnce(studies({ ...ecgStudy, measurements }))
    .mockResolvedValueOnce(
      toolUse("write_findings", {
        findings: [{ number: 1, body: "The ECG lists this value.", citedKeys: ["study_1"] }],
      }),
    );
  await read();
  expect(edge.saved[0]?.[6]).toMatchObject([
    { kind: "risk", severity: "risk", rank: 0, citedKeys: ["systolic_bp"] },
    { kind: "study", severity: "watch", rank: 1 },
  ]);
  expect(edge.saved[0]?.[1]).toMatchObject({
    doctorQuestions: ["My Systolic blood pressure is 164 mmHg. Should we retest or investigate?"],
  });
});

test.each([true, false])("a risk measurement is stored once (body supplied %s)", async (body) => {
  const measurements = [["heart_rate", 125, "bpm", null]];
  edge.create
    .mockResolvedValueOnce(classified("ecg_printout"))
    .mockResolvedValueOnce(studies({ ...ecgStudy, measurements }));
  const text = "The ECG lists this value.";
  if (body) {
    edge.create.mockResolvedValueOnce(
      toolUse("write_findings", {
        findings: [{ number: 1, body: text, citedKeys: ["study_1"] }],
      }),
    );
  } else {
    edge.create.mockRejectedValueOnce(new Error("overloaded"));
  }
  await read();
  const [[, , , , , scans]] = edge.saved as [Saved];
  expect(edge.saved[0]?.[1]).toMatchObject({ doctorQuestions: [] });
  expect(edge.saved[0]?.[6]).toMatchObject([
    {
      kind: "study",
      severity: "risk",
      title: "Heart rate on the ECG 125 bpm has risk status",
      citedStudyIds: [scans[0]!.study.id],
      body: body ? text : "This report has this result. Ask your doctor about this result.",
    },
  ]);
});

test("examination form vitals become markers with a BMI and leave the lab score alone", async () => {
  edge.create
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));
  await read();
  const [[, labOnly]] = edge.saved as [Saved];
  edge.saved.length = 0;
  edge.status = "queued";
  edge.files.length = 0;
  addFile(0, labPdf);
  addFile(1, await photo(), "image/jpeg");
  edge.create
    .mockReset()
    .mockResolvedValueOnce(classified("lab_panel"))
    .mockResolvedValueOnce(classified("examination_form"))
    .mockResolvedValueOnce(studies(examStudy))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await read();

  const [[, report, markers, , , stored]] = edge.saved as [Saved];
  expect(report.score).toBe(labOnly.score);
  expect(report.verdict).toBe(labOnly.verdict);
  const row = (key: string) => markers.find((marker) => marker.markerKey === key);
  expect(row("height")).toMatchObject({ value: 166, unit: "cm", status: null });
  expect(row("systolic_bp")).toMatchObject({ value: 107, status: "optimal" });
  expect(row("pulse")).toMatchObject({ value: 83, status: "optimal" });
  expect(row("bmi")).toMatchObject({ value: 26.5, derived: true, status: "watch" });
  expect(edge.saved[0]?.[6]).not.toContainEqual(expect.objectContaining({ citedKeys: ["bmi"] }));
  expect(stored).toEqual([
    {
      study: expect.objectContaining({
        kind: "examination",
        impressionText: "Fit",
        familyHistory: "Mother is a k/c/o thyroid disorder.",
      }),
      measurements: [],
    },
  ]);
});

test("a report with only an ECG is done with no score, and its values get a status from the catalog", async () => {
  edge.files.length = 0;
  addFile(0, await photo(), "image/jpeg");
  edge.create
    .mockResolvedValueOnce(classified("ecg_printout"))
    .mockResolvedValueOnce(studies(ecgStudy));

  await read();

  expect(edge.create).toHaveBeenCalledTimes(2);
  expect(edge.create.mock.calls[1]?.[0]).toMatchObject({ model: "claude-sonnet-5-5" });
  const [[, report, markers, , followUps, stored]] = edge.saved as [Saved];
  expect(report).toMatchObject({
    score: null,
    tier: null,
    verdict: "Markers in your calibrated ranges: 2 of 2. Ask your doctor to read the full report.",
    collectedAt: "2025-02-01",
    narrativeStatus: null,
  });
  expect(markers).toEqual([]);
  expect(followUps).toEqual([]);
  expect(stored[0]?.measurements).toEqual([
    expect.objectContaining({ key: "heart_rate", value: 70, status: "optimal" }),
    expect.objectContaining({ key: "qtc_interval", value: 433, status: "optimal" }),
    expect.objectContaining({
      key: "right_kidney_length",
      value: 90,
      valueText: "90 x 44",
      status: null,
    }),
  ]);
});

test("a scan leaves both film pages in its own file unchecked", async () => {
  edge.files.length = 0;
  addFile(0, pdfs.xrayWithTwoFilms);
  edge.create
    .mockResolvedValueOnce(classified("imaging_report", "raw_image", "raw_image"))
    .mockResolvedValueOnce(studies(xrayStudy));

  await read();

  const [[, report]] = edge.saved as [Saved];
  expect(report.verdict).toBe(
    "We could not check any marker on this report against a calibrated range. We could not check 2 pages.",
  );
});

test("a blank scan leaves its own page and the film in the same file unchecked", async () => {
  edge.files.length = 0;
  addFile(0, pdfs.xrayWithFilm);
  edge.create
    .mockResolvedValueOnce(classified("imaging_report", "raw_image"))
    .mockResolvedValueOnce(studies({ ...xrayStudy, findings: null, impression: null }));

  await read();

  const [[, report]] = edge.saved as [Saved];
  expect(report.verdict).toBe(
    "We could not check any marker on this report against a calibrated range. We could not check 2 pages.",
  );
});

test("a film uploaded alone is kept with no study and the report is done", async () => {
  edge.files.length = 0;
  addFile(0, await photo(), "image/jpeg");
  edge.create.mockResolvedValueOnce(classified("raw_image"));

  await read();

  expect(edge.create).toHaveBeenCalledTimes(1);
  expect(edge.removed).toEqual([]);
  const [[, report, , , , stored]] = edge.saved as [Saved];
  expect(report).toMatchObject({
    score: null,
    verdict: "We could not check any marker on this report against a calibrated range.",
  });
  expect(stored).toEqual([]);
});

const papStudy = {
  page: 1,
  kind: "pathology",
  bodyRegion: null,
  performedAt: "2025-02-01",
  signedBy: "Dr. Kiran Joshi",
  findings: "Smear studied shows few superficial and intermediate squamous cells.",
  impression: "Atrophy with inflammation",
  familyHistory: null,
  specimen: "Cervical smear",
  adequacy: "Smear is satisfactory for evaluation.",
  result: "Negative for Intraepithelial Lesion or Malignancy",
  measurements: [],
};
const pelvisUsgStudy = {
  page: 1,
  kind: "ultrasound",
  bodyRegion: "Abdomen & Pelvis",
  performedAt: "2025-02-01",
  signedBy: "Dr. Neha Kulkarni",
  findings: "Liver: No focal mass lesions seen.",
  impression: [
    "Grade I fatty liver.",
    "Heterogenous, solid, round to oval mass lesion in left adnexa. On color doppler, it shows vascularity.",
    "Left ovary could not be seen separate from it.",
    "Mild fluid in POD.",
  ].join("\n"),
  familyHistory: null,
  measurements: [],
};

test("a PAP smear page is a pathology study with its result and impression, never marker rows", async () => {
  edge.files.length = 0;
  addFile(0, pdfs.labWithPap);
  edge.create
    .mockResolvedValueOnce(classified("lab_panel", "pathology_report"))
    .mockResolvedValueOnce(studies(papStudy))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await read();

  const [studiesCall, extractCall] = edge.create.mock.calls
    .slice(1)
    .map(([request]) => request as { messages: unknown[] });
  expect(JSON.stringify(studiesCall?.messages)).toContain("a pathology report");
  expect(JSON.stringify(extractCall?.messages)).not.toContain("CYTOLOGY");
  const [[, , markers, , , stored]] = edge.saved as [Saved];
  expect(markers.map((row) => row.rawName)).not.toContain("Specimen type");
  expect(stored).toEqual([
    {
      study: expect.objectContaining({
        kind: "pathology",
        specimen: "Cervical smear",
        adequacy: "Smear is satisfactory for evaluation.",
        resultText: "Negative for Intraepithelial Lesion or Malignancy",
        impressionText: "Atrophy with inflammation",
      }),
      measurements: [],
    },
  ]);
});

test("a re-read classifies stored pages again, so a PAP smear stored as lab_panel becomes a pathology study", async () => {
  edge.status = "done";
  edge.files.length = 0;
  const pdf = pdfs.labWithPap;
  Object.assign(addFile(0, pdf), {
    sha256: sha256(pdf),
    pageClasses: ["identity_document", "lab_panel", "lab_panel"],
  });
  edge.create
    .mockResolvedValueOnce(classified("lab_panel", "pathology_report"))
    .mockResolvedValueOnce(studies(papStudy))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await processReport(reportId, reportUsage(), true);

  expect(edge.fileUpdates).toEqual([]);
  expect(edge.saved[0]![7]).toEqual([
    {
      id: "file-0",
      labName: "Sunrise Diagnostics",
      sha256: sha256(pdf),
      pageClasses: ["identity_document", "lab_panel", "pathology_report"],
    },
  ]);
  expect(edge.uploads).toEqual([]);
  const extractCall = edge.create.mock.calls[2]?.[0] as { messages: unknown[] };
  expect(JSON.stringify(extractCall.messages)).not.toContain("CYTOLOGY");
  const [[, , markers, , , stored]] = edge.saved as [Saved];
  expect(markers.map((row) => row.rawName)).not.toContain("Specimen type");
  expect(stored).toEqual([
    {
      study: expect.objectContaining({
        kind: "pathology",
        pageIndex: 2,
        resultText: "Negative for Intraepithelial Lesion or Malignancy",
        impressionText: "Atrophy with inflammation",
      }),
      measurements: [],
    },
  ]);
});

test("a re-read that keeps the stored classes makes no classify call", async () => {
  edge.status = "done";
  edge.files[0]!.pageClasses = ["lab_panel"];
  edge.create
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings));

  await processReport(reportId, reportUsage());

  expect(edge.create.mock.calls[0]?.[0]).toMatchObject({
    tools: [{ name: "record_extraction" }],
  });
  expect(edge.fileUpdates).toEqual([]);
});

test.each(["refusal", "max_tokens", "daily_limit"])(
  "a findings %s saves the engine alert and keeps the narrative",
  async (reason) => {
    edge.files.length = 0;
    addFile(0, pdfs.labWithXray);
    const usage = reportUsage();
    const written = toolUse("write_narrative", draft);
    if (reason === "daily_limit") {
      usage.narrative.model = "claude-sonnet-5-5";
      written.usage.output_tokens = userDailyCostCapCents * 1_000;
    }
    edge.create
      .mockResolvedValueOnce(classified("lab_panel", "imaging_report"))
      .mockResolvedValueOnce(studies(pelvisUsgStudy))
      .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
      .mockResolvedValueOnce(toolUse("map_markers", mappings))
      .mockResolvedValueOnce(written);
    if (reason !== "daily_limit") {
      edge.create.mockResolvedValueOnce({
        stop_reason: reason,
        content: [],
        usage: { input_tokens: 7, output_tokens: 5 },
      });
    }

    await read(usage);

    expect(edge.create).toHaveBeenCalledTimes(reason === "daily_limit" ? 5 : 6);
    expect(edge.saved[0]?.[1]).toMatchObject({ narrativeStatus: "done" });
    expect(edge.saved[0]?.[6]).toContainEqual(
      expect.objectContaining({
        kind: "study_alert",
        body: "Your ultrasound report prints this line. Ask your doctor about this line of the report.",
      }),
    );
  },
);

test("An adnexal mass line is the first finding, a doctor question and the first headline sentence", async () => {
  edge.files.length = 0;
  addFile(0, pdfs.labWithXray);
  edge.create
    .mockResolvedValueOnce(classified("lab_panel", "imaging_report"))
    .mockResolvedValueOnce(studies(pelvisUsgStudy))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings))
    .mockResolvedValueOnce(toolUse("write_narrative", draft))
    .mockRejectedValueOnce(new Error("overloaded"));

  await read();

  const line = "Heterogenous, solid, round to oval mass lesion in left adnexa.";
  const [[, report, , , , , findings]] = edge.saved as [
    [string, { doctorQuestions: string[]; narrative: typeof narrative }, ...unknown[]],
  ];
  expect(findings).toEqual([
    expect.objectContaining({
      kind: "study_alert",
      severity: "risk",
      title: `Your ultrasound report says: "${line}"`,
      body: "Your ultrasound report prints this line. Ask your doctor about this line of the report.",
    }),
  ]);
  expect(report.doctorQuestions[0]).toBe(
    `My ultrasound report says: "${line}" What does this line mean for me?`,
  );
  expect(report.narrative.sections[0]?.sentences.map(({ text }) => text)).toEqual([
    "Ask your doctor about a line in your ultrasound report.",
    "2 of 3 markers sit in your calibrated ranges.",
    "Total cholesterol is the one to move first.",
    "Markers that we could not check: 4.",
  ]);
});

test("a later ultrasound of the same region with no alert line settles the mass line on a re-read", async () => {
  const later: Visit = {
    date: "2025-03-14",
    labName: null,
    markers: [],
    studies: [
      {
        id: "later-study",
        kind: "ultrasound",
        bodyRegion: "abdomen & pelvis",
        impression: "Uterus and both ovaries are normal.\nNo adnexal mass or lesion is seen.",
        result: null,
        measurements: [],
      },
    ],
  };
  edge.visits.set("later-report", later);
  edge.near.push({ id: "later-report", date: later.date, createdAt: new Date("2025-03-15") });
  edge.files.length = 0;
  addFile(0, pdfs.labWithXray);
  edge.create
    .mockResolvedValueOnce(classified("lab_panel", "imaging_report"))
    .mockResolvedValueOnce(studies(pelvisUsgStudy))
    .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
    .mockResolvedValueOnce(toolUse("map_markers", mappings))
    .mockResolvedValueOnce(toolUse("write_narrative", draft))
    .mockRejectedValueOnce(new Error("overloaded"));

  await read();

  expect(edge.links).toEqual([
    { earlierReportId: reportId, laterReportId: "later-report", kind: "repeat" },
  ]);
  const [[, report, , , , , findings]] = edge.saved as [
    [string, { doctorQuestions: string[]; narrative: typeof narrative }, ...unknown[]],
  ];
  expect(findings).toEqual([
    expect.objectContaining({
      kind: "study_alert",
      body: "Settled by the report of 14 Mar 2025.",
    }),
  ]);
  expect(report.doctorQuestions.some((question) => question.includes("adnexa"))).toBe(false);
  expect(report.narrative.sections[0]?.sentences.map(({ text }) => text)).toEqual([
    "2 of 3 markers sit in your calibrated ranges.",
    "Total cholesterol is the one to move first.",
    "Markers that we could not check: 4.",
  ]);
});

test("a finished read keeps its debit and result through a rerun, failure and pause", async () => {
  edge.status = "done";
  edge.credits = { balance: 0, held: -1 };
  await read();
  await failProcessReport({ reportId }, new Error("Worker stopped"));
  await pauseProcessReport({ reportId });
  expect(edge.credits).toEqual({ balance: 0, held: -1 });
  expect(edge.statuses).toEqual([]);
  expect(edge.saved).toEqual([]);
  expect(edge.create).not.toHaveBeenCalled();
});

async function prepareStudy() {
  edge.files.length = 0;
  const file = addFile(0, await photo(), "image/jpeg");
  file.pageClasses = ["ecg_printout"];
  edge.create.mockResolvedValue(studies(ecgStudy));
}

function expectOneReport() {
  expect(edge.status).toBe("done");
  expect(edge.credits).toEqual({ balance: 0, held: -1 });
  expect(edge.ledger).toEqual([-1]);
  expect(edge.saved.map(([id]) => id)).toEqual([reportId]);
}

function expectOneStudy() {
  expectOneReport();
  expect(edge.saved[0]?.[5]).toHaveLength(1);
}

const retryRead = () => handleProcessReport({ reportId }, reportUsage(), { ...claim, attempts: 2 });

test("a completed study survives a second run", async () => {
  await prepareStudy();
  await claimedRead();
  expectOneStudy();
  await retryRead();

  expectOneStudy();
  expect(edge.create).toHaveBeenCalledTimes(1);
});

const interruptedClaim = { id: "interrupted-job", attempts: 1 };
const retryClaim = { ...interruptedClaim, attempts: 2 };

async function interruptSave(expectedCalls: number) {
  const job = await import("./process-report.job.js");
  const offline = new Error("Save unavailable");
  edge.saveResult.mockRejectedValueOnce(offline).mockRejectedValueOnce(offline);
  const attempt = job.handleProcessReport({ reportId }, reportUsage(), interruptedClaim);
  await expect(attempt).rejects.toBe(offline);
  expect(edge.saved).toEqual([]);
  expect(edge.status).toBe("processing");
  expect(edge.ledger).toEqual([-1]);
  expect(edge.create).toHaveBeenCalledTimes(expectedCalls);
  return job;
}

test("a retry in the same process completes the study report", async () => {
  await prepareStudy();
  const job = await interruptSave(1);
  await job.handleProcessReport({ reportId }, reportUsage(), retryClaim);

  expectOneStudy();
  expect(edge.create).toHaveBeenCalledTimes(1);
});

async function restartAfterSaveFailure(expectedCalls: number) {
  await interruptSave(expectedCalls);
  vi.resetModules();
  const job = await import("./process-report.job.js");
  await job.handleProcessReport({ reportId }, reportUsage(), retryClaim);
}

async function restartStudy() {
  await prepareStudy();
  await restartAfterSaveFailure(1);
  expectOneStudy();
  return edge.create.mock.calls.length;
}

test("a study report completes after a restart", async () => {
  expect(await restartStudy()).toBe(2);
});

test.fails("a study report restart meets the run-twice target", async () => {
  const calls = await restartStudy().catch(() => undefined);
  if (calls === undefined || calls > 2) return;
  expect(calls).toBe(1);
});

async function restartLab() {
  edge.files[0]!.pageClasses = ["lab_panel"];
  for (let attempt = 0; attempt < 2; attempt++) {
    edge.create
      .mockResolvedValueOnce(toolUse("record_extraction", compact(extraction)))
      .mockResolvedValueOnce(toolUse("map_markers", mappings))
      .mockResolvedValueOnce(toolUse("write_narrative", draft));
  }
  await restartAfterSaveFailure(3);
  expectOneReport();
  expect(edge.saved[0]?.[1]).toMatchObject({ narrativeStatus: "done" });
  return edge.create.mock.calls.map(
    ([request]) => (request as { tools: { name: string }[] }).tools[0]?.name,
  );
}

test("a lab report completes after a restart", async () => {
  const steps = ["record_extraction", "map_markers", "write_narrative"];
  expect(await restartLab()).toEqual([...steps, ...steps]);
});

test.fails("a lab report restart meets the run-twice target", async () => {
  const calls = await restartLab().catch(() => undefined);
  if (!calls || calls.length > 6) return;
  expect(calls).toHaveLength(3);
});

test("two failures refund one held credit", async () => {
  edge.credits = { balance: 0, held: -1 };
  edge.status = "processing";
  await failProcessReport({ reportId }, new Error("Stopped"), claim);
  await failProcessReport({ reportId }, new Error("Stopped"), claim);

  expect(edge.status).toBe("failed");
  expect(edge.ledger).toEqual([1]);
  expect(edge.credits).toEqual({ balance: 1, held: 0 });
  expect(edge.saved).toEqual([]);
  expect(edge.create).not.toHaveBeenCalled();
});

test("two pauses keep the same held credit", async () => {
  edge.credits = { balance: 0, held: -1 };
  edge.status = "processing";
  await pauseProcessReport({ reportId }, claim);
  await pauseProcessReport({ reportId }, claim);

  expect(edge.status).toBe("paused");
  expect(edge.ledger).toEqual([]);
  expect(edge.credits).toEqual({ balance: 0, held: -1 });
  expect(edge.saved).toEqual([]);
  expect(edge.create).not.toHaveBeenCalled();
});

async function reclaimDuringDownload(renewal: "lost" | "unavailable") {
  await prepareStudy();
  edge.renewalUnavailable = renewal === "unavailable";
  edge.job = { id: "worker-job", attempts: 0, status: "running", outputTokens: 0 };
  edge.claimJob.mockImplementation(() => {
    edge.job.attempts++;
    return {
      id: edge.job.id,
      attempts: edge.job.attempts,
      kind: "process_report",
      userId: "owner-1",
      payload: { reportId },
      usage: null,
    };
  });
  let callsBeforeSecondRead: number | undefined;
  let downloading!: () => void;
  let reclaimed!: () => void;
  const started = new Promise<void>((resolve) => {
    downloading = resolve;
  });
  const takeover = new Promise<void>((resolve) => {
    reclaimed = resolve;
  });
  let sent!: () => void;
  let release!: () => void;
  const oldRequest = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const newWorkerDone = new Promise<void>((resolve) => {
    release = resolve;
  });
  edge.create.mockImplementation(async () => {
    if (callsBeforeSecondRead === undefined) {
      sent();
      await newWorkerDone;
    }
    return studies(ecgStudy);
  });
  edge.onDownload.mockImplementationOnce(async () => {
    downloading();
    await takeover;
  });
  const first = startWorker().stop();
  await Promise.race([started, first]);
  edge.onDownload.mockImplementationOnce(async () => {
    reclaimed();
    await Promise.race([first, oldRequest]);
    callsBeforeSecondRead = edge.create.mock.calls.length;
  });
  const second = startWorker().stop();
  await second.finally(() => {
    reclaimed();
    release();
  });
  await first;

  expect(edge.job).toMatchObject({ attempts: 2, status: "done", outputTokens: 200 });
  expectOneStudy();
  return { callsBeforeSecondRead, calls: edge.create.mock.calls.length };
}

test("the new worker completes the study after a reclaim during download", async () => {
  expect(await reclaimDuringDownload("lost")).toEqual({ callsBeforeSecondRead: 0, calls: 1 });
  expect(edge.lostUsage).toEqual([]);
});

test("the new worker completes the study in the second claim case", async () => {
  expect(await reclaimDuringDownload("unavailable")).toEqual({
    callsBeforeSecondRead: 1,
    calls: 2,
  });
  expect(edge.lostUsage).toEqual([200]);
});

test.fails("the second claim case meets the run-twice target", async () => {
  const result = await reclaimDuringDownload("unavailable").catch(() => undefined);
  if (!result || result.calls > 2 || result.callsBeforeSecondRead === undefined) return;
  expect(result.calls).toBe(1);
});

test.each([
  { value: 164, severity: "risk" },
  { value: 132, severity: "watch" },
])(
  "the verdict keeps a finding for a $severity repeat after an optimal pressure",
  async ({ value, severity }) => {
    const pressure = { rawName: "Systolic blood pressure", unit: "mmHg", pageIndex: 0 };
    const markers = [
      { rawName: "Hemoglobin", value: 14, unit: "g/dL", pageIndex: 0 },
      { ...pressure, value: 115 },
      { ...pressure, value },
    ];
    edge.create
      .mockResolvedValueOnce(classified("lab_panel"))
      .mockResolvedValueOnce(toolUse("record_extraction", compact({ markers })));

    await read();

    expect(edge.saved[0]?.[1]).toMatchObject({
      verdict: expect.stringMatching(/^1 of 1 markers .*Ask your doctor/),
    });
    expect(edge.saved[0]?.[6]).toContainEqual(
      expect.objectContaining({
        citedKeys: ["systolic_bp"],
        severity,
        title: expect.stringContaining(`${value} mmHg`),
      }),
    );
  },
);
